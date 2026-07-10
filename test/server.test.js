'use strict';

// Env must be pinned before server.js is required — it wires the store,
// agent, and auth from process.env at module load.
process.env.NODE_ENV = 'test';
process.env.DEV_LOGIN = '1';
process.env.ALLOWED_EMAILS = 'dev@localhost';
process.env.AGENT_STUB = '1';
process.env.APPROVAL_TIMEOUT_MS = '15000';
delete process.env.DATABASE_URL;

const test = require('node:test');
const assert = require('node:assert/strict');

const { app, runningTurns } = require('../server');

let server;
let base;
let cookie;

async function req(path, opts = {}) {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function until(fn, what, deadlineMs = 10000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test.before(async () => {
  server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/auth/dev`, { redirect: 'manual' });
  cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
});

test.after(() => server.close());

test('GET messages: turnRunning is false when no turn is in flight', async () => {
  const { body: created } = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'idle' }) });
  const { status, body } = await req(`/api/sessions/${created.session.id}/messages`);
  assert.equal(status, 200);
  assert.equal(body.turnRunning, false);
  assert.ok(Array.isArray(body.messages));
  assert.ok(Array.isArray(body.approvals));
});

test('GET messages: turnRunning reflects the runningTurns set', async () => {
  const { body: created } = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'flagged' }) });
  const id = created.session.id;
  runningTurns.add(id);
  try {
    const { body } = await req(`/api/sessions/${id}/messages`);
    assert.equal(body.turnRunning, true);
  } finally {
    runningTurns.delete(id);
  }
  const { body: after } = await req(`/api/sessions/${id}/messages`);
  assert.equal(after.turnRunning, false);
});

test('turnRunning is true while a turn is parked on an approval, false after it finishes', async () => {
  const { body: created } = await req('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'deploy' }) });
  const id = created.session.id;

  // Stub agent parks a "deploy" prompt on a human approval — the turn stays running.
  const { status } = await req('/api/chat', {
    method: 'POST',
    body: JSON.stringify({ sessionId: id, text: 'please deploy the latest build' }),
  });
  assert.equal(status, 202);

  const parked = await until(async () => {
    const { body } = await req(`/api/sessions/${id}/messages`);
    const pending = (body.approvals || []).find(a => a.status === 'pending');
    return pending ? body : null;
  }, 'pending approval');
  assert.equal(parked.turnRunning, true);

  // A second message while the turn runs is rejected.
  const dup = await req('/api/chat', { method: 'POST', body: JSON.stringify({ sessionId: id, text: 'again' }) });
  assert.equal(dup.status, 409);

  const approvalId = parked.approvals.find(a => a.status === 'pending').id;
  await req(`/api/approvals/${approvalId}/approve`, { method: 'POST' });

  const finished = await until(async () => {
    const { body } = await req(`/api/sessions/${id}/messages`);
    return body.turnRunning === false && body.messages.some(m => m.role === 'assistant') ? body : null;
  }, 'turn to finish');
  assert.equal(finished.turnRunning, false);
});
