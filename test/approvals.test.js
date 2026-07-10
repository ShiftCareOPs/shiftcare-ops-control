'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createApprovalManager } = require('../lib/approvals');
const { createMemoryStore } = require('../lib/store');
const { buildPermissionGate, runChatTurn } = require('../lib/chat');
const { buildScrubber } = require('../lib/scrubber');

const silentLog = { error() {}, warn() {} };

function makeHub() {
  const events = [];
  return { events, publish: (sessionId, ev) => events.push({ sessionId, ...ev }) };
}

async function setup({ timeoutMs = 5000 } = {}) {
  const store = createMemoryStore();
  const session = await store.createSession({ title: 't', createdBy: 'paul@shiftcare.com' });
  const approvals = createApprovalManager({ store, timeoutMs, log: silentLog });
  return { store, session, approvals, hub: makeHub(), scrub: buildScrubber([]) };
}

// ---------------------------------------------------------------------------
// manager lifecycle
// ---------------------------------------------------------------------------

test('approve resolves the pending promise and records decided_by', async () => {
  const { store, session, approvals } = await setup();
  const { row, promise } = await approvals.request({
    sessionId: session.id, tool: 'Bash',
    input: { command: 'railway up' }, commandText: 'railway up',
  });
  assert.equal(row.status, 'pending');
  assert.equal(approvals.isPending(row.id), true);

  const decided = await approvals.decide(row.id, 'approved', 'paul@shiftcare.com');
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decided_by, 'paul@shiftcare.com');
  assert.ok(decided.decided_at);

  const outcome = await promise;
  assert.equal(outcome.status, 'approved');
  assert.equal(outcome.decidedBy, 'paul@shiftcare.com');

  const persisted = await store.getApproval(row.id);
  assert.equal(persisted.status, 'approved');
  assert.equal(persisted.decided_by, 'paul@shiftcare.com');
  assert.equal(approvals.isPending(row.id), false);
});

test('deny resolves the pending promise with denied', async () => {
  const { session, approvals } = await setup();
  const { row, promise } = await approvals.request({
    sessionId: session.id, tool: 'Bash', input: { command: 'railway up' }, commandText: 'railway up',
  });
  await approvals.decide(row.id, 'denied', 'andrew@shiftcare.com');
  const outcome = await promise;
  assert.equal(outcome.status, 'denied');
  assert.equal(outcome.decidedBy, 'andrew@shiftcare.com');
});

test('timeout expires the request and auto-denies', async () => {
  const { store, session, approvals } = await setup({ timeoutMs: 30 });
  const { row, promise } = await approvals.request({
    sessionId: session.id, tool: 'Bash', input: { command: 'railway up' }, commandText: 'railway up',
  });
  const outcome = await promise; // resolves via the expiry timer
  assert.equal(outcome.status, 'expired');
  assert.equal(outcome.decidedBy, null);
  const persisted = await store.getApproval(row.id);
  assert.equal(persisted.status, 'expired');
});

test('deciding twice / after expiry returns null (single resolution)', async () => {
  const { session, approvals } = await setup();
  const { row, promise } = await approvals.request({
    sessionId: session.id, tool: 'Bash', input: {}, commandText: 'x',
  });
  const first = await approvals.decide(row.id, 'approved', 'paul@shiftcare.com');
  assert.ok(first);
  const second = await approvals.decide(row.id, 'denied', 'someone@shiftcare.com');
  assert.equal(second, null);
  assert.equal((await promise).status, 'approved'); // first decision wins
});

test('deciding an unknown id returns null; invalid status rejects', async () => {
  const { approvals } = await setup();
  assert.equal(await approvals.decide('nope', 'approved', 'x@y.com'), null);
  await assert.rejects(() => approvals.decide('nope', 'expired', 'x@y.com'), /invalid approval status/);
});

