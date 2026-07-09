'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPgStore } = require('../lib/store');
const { createResilientStore } = require('../lib/resilient-store');

const quietLog = { error: () => {}, warn: () => {} };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Fake pg pool: flip `failing` to simulate an outage; records queries. */
function makeFakePool({ failing = false } = {}) {
  return {
    failing,
    queries: [],
    async query(sql, params) {
      if (this.failing) throw new Error('connect ECONNREFUSED 10.0.0.1:5432');
      this.queries.push(String(sql));
      // Shape is close enough for every store method (RETURNING * / SELECT).
      return { rows: [{ id: 'row-1', title: 't', created_by: 'x', sdk_session_id: null }] };
    },
  };
}

function makeStore(pool, retryIntervalMs = 10) {
  return createResilientStore({ pgStore: createPgStore(pool), retryIntervalMs, log: quietLog });
}

test('db-down boot: init resolves (no throw), state degraded', async () => {
  const store = makeStore(makeFakePool({ failing: true }));
  await store.init(); // must not reject
  assert.equal(store.dbState(), 'down');
  assert.equal(store.kind, 'degraded');
});

test('db-down: sessions/messages/audit still work, held in memory', async () => {
  const store = makeStore(makeFakePool({ failing: true }));
  await store.init();
  const session = await store.createSession({ title: 'outage session', createdBy: 'paul@shiftcare.com' });
  assert.ok(session.id, 'session created despite DB down');
  await store.addMessage({ sessionId: session.id, role: 'user', content: 'hello during outage' });
  await store.addAudit({ sessionId: session.id, tool: 'Bash', inputSummary: 'psql -c "SELECT 1"' });
  const messages = await store.listMessages(session.id);
  const audit = await store.listAudit(session.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, 'hello during outage');
  assert.equal(audit.length, 1);
  assert.equal((await store.getSession(session.id)).id, session.id);
});

test('db-down: ping never throws and reports down', async () => {
  const store = makeStore(makeFakePool({ failing: true }));
  await store.init();
  await store.ping(); // must not reject
  assert.equal(store.dbState(), 'down');
});

test('mid-flight outage: pg call failure degrades and the call still succeeds', async () => {
  const pool = makeFakePool();
  const store = makeStore(pool);
  await store.init();
  assert.equal(store.dbState(), 'ok');

  pool.failing = true; // DB dies after boot
  const session = await store.createSession({ title: 'after outage', createdBy: 'p@x.com' });
  assert.ok(session.id, 'call fell through to memory instead of throwing');
  assert.equal(store.dbState(), 'down');
});

test('reconnect timer: flips back to pg persistence when the DB recovers', async () => {
  const pool = makeFakePool({ failing: true });
  const store = makeStore(pool, 10);
  await store.init();
  assert.equal(store.dbState(), 'down');

  pool.failing = false; // DB comes back
  for (let i = 0; i < 50 && store.dbState() === 'down'; i++) await sleep(10);
  assert.equal(store.dbState(), 'ok', 'retry timer restored pg mode');

  pool.queries.length = 0;
  await store.createSession({ title: 'post-recovery', createdBy: 'p@x.com' });
  assert.ok(pool.queries.some(q => q.includes('INSERT INTO oa_sessions')), 'writes go to pg again');
});

test('reconnect keeps retrying while the DB stays down', async () => {
  const pool = makeFakePool({ failing: true });
  const store = makeStore(pool, 10);
  await store.init();
  await sleep(60); // several retry intervals pass, all failing
  assert.equal(store.dbState(), 'down');
  pool.failing = false;
  for (let i = 0; i < 50 && store.dbState() === 'down'; i++) await sleep(10);
  assert.equal(store.dbState(), 'ok');
});
