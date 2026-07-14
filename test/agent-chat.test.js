'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStore } = require('../lib/store');
const { createQuota } = require('../lib/quota');
const { buildRedactor } = require('../lib/redact');
const { buildScrubber } = require('../lib/scrubber');
const { runChatTurn, buildHistory } = require('../lib/chat');
const { summarizeToolInput } = require('../lib/agent');

function fakeClient(messages, emittedChunks, calls) {
  let i = 0;
  return {
    messages: {
      stream(params) {
        const index = i++;
        calls.push(params);
        const handlers = [];
        return {
          on(event, cb) { if (event === 'text') handlers.push(cb); },
          async finalMessage() {
            for (const chunk of emittedChunks[index] || []) {
              for (const cb of handlers) cb(chunk);
            }
            return messages[index];
          },
        };
      },
    },
  };
}

test('chat redacts user/history/stream output, attributes tools, and logs every API usage block', async () => {
  const secret = 'literal-company-secret-without-token-shape';
  const redact = buildRedactor(buildScrubber([secret]));
  const store = createMemoryStore();
  const quota = createQuota({ store, dailyTokenQuota: 1000 });
  const session = await store.createChatSession({ ownerEmail: 'member@shiftcare.com', title: 'New session' });
  const events = [];
  const calls = [];
  const toolContexts = [];
  const anthropic = fakeClient([
    {
      model: 'test-model', stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 2 },
      content: [
        { type: 'text', text: `checking ${secret}` },
        { type: 'tool_use', id: 'tool-1', name: 'read_runbook', input: { slug: `ops-${secret}` } },
      ],
    },
    {
      model: 'test-model', stop_reason: 'end_turn', usage: {
        input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 2,
      },
      content: [{ type: 'text', text: 'final safe answer' }],
    },
  ], [
    [['checking ', secret.slice(0, 12), secret.slice(12)]].flat(),
    ['final safe answer'],
  ], calls);
  const toolbelt = {
    definitions: [{ name: 'read_runbook', input_schema: { type: 'object', properties: {} } }],
    async execute(name, input, ctx) {
      toolContexts.push({ name, input, ctx });
      return { content: 'tool result' };
    },
  };
  const hub = { publish(sessionId, event) { events.push({ sessionId, ...event }); } };

  const final = await runChatTurn({
    store, quota, hub, anthropic, toolbelt, redact, session,
    config: {
      agentModel: 'test-model', agentMaxTokens: 1000,
      maxToolRounds: 3, agentThinking: 'off',
    },
    userEmail: 'member@shiftcare.com',
    text: `please inspect ${secret}`,
    systemPrompt: 'test system',
  });

  assert.equal(final.includes(secret), false);
  assert.equal(JSON.stringify(events).includes(secret), false);
  assert.equal(JSON.stringify(calls).includes(secret), false);
  assert.deepEqual(toolContexts[0].ctx, { actorEmail: 'member@shiftcare.com', sessionId: session.id });
  const stored = await store.listChatMessages(session.id);
  assert.equal(JSON.stringify(stored).includes(secret), false);
  assert.equal(stored[0].content, 'please inspect [redacted]');
  assert.equal(stored.at(-1).content, 'checking [redacted]\n\nfinal safe answer');
  const usage = await quota.usage('member@shiftcare.com');
  assert.equal(usage.used, 16);
  assert.equal(events.at(-1).type, 'done');
});
test('tool summaries redact before truncation', () => {
  const secret = 'secret-at-the-summary-boundary-123456789';
  const redact = buildRedactor(buildScrubber([secret]));
  const summary = summarizeToolInput('x', { sql: 'x'.repeat(290) + secret }, redact);
  assert.equal(summary.includes(secret), false);
  assert.ok(summary.length <= 300);
});

test('history is newest-biased, bounded, and begins with a user message', () => {
  const rows = [{ role: 'assistant', content: 'orphan' }];
  for (let i = 0; i < 50; i++) rows.push({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` });
  const history = buildHistory(rows);
  assert.ok(history.length <= 40);
  assert.equal(history[0].role, 'user');
  assert.equal(history.at(-1).content, 'm49');
});
