// Database export: a full SQL copy of the CRM and/or intranet database, for the off-site copy in AWS.
//   Run daily by the demeisen-v2-db-export job (SCOPE=both), and on demand from CRM Settings (SCOPE=crm|intranet|both).
//   Each run writes, to the write-once Azure container db-exports:
//     <scope>/YYYY/MM/DD/<scope>-<time>.sql.gz   tables (CREATE TABLE + INSERTs), loadable into an empty MySQL database
//     manifests/<time>-<scope>.json             row counts, sizes, SHA-256, who asked, and whether the AWS copy was sent
//   Views and triggers are not in the file: the migrations recreate them, so loading a copy does not add history rows.
//   The AWS copy is sent once an AWS account is connected (AWS_EXPORT_BUCKET); until then the manifest says "not connected".
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import mysql from 'mysql2/promise';

export const SCOPES = ['crm', 'intranet', 'both'];
const JOB_NAME = 'demeisen-v2-db-export';
const CONTAINER = 'db-exports';

// Where each database is. Passwords come from Key Vault through the job's secrets; nothing is stored here.
export function databases(env = process.env) {
  return {
    crm: { host: env.DB_HOST, user: env.DB_USER || 'crm_app', password: env.DB_PASSWORD, database: 'crm', exclude: [] },
    intranet: { host: env.INTRANET_DB_HOST || 'demeisen-platform-mysql.mysql.database.azure.com', user: env.INTRANET_DB_USER || 'platform_app',
      password: env.INTRANET_DB_PASSWORD, database: env.INTRANET_DB_NAME || 'intranet',
      exclude: ['oauth_codes'] } // one-minute sign-in codes: nothing worth keeping
  };
}
export const scopeDbs = scope => (scope === 'both' ? ['crm', 'intranet'] : [scope]);

const q = name => '`' + String(name).replace(/`/g, '``') + '`';
export function sqlValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (Buffer.isBuffer(v)) return v.length ? "X'" + v.toString('hex') + "'" : "''";
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  return mysql.escape(String(v));
}

/** The whole database as SQL text: every base table the login can see, in one consistent snapshot. */
export async function dumpSql(c, { database, exclude = [] }, { batch = 200 } = {}) {
  const out = [`-- Demeisen ${database} database export, ${new Date().toISOString()}`,
    '-- Load into an empty database: mysql <name> < this-file.sql (views and triggers come from the migrations)',
    'SET NAMES utf8mb4;', 'SET FOREIGN_KEY_CHECKS = 0;', 'SET UNIQUE_CHECKS = 0;', ''];
  const counts = {};
  await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
  try {
    const [tables] = await c.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME", [database]);
    for (const { t } of tables) {
      if (exclude.includes(t)) continue;
      const [[create]] = await c.query(`SHOW CREATE TABLE ${q(t)}`);
      // Generated columns are worked out by MySQL, so they are left out of the INSERTs.
      const [cols] = await c.query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND EXTRA NOT LIKE '%GENERATED%' ORDER BY ORDINAL_POSITION", [database, t]);
      const names = cols.map(x => x.n);
      out.push(`DROP TABLE IF EXISTS ${q(t)};`, create['Create Table'] + ';');
      const [rows] = await c.query({ sql: `SELECT ${names.map(q).join(', ')} FROM ${q(t)}`, rowsAsArray: true });
      counts[t] = rows.length;
      for (let i = 0; i < rows.length; i += batch) {
        out.push(`INSERT INTO ${q(t)} (${names.map(q).join(', ')}) VALUES\n` +
          rows.slice(i, i + batch).map(r => '(' + r.map(sqlValue).join(', ') + ')').join(',\n') + ';');
      }
      out.push('');
    }
    await c.commit();
  } catch (e) { await c.rollback().catch(() => {}); throw e; }
  out.push('SET UNIQUE_CHECKS = 1;', 'SET FOREIGN_KEY_CHECKS = 1;', '');
  return { sql: out.join('\n'), counts };
}

