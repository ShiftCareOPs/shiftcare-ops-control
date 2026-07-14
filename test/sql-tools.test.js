'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { stripSqlLiterals, checkReadOnlySql } = require('../lib/sql-guard');
const { createMemoryStore } = require('../lib/store');
const { createAuditLog } = require('../lib/audit');
const { buildToolbelt, DEFINITIONS } = require('../lib/tools');

test('SQL guard permits one read-only statement and ignores keywords in literals/comments', () => {
  const allowed = [
    'SELECT 1',
    'WITH x AS (SELECT 1 AS n) SELECT * FROM x',
    'SHOW statement_timeout',
    'EXPLAIN SELECT * FROM hs_companies',
    'TABLE hs_companies',
    "VALUES ('drop table users'), ('update is text')",
    "SELECT E'escaped\\\' delete text' AS note",
    '/* nested /* update */ comment */ SELECT 1 -- delete',
    'SELECT $$ drop table users; $$ AS harmless',
  ];
  for (const sql of allowed) assert.equal(checkReadOnlySql(sql).ok, true, sql);
});

test('SQL guard rejects writes, stacked statements, and malformed quoting', () => {
  const blocked = [
    'DELETE FROM hs_companies',
    'WITH gone AS (DELETE FROM x RETURNING *) SELECT * FROM gone',
    'SELECT 1; DROP TABLE x',
    'SELECT * INTO temp x FROM hs_companies',
    'EXPLAIN ANALYZE INSERT INTO x VALUES (1)',
    "SELECT 'unterminated",
    'SELECT 1 /* unterminated',
    'SET statement_timeout = 0',
  ];
  for (const sql of blocked) assert.equal(checkReadOnlySql(sql).ok, false, sql);
});

test('SQL guard blocks side-effecting and privileged SELECT functions', () => {
  const blocked = [
    "SELECT pg_notify('channel', 'payload')",
    'SELECT pg_terminate_backend(123)',
    "SELECT set_config('statement_timeout', '0', false)",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT dblink_exec('remote', 'DELETE FROM x')",
    "SELECT nextval('important_sequence')",
    'SELECT pg_advisory_lock_shared(1)',
  ];
  for (const sql of blocked) {
    const verdict = checkReadOnlySql(sql);
    assert.equal(verdict.ok, false, sql);
    assert.match(verdict.reason, /function|keyword/);
  }
});

test('SQL lexer handles nested comments, E strings, dollar quotes, and fails closed', () => {
  assert.equal(stripSqlLiterals("SELECT E'abc\\\'def'"), 'SELECT  ');
  assert.match(stripSqlLiterals('SELECT $tag$; DROP$tag$'), /^SELECT\s+$/);
  assert.equal(stripSqlLiterals('SELECT /* a /* b */ c */ 1').replace(/\s+/g, ' ').trim(), 'SELECT 1');
  assert.equal(stripSqlLiterals('SELECT $tag$never closes'), null);
});

test('agent definitions expose only read-only warehouse, Railway, and runbook tools', () => {
  assert.deepEqual(
    DEFINITIONS.map(d => d.name),
    ['query_warehouse', 'railway_status', 'railway_logs', 'list_runbooks', 'read_runbook']
  );
});

test('warehouse tool bounds rows in SQL, redacts output, and audits attribution', async () => {
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: s => s.replaceAll('sensitive-value', '[redacted]') });
  let queryText;
  const warehousePool = {
    async query(q) {
      queryText = q.text;
      return { rows: [{ n: 1 }, { n: 2 }, { n: 3 }, { leaked: 'sensitive-value' }], rowCount: 4 };
    },
  };
  const toolbelt = buildToolbelt({
    config: { sqlRowLimit: 3, railwayApiToken: '', railwayProjectId: '' },
    store, audit, redact: s => s.replaceAll('sensitive-value', '[redacted]'), warehousePool,
  });
  const result = await toolbelt.execute(
    'query_warehouse', { sql: 'SELECT * FROM hs_companies;', row_limit: 3 },
    { actorEmail: 'member@shiftcare.com', sessionId: 'session-id' }
  );
  assert.equal(result.isError, undefined);
  assert.match(queryText, /^SELECT \* FROM \(SELECT \* FROM hs_companies\) AS _oa_bounded_query LIMIT 4$/);
  assert.equal(result.content.includes('sensitive-value'), false);
  assert.equal(JSON.parse(result.content).truncated, true);
  const rows = await store.listAudit({ limit: 10 });
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.actor_email === 'member@shiftcare.com'));
  assert.ok(rows.some(r => r.action === 'tool.query_warehouse.requested'));
  const completed = rows.find(r => r.action === 'tool.query_warehouse');
  assert.equal(completed.params.sessionId, 'session-id');
});

