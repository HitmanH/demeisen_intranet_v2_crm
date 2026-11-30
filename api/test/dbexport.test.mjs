import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import mysql from 'mysql2/promise';
import { sqlValue, dumpSql, runExport, adminsOf, startTemplate, summariseRuns, scopeDbs, databases, jobId } from '../src/dbexport.mjs';
import { handleApi } from '../src/index.mjs';

test('export values are escaped for MySQL', () => {
  assert.equal(sqlValue(null), 'NULL');
  assert.equal(sqlValue(42), '42');
  assert.equal(sqlValue("O'Brien \\ \n"), "'O\\'Brien \\\\ \\n'");
  assert.equal(sqlValue(Buffer.from([0, 255])), "X'00ff'");
  assert.equal(sqlValue('2026-11-30 02:47:00.000000'), "'2026-11-30 02:47:00.000000'");
});

test('each scope exports the right databases, never the intranet sign-in codes', () => {
  assert.deepEqual(scopeDbs('both'), ['crm', 'intranet']);
  assert.deepEqual(scopeDbs('intranet'), ['intranet']);
  assert.deepEqual(databases({}).intranet.exclude, ['oauth_codes']);
  assert.match(jobId({}), /\/resourceGroups\/Non_Inv\/providers\/Microsoft\.App\/jobs\/demeisen-v2-db-export$/);
});

// A stand-in for a MySQL connection, answering only the queries dumpSql makes.
function fakeDb(tables) {
  const log = [];
  return { log, end: async () => {}, commit: async () => log.push('commit'), rollback: async () => log.push('rollback'),
    async query(sql, params) {
      const text = typeof sql === 'string' ? sql : sql.sql; log.push(text);
      if (/START TRANSACTION/.test(text)) return [[]];
      if (/information_schema\.TABLES/.test(text)) return [Object.keys(tables).map(t => ({ t }))];
      if (/information_schema\.COLUMNS/.test(text)) return [tables[params[1]].cols.map(n => ({ n }))];
      if (/^SHOW CREATE TABLE/.test(text)) { const t = text.match(/`(.+)`/)[1]; return [[{ 'Create Table': `CREATE TABLE \`${t}\` (x int)` }]]; }
      const t = text.match(/FROM `(.+)`$/)[1]; return [tables[t].rows];
    } };
}