function connectTo(d) {
  if (!d.host || !d.password) throw new Error(`The ${d.database} database is not configured for export.`);
  return mysql.createConnection({ host: d.host, port: 3306, user: d.user, password: d.password, database: d.database, charset: 'utf8mb4',
    dateStrings: true, timezone: 'Z', connectTimeout: 20000, supportBigNumbers: true, bigNumberStrings: true,
    typeCast: (f, next) => (f.type === 'JSON' ? f.string('utf8') : next()), ssl: { rejectUnauthorized: true } });
}

// The off-site copy. Not connected until the corporate AWS account exists; then it signs in with this job's
// Azure identity (no AWS keys anywhere) and writes to an S3 bucket with Object Lock.
async function sendToAws() {
  if (!process.env.AWS_EXPORT_BUCKET) return { status: 'not connected', note: 'AWS account not connected yet; the copy is kept in Azure.' };
  return { status: 'not connected', note: 'AWS_EXPORT_BUCKET is set, but sending to AWS is not built yet.' };
}

/** One export run. put(key, body, contentType) writes to the db-exports container. */
export async function runExport(scope, { put, requestedBy = 'daily schedule', connect = connectTo, env = process.env } = {}) {
  if (!SCOPES.includes(scope)) throw new Error(`Unknown export scope "${scope}": use crm, intranet or both.`);
  const stamp = new Date().toISOString(), day = `${stamp.slice(0, 4)}/${stamp.slice(5, 7)}/${stamp.slice(8, 10)}`;
  const safe = stamp.replace(/[:.]/g, '-');
  const dbs = databases(env);
  const manifest = { exportedAt: stamp, scope, requestedBy, databases: {} };
  let failed;
  for (const name of scopeDbs(scope)) {
    let c;
    try {
      c = await connect(dbs[name]);
      const { sql, counts } = await dumpSql(c, dbs[name]);
      const gz = gzipSync(Buffer.from(sql, 'utf8'));
      const key = `${name}/${day}/${name}-${safe}.sql.gz`;
      await put(key, gz, 'application/gzip');
      manifest.databases[name] = { file: key, bytes: gz.length, sha256: createHash('sha256').update(gz).digest('hex'), tables: counts };
    } catch (e) {
      failed = e;
      manifest.databases[name] = { error: e.code || e.message };
    } finally { if (c) await c.end().catch(() => {}); }
  }
  manifest.aws = await sendToAws(manifest);
  await put(`manifests/${safe}-${scope}.json`, JSON.stringify(manifest, null, 2), 'application/json');
  console.log('export complete', scope, JSON.stringify(Object.fromEntries(Object.entries(manifest.databases).map(([k, v]) => [k, v.error || v.bytes]))));
  if (failed) { manifest.error = `Export failed for: ${Object.keys(manifest.databases).filter(k => manifest.databases[k].error).join(', ')}`; }
  return manifest;
}