test('approvals work when persistence fails mid-decision (degraded resilience)', async () => {
  const { store, session } = await setup();
  const flaky = {
    ...store,
    async decideApproval() { throw new Error('db down'); },
  };
  const approvals = createApprovalManager({ store: flaky, timeoutMs: 5000, log: silentLog });
  const { row, promise } = await approvals.request({
    sessionId: session.id, tool: 'Bash', input: {}, commandText: 'railway up',
  });
  const decided = await approvals.decide(row.id, 'approved', 'paul@shiftcare.com');
  assert.equal(decided.status, 'approved'); // synthesized from the pending row
  assert.equal((await promise).status, 'approved');
});

// ---------------------------------------------------------------------------
// permission gate (classify → SSE → audit → decision)
// ---------------------------------------------------------------------------

test('gate: allow decisions pass straight through, no approval row', async () => {
  const { store, session, approvals, hub, scrub } = await setup();
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const verdict = await gate('Bash', { command: 'psql "$DATABASE_URL" -c "SELECT 1"' });
  assert.equal(verdict.behavior, 'allow');
  assert.equal((await store.listApprovals(session.id)).length, 0);
  assert.equal(hub.events.length, 0);
});

test('gate: deny publishes policy_deny and audits, never asks a human', async () => {
  const { store, session, approvals, hub, scrub } = await setup();
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const verdict = await gate('Bash', { command: 'railway ssh keys' });
  assert.equal(verdict.behavior, 'deny');
  assert.match(verdict.message, /Blocked by policy/);
  assert.equal((await store.listApprovals(session.id)).length, 0);
  assert.equal(hub.events[0].type, 'policy_deny');
  const audit = await store.listAudit(session.id);
  assert.equal(audit.length, 1);
  assert.match(audit[0].input_summary, /^\[policy-deny\]/);
});