test('a dump has every table, in one snapshot, with its rows batched', async () => {
  const c = fakeDb({ company: { cols: ['id', 'name'], rows: [[1, 'A'], [2, "B's"], [3, null]] }, oauth_codes: { cols: ['c'], rows: [['x']] } });
  const { sql, counts } = await dumpSql(c, { database: 'crm', exclude: ['oauth_codes'] }, { batch: 2 });
  assert.deepEqual(counts, { company: 3 });
  assert.match(sql, /SET FOREIGN_KEY_CHECKS = 0;/);
  assert.match(sql, /DROP TABLE IF EXISTS `company`;\nCREATE TABLE `company` \(x int\);/);
  assert.equal((sql.match(/INSERT INTO `company` \(`id`, `name`\) VALUES/g) || []).length, 2);
  assert.match(sql, /\(1, 'A'\),\n\(2, 'B\\'s'\);/);
  assert.match(sql, /\(3, NULL\);/);
  assert.doesNotMatch(sql, /oauth_codes/);
  assert.match(c.log[0], /CONSISTENT SNAPSHOT/);
  assert.equal(c.log.at(-1), 'commit');
});

test('an export run writes a gzip per database and a manifest, and says AWS is not connected yet', async () => {
  const files = {};
  const put = async (k, b) => { files[k] = b; };
  const env = { DB_HOST: 'h', DB_PASSWORD: 'p', INTRANET_DB_PASSWORD: 'p' };
  const m = await runExport('both', { put, env, requestedBy: 'russell@example.com', connect: () => fakeDb({ t1: { cols: ['a'], rows: [[1]] } }) });
  const keys = Object.keys(files).sort();
  assert.equal(keys.length, 3);
  assert.match(keys[0], /^crm\/\d{4}\/\d\d\/\d\d\/crm-.+\.sql\.gz$/);
  assert.match(keys[1], /^intranet\/\d{4}\/\d\d\/\d\d\/intranet-.+\.sql\.gz$/);
  assert.match(keys[2], /^manifests\/.+-both\.json$/);
  assert.match(gunzipSync(files[keys[0]]).toString(), /INSERT INTO `t1` \(`a`\) VALUES\n\(1\);/);
  assert.equal(m.requestedBy, 'russell@example.com');
  assert.equal(m.aws.status, 'not connected');
  assert.equal(m.databases.crm.tables.t1, 1);
  assert.equal(m.databases.crm.sha256.length, 64);
  assert.equal(m.error, undefined);
});

test('a failed database still leaves the other copy and a manifest, and the run fails', async () => {
  const files = {};
  const env = { DB_HOST: 'h', DB_PASSWORD: 'p' }; // intranet password missing
  const m = await runExport('both', { put: async (k, b) => { files[k] = b; }, env, connect: d => { if (!d.password) throw new Error('not configured'); return fakeDb({ t: { cols: ['a'], rows: [] } }); } });
  assert.ok(m.databases.crm.file);
  assert.ok(m.databases.intranet.error);
  assert.match(m.error, /intranet/);
  assert.ok(Object.keys(files).some(k => k.startsWith('manifests/')));
  await assert.rejects(runExport('everything', { put: async () => {} }), /Unknown export scope/);
});

const JOB = { properties: { template: { containers: [{ name: 'export', image: 'acr/demeisen-crm:abc', command: ['node', 'src/job.mjs', 'export'],
  env: [{ name: 'DB_PASSWORD', secretRef: 'db-password' }, { name: 'SCOPE', value: 'both' }, { name: 'EXPORT_ADMINS', value: 'Russell@Example.com, ops@example.com' }] }] } } };

test('only the export job\'s administrators may export', () => {
  assert.deepEqual(adminsOf(JOB), ['russell@example.com', 'ops@example.com']);
  assert.deepEqual(adminsOf(null), []);
  assert.deepEqual(adminsOf({ properties: { template: { containers: [{ env: [] }] } } }), []);
});

test('a one-off start keeps the job\'s container and secrets, and sets the scope and who asked', () => {
  const t = startTemplate(JOB, 'intranet', 'russell@example.com');
  const env = t.containers[0].env;
  assert.equal(t.containers[0].image, 'acr/demeisen-crm:abc');
  assert.deepEqual(env.filter(e => e.name === 'SCOPE'), [{ name: 'SCOPE', value: 'intranet' }]);
  assert.deepEqual(env.find(e => e.name === 'DB_PASSWORD'), { name: 'DB_PASSWORD', secretRef: 'db-password' });
  assert.equal(env.find(e => e.name === 'REQUESTED_BY').value, 'russell@example.com');
  assert.equal(JOB.properties.template.containers[0].env.length, 3); // the job itself is unchanged
});

test('recent runs are newest first, with their scope', () => {
  const runs = summariseRuns([
    { name: 'a', properties: { status: 'Succeeded', startTime: '2026-11-29T02:47:00Z', template: { containers: [{ env: [] }] } } },
    { name: 'b', properties: { status: 'Running', startTime: '2026-11-30T09:00:00Z', template: { containers: [{ env: [{ name: 'SCOPE', value: 'crm' }] }] } } }]);
  assert.deepEqual(runs.map(r => [r.name, r.scope, r.status]), [['b', 'crm', 'Running'], ['a', 'both', 'Succeeded']]);
});

test('off Azure, Settings hides the export and starting one is refused', async () => {
  const ev = (method, body) => ({ rawPath: '/crm/api/exports', body: body && JSON.stringify(body), requestContext: { http: { method }, authorizer: { jwt: { claims: { email: 'a@b.c' } } } } });
  const g = await handleApi(ev('GET'));
  assert.equal(g.statusCode, 200);
  assert.deepEqual(JSON.parse(g.body), { allowed: false });
  const p = await handleApi(ev('POST', { scope: 'crm' }));
  assert.equal(p.statusCode, 400);
  const bad = await handleApi(ev('POST', { scope: 'all' }));
  assert.equal(JSON.parse(bad.body).error, 'Choose CRM, Intranet or Both.');
});

// A real round trip, when a scratch MySQL is available: MYSQL_TEST_URL=mysql://root@127.0.0.1:3307
test('a dump loads back into an empty database with identical rows', { skip: !process.env.MYSQL_TEST_URL }, async () => {
  const root = await mysql.createConnection({ uri: process.env.MYSQL_TEST_URL, multipleStatements: true });
  await root.query('DROP DATABASE IF EXISTS exp_src; DROP DATABASE IF EXISTS exp_dst; CREATE DATABASE exp_src; CREATE DATABASE exp_dst;');
  await root.query(`USE exp_src;
    CREATE TABLE company (company_id INT PRIMARY KEY, name VARCHAR(200) NOT NULL, notes TEXT, meta JSON, logo BLOB, valid_from DATETIME(6), up VARCHAR(210) AS (UPPER(name)) STORED);
    CREATE TABLE person (person_id INT PRIMARY KEY, company_id INT NOT NULL, FOREIGN KEY (company_id) REFERENCES company(company_id));
    INSERT INTO company (company_id, name, notes, meta, logo, valid_from) VALUES (1, 'O''Brien & Co', 'line\\nbreak 😀 \\\\ "q"', '{"a": [1, 2]}', X'00FF10', '2026-11-30 02:47:01.123456'), (2, 'B', NULL, NULL, NULL, NULL);
    INSERT INTO person VALUES (10, 1), (11, 2);
    CREATE VIEW v AS SELECT name FROM company;`);
  const src = await mysql.createConnection({ uri: process.env.MYSQL_TEST_URL + '/exp_src', dateStrings: true, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true,
    typeCast: (f, next) => (f.type === 'JSON' ? f.string('utf8') : next()) });
  const { sql, counts } = await dumpSql(src, { database: 'exp_src' }, { batch: 1 });
  await src.end();
  assert.deepEqual(counts, { company: 2, person: 2 });
  await root.query('USE exp_dst;'); await root.query(sql);
  const pick = db => `SELECT company_id, name, notes, CAST(meta AS CHAR) m, HEX(logo) l, valid_from, up FROM ${db}.company ORDER BY 1`;
  const [a] = await root.query(pick('exp_src'));
  const [b] = await root.query(pick('exp_dst'));
  assert.equal(a[0].name, "O'Brien & Co");
  assert.deepEqual(b, a);
  const [[{ n }]] = await root.query('SELECT COUNT(*) n FROM exp_dst.person');
  assert.equal(n, 2);
  await root.query('DROP DATABASE exp_src; DROP DATABASE exp_dst;');
  await root.end();
});