test('every error/unknown tool call is audited and audit failure withholds output', async () => {
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: s => s });
  const toolbelt = buildToolbelt({
    config: { sqlRowLimit: 10, railwayApiToken: '', railwayProjectId: '' },
    store, audit, redact: s => s, warehousePool: null,
  });
  await toolbelt.execute('unknown_tool', {}, { actorEmail: 'a@shiftcare.com', sessionId: 's' });
  await toolbelt.execute('query_warehouse', { sql: 'DROP TABLE x' }, { actorEmail: 'a@shiftcare.com', sessionId: 's' });
  const rows = await store.listAudit({ limit: 10 });
  assert.equal(rows.length, 4);
  assert.equal(rows.filter(r => r.error).length, 2);
  assert.equal(rows.filter(r => r.action.endsWith('.requested')).length, 2);

  const broken = buildToolbelt({
    config: { sqlRowLimit: 10, railwayApiToken: '', railwayProjectId: '' },
    store,
    audit: { record: async () => { throw new Error('audit down'); } },
    redact: s => s,
    warehousePool: null,
  });
  const withheld = await broken.execute('list_runbooks', {}, { actorEmail: 'a@shiftcare.com', sessionId: 's' });
  assert.equal(withheld.isError, true);
  assert.match(withheld.content, /not executed/);
});

test('the common execution wrapper audits every defined agent tool', async () => {
  const store = createMemoryStore();
  await store.upsertRunbook({
    slug: 'one', title: 'One', contentMd: 'body', actorEmail: 'author@shiftcare.com',
  });
  const audit = createAuditLog({ store, redact: s => s });
  const toolbelt = buildToolbelt({
    config: { sqlRowLimit: 10, railwayApiToken: '', railwayProjectId: '' },
    store, audit, redact: s => s, warehousePool: null,
  });
  const inputs = {
    query_warehouse: { sql: 'SELECT 1' },
    railway_status: {},
    railway_logs: {},
    list_runbooks: {},
    read_runbook: { slug: 'one' },
  };
  for (const definition of DEFINITIONS) {
    await toolbelt.execute(definition.name, inputs[definition.name], {
      actorEmail: 'member@shiftcare.com', sessionId: 's',
    });
  }
  const rows = await store.listAudit({ actor: 'member@shiftcare.com', action: 'tool.', limit: 20 });
  const completed = rows.filter(r => !r.action.endsWith('.requested'));
  assert.deepEqual(new Set(completed.map(r => r.action)), new Set(DEFINITIONS.map(d => `tool.${d.name}`)));
  assert.equal(rows.filter(r => r.action.endsWith('.requested')).length, DEFINITIONS.length);
});

test('Railway tools use project-token auth and fail closed on project mismatch', async () => {
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: s => s });
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    const body = JSON.parse(options.body);
    if (body.query.includes('projectToken')) {
      return { ok: true, status: 200, json: async () => ({ data: { projectToken: { projectId: 'new-ops-project', environmentId: 'prod' } } }) };
    }
    if (body.query.includes('project(id:')) {
      return { ok: true, status: 200, json: async () => ({ data: { project: {
        id: 'new-ops-project', name: 'ops',
        services: { edges: [{ node: { id: 'service-1', name: 'console' } }] },
        environments: { edges: [{ node: { id: 'prod', name: 'production' } }] },
      } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ data: { deployments: { edges: [{ node: {
      id: 'deployment-1', status: 'SUCCESS', createdAt: '2026-07-15T00:00:00Z', staticUrl: null,
    } }] } } }) };
  };
  const toolbelt = buildToolbelt({
    config: { sqlRowLimit: 10, railwayApiToken: 'project-token-value', railwayProjectId: 'new-ops-project' },
    store, audit, redact: s => s, warehousePool: null, fetchImpl,
  });
  const ok = await toolbelt.execute('railway_status', {}, { actorEmail: 'a@shiftcare.com', sessionId: 's' });
  assert.equal(ok.isError, undefined);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].options.headers['Project-Access-Token'], 'project-token-value');
  assert.equal('Authorization' in requests[0].options.headers, false);
  assert.deepEqual(JSON.parse(requests[2].options.body).variables.input, {
    projectId: 'new-ops-project', serviceId: 'service-1',
  });

  const mismatch = buildToolbelt({
    config: { sqlRowLimit: 10, railwayApiToken: 'project-token-value', railwayProjectId: 'wrong-project' },
    store, audit, redact: s => s, warehousePool: null, fetchImpl,
  });
  const denied = await mismatch.execute('railway_status', {}, { actorEmail: 'a@shiftcare.com', sessionId: 's' });
  assert.equal(denied.isError, true);
  assert.match(denied.content, /does not match configured RAILWAY_PROJECT_ID/);
});
