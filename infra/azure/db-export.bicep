// Demeisen database export (CRM Settings → Export to AWS): a daily SQL copy of the CRM and intranet databases.
// Adds, next to app.bicep's CRM app and jobs:
//   - container db-exports: write-once (version-level immutability, 91 days = 13 weeks); nothing can change or delete a copy
//     until it is 13 weeks old. The policy is left unlocked so an Owner can still lengthen or remove it; lock it once happy.
//   - job demeisen-v2-db-export: 02:47 UTC daily (SCOPE=both), and started on demand from CRM Settings (crm/intranet/both).
//     It reads with the apps' read logins (passwords from Key Vault): crm_app and platform_app.
//   - rights: the CRM identity may start and read this job (nothing else) and write/read db-exports; GitHub may update its image.
// Only people listed in exportAdmins see Export to AWS in CRM Settings. The AWS copy is switched on later (awsExportBucket).
// Run by an Owner from Cloud Shell; safe to re-run:
//   az deployment group create -g Non_Inv -f db-export.bicep -p keyVaultName=<demeisen-kv-xxxxxx> exportAdmins=<you@demeisen.co.uk>
targetScope = 'resourceGroup'

param location string = resourceGroup().location
param keyVaultName string
@description('Emails, comma-separated, who may start an export from CRM Settings.')
param exportAdmins string
param imageTag string = 'latest'
param schedule string = '47 2 * * *'
@description('Empty until the corporate AWS account exists.')
param awsExportBucket string = ''

var sfx = take(uniqueString(resourceGroup().id), 8)
var tags = { system: 'demeisen-v2', app: 'crm', managedBy: 'crm/infra/azure/db-export.bicep' }

resource env 'Microsoft.App/managedEnvironments@2024-03-01' existing = { name: 'demeisen-v2-env' }
resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: 'demeisenv2${sfx}' }
resource store 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: 'demeisenv2${sfx}' }
resource kv 'Microsoft.KeyVault/vaults@2023-07-01' existing = { name: keyVaultName }
resource appId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: 'demeisen-v2-crm' }
resource deployId 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = { name: 'demeisen-v2-deploy-crm' }

// ---------- Write-once store for the copies ----------
resource blobSvc 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = { parent: store, name: 'default' }
resource exportsC 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobSvc
  name: 'db-exports'
  properties: { immutableStorageWithVersioning: { enabled: true } }
}
resource worm 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies@2023-05-01' = {
  parent: exportsC
  name: 'default'
  properties: { immutabilityPeriodSinceCreationInDays: 91, allowProtectedAppendWrites: false }
}
var blobContrib = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
resource exportsWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(exportsC.id, appId.id, blobContrib)
  scope: exportsC
  properties: { roleDefinitionId: blobContrib, principalId: appId.properties.principalId, principalType: 'ServicePrincipal' }
}

// ---------- The job ----------
var kvUri = kv.properties.vaultUri
resource job 'Microsoft.App/jobs@2024-03-01' = {
  name: 'demeisen-v2-db-export'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${appId.id}': {} } }
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: schedule, parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: 1800
      replicaRetryLimit: 1
      registries: [{ server: acr.properties.loginServer, identity: appId.id }]
      secrets: [
        { name: 'db-password', keyVaultUrl: '${kvUri}secrets/mysql-crm-app', identity: appId.id }
        { name: 'intranet-db-password', keyVaultUrl: '${kvUri}secrets/mysql-platform-app', identity: appId.id }
      ]
    }
    template: {
      containers: [{
        name: 'export'
        image: '${acr.properties.loginServer}/demeisen-crm:${imageTag}'
        command: ['node', 'src/job.mjs', 'export']
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: [
          { name: 'SCOPE', value: 'both' }
          { name: 'DB_HOST', value: 'demeisen-crm-mysql.mysql.database.azure.com' }
          { name: 'DB_USER', value: 'crm_app' }
          { name: 'DB_PASSWORD', secretRef: 'db-password' }
          { name: 'INTRANET_DB_HOST', value: 'demeisen-platform-mysql.mysql.database.azure.com' }
          { name: 'INTRANET_DB_USER', value: 'platform_app' }
          { name: 'INTRANET_DB_NAME', value: 'intranet' }
          { name: 'INTRANET_DB_PASSWORD', secretRef: 'intranet-db-password' }
          { name: 'AZURE_CLIENT_ID', value: appId.properties.clientId }
          { name: 'AZURE_STORAGE_ACCOUNT', value: store.name }
          { name: 'EXPORT_ADMINS', value: exportAdmins }
          { name: 'AWS_EXPORT_BUCKET', value: awsExportBucket }
        ]
      }]
    }
  }
}

// ---------- Rights ----------
// The CRM app may read and start this job only (Settings → Export to AWS); it cannot change it.
resource starter 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'demeisen-v2-db-export-starter')
  properties: {
    roleName: 'Demeisen v2 database export starter (${resourceGroup().name})'
    description: 'Read the Demeisen database export job and its runs, and start it. Nothing else.'
    type: 'CustomRole'
    assignableScopes: [resourceGroup().id]
    permissions: [{ actions: ['Microsoft.App/jobs/read', 'Microsoft.App/jobs/start/action', 'Microsoft.App/jobs/executions/read'] }]
  }
}
resource crmStarts 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(job.id, appId.id, starter.id)
  scope: job
  properties: { roleDefinitionId: starter.id, principalId: appId.properties.principalId, principalType: 'ServicePrincipal' }
}
// GitHub's deploy identity keeps the job on the latest image, as for the other CRM jobs.
var contributor = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')
resource deployExport 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(job.id, deployId.id, contributor)
  scope: job
  properties: { roleDefinitionId: contributor, principalId: deployId.properties.principalId, principalType: 'ServicePrincipal' }
}

output job string = job.name
output container string = exportsC.name
