'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { summarizeToolInput, MAX_SUMMARY_LENGTH } = require('../lib/audit');
const { createMemoryStore } = require('../lib/store');

test('summarizeToolInput: bash commands surface as the command itself', () => {
  assert.equal(
    summarizeToolInput('Bash', { command: 'psql -c "SELECT 1"' }),
    'psql -c "SELECT 1"'
  );
});

test('summarizeToolInput: file writes show path + size, not content', () => {
  const s = summarizeToolInput('Write', { file_path: '/tmp/agent-work/q.sql', content: 'SELECT * FROM x' });
  assert.equal(s, '/tmp/agent-work/q.sql (15 chars)');
  assert.ok(!s.includes('SELECT'), 'content must not leak into the summary');
});

test('summarizeToolInput: grep-style input shows pattern and path', () => {
  assert.equal(summarizeToolInput('Grep', { pattern: 'churn', path: '/tmp/agent-work' }), 'churn in /tmp/agent-work');
});

test('summarizeToolInput: url input shows the url', () => {
  assert.equal(summarizeToolInput('WebFetch', { url: 'https://api.chartmogul.com/v1/ping' }), 'https://api.chartmogul.com/v1/ping');
});

test('summarizeToolInput: unknown objects fall back to JSON', () => {
  assert.equal(summarizeToolInput('Mystery', { a: 1 }), '{"a":1}');
});

test('summarizeToolInput: whitespace collapsed, long input truncated', () => {
  const s = summarizeToolInput('Bash', { command: 'echo   ' + 'x'.repeat(2000) });
  assert.ok(s.length <= MAX_SUMMARY_LENGTH);
  assert.ok(s.endsWith('...'));
  assert.ok(!/\n/.test(s));
});

test('summarizeToolInput: null/undefined input yields empty string', () => {
  assert.equal(summarizeToolInput('Bash', null), '');
  assert.equal(summarizeToolInput('Bash', undefined), '');
});

test('memory store: every addAudit call lands as a row, in order', async () => {
  const store = createMemoryStore();
  const session = await store.createSession({ title: 't', createdBy: 'paul@shiftcare.com' });
  await store.addAudit({ sessionId: session.id, tool: 'Bash', inputSummary: 'psql -c "SELECT 1"' });
  await store.addAudit({ sessionId: session.id, tool: 'WebFetch', inputSummary: 'https://x.test' });
  const rows = await store.listAudit(session.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tool, 'Bash');
  assert.equal(rows[0].input_summary, 'psql -c "SELECT 1"');
  assert.equal(rows[1].tool, 'WebFetch');
});

test('store exposes no update/delete for audit rows (append-only surface)', () => {
  const store = createMemoryStore();
  const auditMethods = Object.keys(store).filter(k => /audit/i.test(k));
  assert.deepEqual(auditMethods.sort(), ['addAudit', 'listAudit']);
});
