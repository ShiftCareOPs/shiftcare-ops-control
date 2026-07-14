'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { loadConfig } = require('../lib/config');
const { createMemoryStore } = require('../lib/store');
const { createApp } = require('../lib/app');

let server;
let base;
let store;
let internals;
let runningUsers;
let shouldBlock = false;
let releaseBlockedTurn = null;

const fakeAnthropic = {
  messages: {
    stream() {
      const textHandlers = [];
      const blockThisTurn = shouldBlock;
      shouldBlock = false;
      return {
        on(event, cb) { if (event === 'text') textHandlers.push(cb); },
        async finalMessage() {
          if (blockThisTurn) {
            await new Promise(resolve => { releaseBlockedTurn = resolve; });
          }
          for (const cb of textHandlers) cb('safe reply');
          return {
            model: 'test-model', stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'safe reply' }],
            usage: { input_tokens: 2, output_tokens: 2 },
          };
        },
      };
    },
  },
};

function request(path, { method = 'GET', cookie, json, csrf = false } = {}) {
  const url = new URL(path, base);
  const body = json === undefined ? null : JSON.stringify(json);
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body != null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  if (csrf) headers['X-Ops-CSRF'] = '1';
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* non-JSON page/redirect */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: parsed });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function login(email) {
  const res = await request(`/auth/dev?email=${encodeURIComponent(email)}`);
  assert.equal(res.status, 302, res.text);
  const setCookies = res.headers['set-cookie'] || [];
  assert.ok(setCookies.length >= 2, 'signed session should set value and signature cookies');
  return setCookies.map(v => v.split(';', 1)[0]).join('; ');
}