/* ---------- Settings → Export to AWS: start the job and show recent runs (Azure only) ---------- */
const ARM = 'https://management.azure.com';
const API = 'api-version=2024-03-01';
export function jobId(env = process.env) {
  return env.EXPORT_JOB_ID || `/subscriptions/${env.AZURE_SUBSCRIPTION_ID || 'd8a79507-6e06-4265-9d9a-f7f05b4a9b79'}/resourceGroups/${env.AZURE_RESOURCE_GROUP || 'Non_Inv'}/providers/Microsoft.App/jobs/${JOB_NAME}`;
}
let cred;
async function arm(method, path, body) {
  if (!cred) { const { ManagedIdentityCredential } = await import('@azure/identity'); cred = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID }); }
  const { token } = await cred.getToken(`${ARM}/.default`);
  const r = await fetch(ARM + path + (path.includes('?') ? '&' : '?') + API, { method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

/** Who may export: EXPORT_ADMINS on the export job (emails, comma-separated). Nobody, if the job is not set up. */
export const adminsOf = job => ((job?.properties?.template?.containers?.[0]?.env || []).find(e => e.name === 'EXPORT_ADMINS')?.value || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

let jobCache = { at: 0, job: null };
async function getJob(fresh) {
  if (!fresh && Date.now() - jobCache.at < 60000) return jobCache.job;
  const r = await arm('GET', jobId());
  jobCache = { at: Date.now(), job: r.status === 200 ? r.data : null };
  return jobCache.job;
}

async function recentManifests(n = 8) {
  const { ManagedIdentityCredential } = await import('@azure/identity');
  const { BlobServiceClient } = await import('@azure/storage-blob');
  const c = new BlobServiceClient(`https://${process.env.AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`,
    new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID })).getContainerClient(CONTAINER);
  const names = [];
  for await (const b of c.listBlobsFlat({ prefix: 'manifests/' })) names.push(b.name);
  const latest = names.sort().slice(-n).reverse();
  return Promise.all(latest.map(async name => {
    try { return JSON.parse((await c.getBlobClient(name).downloadToBuffer()).toString('utf8')); } catch { return { file: name, error: 'unreadable' }; }
  }));
}

/** Pure: the Settings view of the job's recent runs. */
export function summariseRuns(executions = []) {
  return executions.map(e => ({ name: e.name, status: e.properties?.status, started: e.properties?.startTime, ended: e.properties?.endTime,
    scope: (e.properties?.template?.containers?.[0]?.env || []).find(x => x.name === 'SCOPE')?.value || 'both' }))
    .sort((a, b) => String(b.started).localeCompare(String(a.started))).slice(0, 8);
}

export async function exportStatus(user) {
  if (!process.env.AZURE_STORAGE_ACCOUNT) return { allowed: false };
  const job = await getJob();
  if (!job || !adminsOf(job).includes(String(user).toLowerCase())) return { allowed: false };
  const [ex, recent] = await Promise.all([arm('GET', `${jobId()}/executions`), recentManifests().catch(() => [])]);
  return { allowed: true, scopes: SCOPES, aws: process.env.AWS_EXPORT_BUCKET ? 'configured' : 'not connected',
    schedule: job.properties?.configuration?.scheduleTriggerConfig?.cronExpression, runs: summariseRuns(ex.data?.value), recent };
}

/** The job's own container with SCOPE and REQUESTED_BY set, for a one-off start. */
export function startTemplate(job, scope, user) {
  const containers = (job.properties.template.containers || []).map(ct => ({ ...ct,
    env: [...(ct.env || []).filter(e => !['SCOPE', 'REQUESTED_BY'].includes(e.name)), { name: 'SCOPE', value: scope }, { name: 'REQUESTED_BY', value: user }] }));
  return { containers, initContainers: job.properties.template.initContainers || [] };
}

export async function startExport(user, scope) {
  const { HttpError } = await import('./validate.mjs');
  if (!SCOPES.includes(scope)) throw new HttpError(400, 'Choose CRM, Intranet or Both.');
  if (!process.env.AZURE_STORAGE_ACCOUNT) throw new HttpError(400, 'Exports run only on the live CRM.');
  const job = await getJob(true);
  if (!job) throw new HttpError(503, 'The export job is not set up yet.');
  if (!adminsOf(job).includes(String(user).toLowerCase())) throw new HttpError(403, 'Only export administrators can start an export.');
  const ex = await arm('GET', `${jobId()}/executions`);
  if ((ex.data?.value || []).some(e => ['Running', 'Processing'].includes(e.properties?.status))) throw new HttpError(409, 'An export is already running. Try again when it has finished.');
  const r = await arm('POST', `${jobId()}/start`, startTemplate(job, scope, user));
  if (r.status >= 300) { console.error('export start failed', r.status, r.data?.error?.code); throw new HttpError(502, 'The export could not be started.'); }
  console.log('export started', scope, 'by', user);
  return { started: r.data?.name || true, scope };
}