test('gate: approve path emits approval_required with FULL command text, then allow on approval', async () => {
  const { store, session, approvals, hub, scrub } = await setup();
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const longCmd = 'railway up --service ops-agent --detach # ' + 'x'.repeat(600);

  const verdictP = gate('Bash', { command: longCmd });
  await new Promise(r => setTimeout(r, 10)); // let the request land

  const required = hub.events.find(e => e.type === 'approval_required');
  assert.ok(required, 'approval_required emitted');
  assert.equal(required.approval.commandText, longCmd, 'full text, not a 500-char summary');
  assert.equal(required.approval.status, 'pending');
  assert.equal(required.approval.requestedBy, 'agent');

  await approvals.decide(required.approval.id, 'approved', 'paul@shiftcare.com');
  const verdict = await verdictP;
  assert.equal(verdict.behavior, 'allow');

  const decidedEv = hub.events.find(e => e.type === 'approval_decided');
  assert.equal(decidedEv.approval.status, 'approved');
  assert.equal(decidedEv.approval.decidedBy, 'paul@shiftcare.com');

  const audit = await store.listAudit(session.id);
  assert.equal(audit.length, 2, 'request + decision audit rows');
  assert.match(audit[0].input_summary, /^\[approval-requested /);
  assert.match(audit[1].input_summary, /^\[approval-approved .*by paul@shiftcare\.com/);
});

test('gate: denial produces deny verdict naming the decider', async () => {
  const { store, session, approvals, hub, scrub } = await setup();
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const verdictP = gate('Bash', { command: 'railway up' });
  await new Promise(r => setTimeout(r, 10));
  const required = hub.events.find(e => e.type === 'approval_required');
  await approvals.decide(required.approval.id, 'denied', 'andrew@shiftcare.com');
  const verdict = await verdictP;
  assert.equal(verdict.behavior, 'deny');
  assert.match(verdict.message, /Denied by andrew@shiftcare\.com/);
  assert.match(verdict.message, /did NOT run/);
});

test('gate: timeout tells the agent the approval expired', async () => {
  const { store, session, hub, scrub } = await setup();
  const approvals = createApprovalManager({ store, timeoutMs: 30, log: silentLog });
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const verdict = await gate('Bash', { command: 'railway up' });
  assert.equal(verdict.behavior, 'deny');
  assert.match(verdict.message, /timed out/);
  const decidedEv = hub.events.find(e => e.type === 'approval_decided');
  assert.equal(decidedEv.approval.status, 'expired');
  const audit = await store.listAudit(session.id);
  assert.match(audit[1].input_summary, /^\[approval-expired .*by timeout/);
});

test('gate: command text is scrubbed before persistence and SSE', async () => {
  const SECRET = 'pat-na1-supersecret';
  const { store, session, approvals, hub } = await setup();
  const scrub = buildScrubber([SECRET]);
  const gate = buildPermissionGate({ store, approvals, scrub, hub, sessionId: session.id });
  const verdictP = gate('Bash', { command: `curl -X POST -H "Authorization: Bearer ${SECRET}" https://api.hubapi.com` });
  await new Promise(r => setTimeout(r, 10));
  const required = hub.events.find(e => e.type === 'approval_required');
  assert.ok(!required.approval.commandText.includes(SECRET));
  assert.ok(required.approval.commandText.includes('[redacted]'));
  const rows = await store.listApprovals(session.id);
  assert.ok(!rows[0].command_text.includes(SECRET));
  await approvals.decide(required.approval.id, 'denied', 'p@x.com');
  await verdictP;
});

// ---------------------------------------------------------------------------
// end-to-end through runChatTurn with a write-attempting fake agent
// ---------------------------------------------------------------------------

function makeWriteAgent() {
  return {
    async runTurn({ onEvent, onPermission }) {
      const verdict = await onPermission('Bash', { command: 'railway up --service ops-agent' });
      const text = verdict.behavior === 'allow' ? 'deployed' : `blocked: ${verdict.message}`;
      await onEvent({ type: 'text_delta', text });
      return { text, sdkSessionId: 'sdk-1' };
    },
  };
}

test('runChatTurn wires the gate: approval mid-turn lets the write proceed', async () => {
  const { store, session, approvals, hub, scrub } = await setup();
  const turn = runChatTurn({
    store, agent: makeWriteAgent(), scrub, hub, session, approvals,
    userEmail: 'paul@shiftcare.com', text: 'deploy it', systemPrompt: 'sys',
  });
  // wait for the approval card, then approve it like the UI would
  let required;
  for (let i = 0; i < 100 && !required; i++) {
    await new Promise(r => setTimeout(r, 5));
    required = hub.events.find(e => e.type === 'approval_required');
  }
  assert.ok(required, 'approval_required reached the stream');
  await approvals.decide(required.approval.id, 'approved', 'paul@shiftcare.com');
  const finalText = await turn;
  assert.equal(finalText, 'deployed');
});

test('runChatTurn without an approval manager fails closed (deny, not crash)', async () => {
  const { store, session, hub, scrub } = await setup();
  const { createAgent } = require('../lib/agent');
  // stub agent's deploy path exercises the fallback policyOnlyPermission
  const agent = createAgent({ AGENT_STUB: '1' });
  const finalText = await runChatTurn({
    store, agent, scrub, hub, session,
    userEmail: 'paul@shiftcare.com', text: 'please deploy the service', systemPrompt: 'sys',
  });
  assert.match(finalText, /not approved/i);
  assert.equal((await store.listApprovals(session.id)).length, 0);
});

test('degraded mode: approvals still work on the in-memory fallback store', async () => {
  const { createResilientStore } = require('../lib/resilient-store');
  const failingPg = new Proxy({}, { get: () => async () => { throw new Error('db down'); } });
  const store = createResilientStore({ pgStore: failingPg, retryIntervalMs: 60_000, log: silentLog });
  await store.init();
  assert.equal(store.dbState(), 'down');

  const session = await store.createSession({ title: 't', createdBy: 'paul@shiftcare.com' });
  const approvals = createApprovalManager({ store, timeoutMs: 5000, log: silentLog });
  const hub = makeHub();
  const gate = buildPermissionGate({ store, approvals, scrub: buildScrubber([]), hub, sessionId: session.id });

  const verdictP = gate('Bash', { command: 'railway restart' });
  await new Promise(r => setTimeout(r, 10));
  const required = hub.events.find(e => e.type === 'approval_required');
  assert.ok(required, 'approval flow reaches the UI while degraded');
  await approvals.decide(required.approval.id, 'approved', 'paul@shiftcare.com');
  assert.equal((await verdictP).behavior, 'allow');
  assert.equal((await store.getApproval(required.approval.id)).status, 'approved');
});
