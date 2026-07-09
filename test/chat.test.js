'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runChatTurn, buildReplayPrompt } = require('../lib/chat');
const { createMemoryStore } = require('../lib/store');
const { buildScrubber } = require('../lib/scrubber');

const SECRET = 'pat-na1-supersecrettoken';

function makeHub() {
  const events = [];
  return { events, publish: (sessionId, ev) => events.push({ sessionId, ...ev }) };
}

/** Fake agent: emits a tool call + text deltas (leaking SECRET), returns final text. */
function makeFakeAgent({ failOnResume = false } = {}) {
  const calls = [];
  return {
    calls,
    async runTurn({ prompt, sdkSessionId, onEvent }) {
      calls.push({ prompt, sdkSessionId });
      if (failOnResume && sdkSessionId) throw new Error('No conversation found with session ID');
      await onEvent({ type: 'tool', tool: 'Bash', inputSummary: `curl -H "Authorization: Bearer ${SECRET}" https://api.hubapi.com` });
      await onEvent({ type: 'text_delta', text: 'Checked ' });
      await onEvent({ type: 'text_delta', text: `with ${SECRET} — all good.` });
      return { text: `Checked with ${SECRET} — all good.`, sdkSessionId: 'sdk-123' };
    },
  };
}

async function setup() {
  const store = createMemoryStore();
  const session = await store.createSession({ title: 't', createdBy: 'paul@shiftcare.com' });
  return { store, session, hub: makeHub(), scrub: buildScrubber([SECRET]) };
}

test('runChatTurn: persists user + assistant messages', async () => {
  const { store, session, hub, scrub } = await setup();
  await runChatTurn({ store, agent: makeFakeAgent(), scrub, hub, session, userEmail: 'paul@shiftcare.com', text: 'check hubspot', systemPrompt: 'sys' });
  const messages = await store.listMessages(session.id);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(messages[0].content, 'check hubspot');
  assert.equal(messages[1].content, 'Checked with [redacted] — all good.');
});

test('runChatTurn: every tool call produces a scrubbed audit row', async () => {
  const { store, session, hub, scrub } = await setup();
  await runChatTurn({ store, agent: makeFakeAgent(), scrub, hub, session, userEmail: 'paul@shiftcare.com', text: 'go', systemPrompt: 'sys' });
  const audit = await store.listAudit(session.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].tool, 'Bash');
  assert.ok(audit[0].input_summary.includes('[redacted]'));
  assert.ok(!audit[0].input_summary.includes(SECRET));
});

test('runChatTurn: streams scrubbed deltas + tool notices + done, in order', async () => {
  const { store, session, hub, scrub } = await setup();
  await runChatTurn({ store, agent: makeFakeAgent(), scrub, hub, session, userEmail: 'paul@shiftcare.com', text: 'go', systemPrompt: 'sys' });
  const types = hub.events.map(e => e.type);
  assert.deepEqual(types, ['user_message', 'tool', 'delta', 'delta', 'assistant_message', 'done']);
  const leaked = hub.events.filter(e => JSON.stringify(e).includes(SECRET));
  assert.deepEqual(leaked, [], 'no event may contain the raw secret');
  assert.ok(hub.events.find(e => e.type === 'delta' && e.text.includes('[redacted]')));
});

test('runChatTurn: stores the SDK session id for native resume next turn', async () => {
  const { store, session, hub, scrub } = await setup();
  await runChatTurn({ store, agent: makeFakeAgent(), scrub, hub, session, userEmail: 'paul@shiftcare.com', text: 'go', systemPrompt: 'sys' });
  const after = await store.getSession(session.id);
  assert.equal(after.sdk_session_id, 'sdk-123');
});

test('runChatTurn: passes stored sdk_session_id to the agent (resume)', async () => {
  const { store, session, hub, scrub } = await setup();
  await store.setSdkSessionId(session.id, 'sdk-old');
  const agent = makeFakeAgent();
  const resumed = await store.getSession(session.id);
  await runChatTurn({ store, agent, scrub, hub, session: resumed, userEmail: 'paul@shiftcare.com', text: 'again', systemPrompt: 'sys' });
  assert.equal(agent.calls[0].sdkSessionId, 'sdk-old');
});

test('runChatTurn: falls back to history replay when native resume fails', async () => {
  const { store, session, hub, scrub } = await setup();
  await store.addMessage({ sessionId: session.id, role: 'user', content: 'earlier question' });
  await store.addMessage({ sessionId: session.id, role: 'assistant', content: 'earlier answer' });
  await store.setSdkSessionId(session.id, 'sdk-gone');

  const agent = makeFakeAgent({ failOnResume: true });
  const resumed = await store.getSession(session.id);
  await runChatTurn({ store, agent, scrub, hub, session: resumed, userEmail: 'paul@shiftcare.com', text: 'follow-up', systemPrompt: 'sys' });

  assert.equal(agent.calls.length, 2, 'retried after resume failure');
  assert.equal(agent.calls[1].sdkSessionId, null, 'retry does not resume');
  assert.ok(agent.calls[1].prompt.includes('earlier question'));
  assert.ok(agent.calls[1].prompt.includes('earlier answer'));
  assert.ok(agent.calls[1].prompt.includes('follow-up'));
  const messages = await store.listMessages(session.id);
  assert.equal(messages[messages.length - 1].role, 'assistant', 'turn still completes');
});

test('runChatTurn: propagates agent failure when there is nothing to resume', async () => {
  const { store, session, hub, scrub } = await setup();
  const agent = { async runTurn() { throw new Error('api down'); } };
  await assert.rejects(
    () => runChatTurn({ store, agent, scrub, hub, session, userEmail: 'p@x.com', text: 'go', systemPrompt: 'sys' }),
    /api down/
  );
});

test('buildReplayPrompt: renders roles and appends the new message', () => {
  const p = buildReplayPrompt(
    [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }],
    'q2'
  );
  assert.ok(p.includes('User: q1'));
  assert.ok(p.includes('Assistant: a1'));
  assert.ok(/New user message:\nq2$/.test(p));
});