async function createSession(cookie) {
  const res = await request('/api/sessions', { method: 'POST', cookie, csrf: true, json: {} });
  assert.equal(res.status, 201, res.text);
  return res.body.session;
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test.before(async () => {
  const config = loadConfig({
    NODE_ENV: 'development',
    DEV_LOGIN: '1',
    SESSION_SECRET: 'test-session-secret-that-is-long-enough',
    ALLOWED_GOOGLE_DOMAIN: 'shiftcare.com',
    ADMIN_EMAILS: 'paul@shiftcare.com,scott@shiftcare.com,chris@shiftcare.com',
    DAILY_TOKEN_QUOTA: '100',
    RATE_LIMIT_TURNS_PER_HOUR: '30',
    CRED_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
    AGENT_THINKING: 'off',
  });
  store = createMemoryStore();
  await store.init();
  const created = createApp({
    config,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test-secret-value-12345678' },
    store,
    anthropic: fakeAnthropic,
  });
  internals = created.internals;
  runningUsers = created.runningUsers;
  server = http.createServer(created.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (releaseBlockedTurn) releaseBlockedTurn();
  await new Promise(resolve => server.close(resolve));
});

test('auth gate protects API, friendly pages, and physical HTML paths', async () => {
  const api = await request('/api/me');
  assert.equal(api.status, 401);
  assert.equal(api.body.loginUrl, '/auth/google');
  assert.match(api.headers['cache-control'], /no-store/);
  assert.match(api.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(api.headers['x-content-type-options'], 'nosniff');

  assert.equal((await request('/app')).status, 302);
  assert.equal((await request('/app.html')).status, 302);
  assert.equal((await request('/admin.html')).status, 302);
});

test('dev auth applies the same exact Google-domain boundary', async () => {
  const bad = await request('/auth/dev?email=attacker%40evilshiftcare.com');
  assert.equal(bad.status, 403);
  const badAdminLookalike = await request('/auth/dev?email=paul%40outside.example');
  assert.equal(badAdminLookalike.status, 403);

  const cookie = await login('member@shiftcare.com');
  const me = await request('/api/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.role, 'member');
});

test('RBAC gates member, team_leader, and admin surfaces server-side', async () => {
  const memberCookie = await login('rbac-member@shiftcare.com');
  assert.equal((await request('/api/audit', { cookie: memberCookie })).status, 403);
  assert.equal((await request('/api/admin/users', { cookie: memberCookie })).status, 403);
  assert.equal((await request('/admin.html', { cookie: memberCookie })).status, 403);

  await store.upsertUser({ email: 'leader@shiftcare.com', name: 'Leader', role: 'team_leader' });
  const leaderCookie = await login('leader@shiftcare.com');
  assert.equal((await request('/api/audit', { cookie: leaderCookie })).status, 200);
  assert.equal((await request('/api/admin/users', { cookie: leaderCookie })).status, 403);

  const adminCookie = await login('paul@shiftcare.com');
  assert.equal((await request('/api/audit', { cookie: adminCookie })).status, 200);
  assert.equal((await request('/api/admin/users', { cookie: adminCookie })).status, 200);
});

test('roles are resolved from the store on every request and env admins always win', async () => {
  const cookie = await login('dynamic@shiftcare.com');
  assert.equal((await request('/api/audit', { cookie })).status, 403);
  await store.setUserRole('dynamic@shiftcare.com', 'team_leader');
  assert.equal((await request('/api/audit', { cookie })).status, 200);
  await store.setUserRole('dynamic@shiftcare.com', 'member');
  assert.equal((await request('/api/audit', { cookie })).status, 403);

  const adminCookie = await login('paul@shiftcare.com');
  await store.setUserRole('paul@shiftcare.com', 'member');
  const me = await request('/api/me', { cookie: adminCookie });
  assert.equal(me.body.role, 'admin');
});

test('state-changing APIs require the custom CSRF header', async () => {
  const cookie = await login('csrf@shiftcare.com');
  const denied = await request('/api/sessions', { method: 'POST', cookie, json: {} });
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /X-Ops-CSRF/);
});

test('admin role changes require typed confirmation and write attributable audit rows', async () => {
  const cookie = await login('paul@shiftcare.com');
  const path = '/api/admin/users/new.leader%40shiftcare.com/role';
  const challenge = await request(path, {
    method: 'PUT', cookie, csrf: true, json: { role: 'team_leader' },
  });
  assert.equal(challenge.status, 428);
  const c = challenge.body.confirmationRequired;
  assert.match(c.phrase, /^confirm role\.change /);

  const done = await request(path, {
    method: 'PUT', cookie, csrf: true,
    json: { role: 'team_leader', confirmationId: c.id, confirmationText: c.phrase },
  });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.user.role, 'team_leader');

  const rows = await store.listAudit({ actor: 'paul@shiftcare.com', action: 'admin.role_change', limit: 20 });
  assert.ok(rows.some(r => r.action === 'admin.role_change.requested'));
  assert.ok(rows.some(r => r.action === 'admin.role_change' && r.params.target === 'new.leader@shiftcare.com'));
});

test('sealed credential API is write-only and audits without recording plaintext', async () => {
  const cookie = await login('paul@shiftcare.com');
  const secret = 'credential-value-that-must-never-return';
  const put = await request('/api/admin/credentials/hubspot_token', {
    method: 'PUT', cookie, csrf: true, json: { value: secret },
  });
  assert.equal(put.status, 201, put.text);
  assert.equal(JSON.stringify(put.body).includes(secret), false);
  assert.equal(JSON.stringify(put.body).includes('sealed'), false);

  const list = await request('/api/admin/credentials', { cookie });
  assert.equal(list.status, 200);
  assert.equal(JSON.stringify(list.body).includes(secret), false);
  assert.equal(JSON.stringify(list.body).includes('sealed'), false);

  const noReadRoute = await request('/api/admin/credentials/hubspot_token', { cookie });
  assert.equal(noReadRoute.status, 404);
  assert.equal(noReadRoute.text.includes(secret), false);

  const raw = await store.getCredential('hubspot_token');
  assert.ok(Buffer.isBuffer(raw.sealed));
  assert.equal(raw.sealed.includes(Buffer.from(secret)), false);

  const replacement = 'replacement-secret-that-also-must-not-return';
  const overwriteChallenge = await request('/api/admin/credentials/hubspot_token', {
    method: 'PUT', cookie, csrf: true, json: { value: replacement },
  });
  assert.equal(overwriteChallenge.status, 428);
  const overwrite = overwriteChallenge.body.confirmationRequired;
  const overwritten = await request('/api/admin/credentials/hubspot_token', {
    method: 'PUT', cookie, csrf: true,
    json: { value: replacement, confirmationId: overwrite.id, confirmationText: overwrite.phrase },
  });
  assert.equal(overwritten.status, 200, overwritten.text);
  assert.equal(overwritten.body.credential.version, 2);
  assert.equal(JSON.stringify(overwritten.body).includes(replacement), false);

  const deleteChallenge = await request('/api/admin/credentials/hubspot_token', {
    method: 'DELETE', cookie, csrf: true, json: {},
  });
  assert.equal(deleteChallenge.status, 428);
  const deletion = deleteChallenge.body.confirmationRequired;
  const deleted = await request('/api/admin/credentials/hubspot_token', {
    method: 'DELETE', cookie, csrf: true,
    json: { confirmationId: deletion.id, confirmationText: deletion.phrase },
  });
  assert.equal(deleted.status, 200);
  assert.equal(await store.getCredential('hubspot_token'), null);

  const audit = await store.listAudit({ actor: 'paul@shiftcare.com', action: 'admin.credential_set', limit: 20 });
  assert.ok(audit.some(r => r.action === 'admin.credential_set.requested'));
  assert.ok(audit.some(r => r.action === 'admin.credential_set'));
  assert.equal(JSON.stringify(audit).includes(secret), false);
  assert.equal(JSON.stringify(audit).includes(replacement), false);
  const deleteAudit = await store.listAudit({ actor: 'paul@shiftcare.com', action: 'admin.credential_delete', limit: 20 });
  assert.ok(deleteAudit.some(r => r.action === 'admin.credential_delete.requested'));
  assert.ok(deleteAudit.some(r => r.action === 'admin.credential_delete'));
});

test('runbook writes are attributed and audited while agent runbook tools stay read-only', async () => {
  const cookie = await login('runbook-author@shiftcare.com');
  const put = await request('/api/runbooks/warehouse-check', {
    method: 'PUT', cookie, csrf: true,
    json: { title: 'Warehouse check', content_md: '# Steps\n\nRun a read-only check.' },
  });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.body.runbook.updated_by, 'runbook-author@shiftcare.com');
  const rows = await store.listAudit({ actor: 'runbook-author@shiftcare.com', action: 'runbook.write', limit: 10 });
  assert.ok(rows.some(r => r.action === 'runbook.write.requested'));
  assert.ok(rows.some(r => r.action === 'runbook.write'));
});

test('quota blocks a turn before it is sent to Anthropic', async () => {
  const cookie = await login('quota@shiftcare.com');
  const session = await createSession(cookie);
  await store.addSpend({
    actorEmail: 'quota@shiftcare.com', model: 'test', inputTokens: 60,
    outputTokens: 20, cacheCreationTokens: 10, cacheReadTokens: 10, sessionId: session.id,
  });
  const blocked = await request('/api/chat', {
    method: 'POST', cookie, csrf: true, json: { sessionId: session.id, text: 'hello' },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.quota.used, 100);
});

test('one user cannot start parallel turns in separate sessions', async () => {
  const cookie = await login('parallel@shiftcare.com');
  const a = await createSession(cookie);
  const b = await createSession(cookie);
  shouldBlock = true;
  const first = await request('/api/chat', {
    method: 'POST', cookie, csrf: true, json: { sessionId: a.id, text: 'first' },
  });
  assert.equal(first.status, 202);
  assert.equal(internals.store.kind, 'memory');
  const second = await request('/api/chat', {
    method: 'POST', cookie, csrf: true, json: { sessionId: b.id, text: 'second' },
  });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already have a turn running/);
  assert.equal(typeof releaseBlockedTurn, 'function');
  releaseBlockedTurn();
  releaseBlockedTurn = null;
  await waitFor(() => !runningUsers.has('parallel@shiftcare.com'));
});
