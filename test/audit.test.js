'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStore } = require('../lib/store');
const { buildScrubber } = require('../lib/scrubber');
const { buildRedactor } = require('../lib/redact');
const { createAuditLog, MAX_PARAMS, MAX_TEXT } = require('../lib/audit');

test('audit writes attributable append-only rows with nested redaction', async () => {
  const secret = 'literal-secret-value-123456';
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: buildRedactor(buildScrubber([secret])) });
  await audit.record({
    actorEmail: 'PAUL@SHIFTCARE.COM', action: 'admin.test',
    params: { nested: { token: secret }, sql: 'SELECT 1' },
    confirmationText: `confirm ${secret}`,
    result: `ok ${secret}`,
  });
  const rows = await store.listAudit({ limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_email, 'paul@shiftcare.com');
  assert.equal(rows[0].action, 'admin.test');
  assert.equal(JSON.stringify(rows[0]).includes(secret), false);
  assert.equal(rows[0].params.nested.token, '[redacted]');
  assert.equal(typeof store.updateAudit, 'undefined');
  assert.equal(typeof store.deleteAudit, 'undefined');
});
test('audit redacts before clipping so boundary fragments cannot leak', async () => {
  const secret = 'boundary-secret-value-abcdef';
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: buildRedactor(buildScrubber([secret])) });
  await audit.record({
    actorEmail: 'a@shiftcare.com', action: 'tool.test',
    params: { padding: 'x'.repeat(MAX_PARAMS - 20), secret },
    result: 'y'.repeat(MAX_TEXT - 4) + secret,
  });
  const [row] = await store.listAudit({ limit: 1 });
  assert.equal(JSON.stringify(row).includes(secret), false);
  assert.ok(JSON.stringify(row.params).length <= MAX_PARAMS + 100);
  assert.ok(row.result.length <= MAX_TEXT + 30);
});

test('audit list filtering and pagination are bounded', async () => {
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: s => s });
  await audit.record({ actorEmail: 'a@shiftcare.com', action: 'tool.one' });
  await audit.record({ actorEmail: 'b@shiftcare.com', action: 'admin.two' });
  await audit.record({ actorEmail: 'a@shiftcare.com', action: 'tool.three' });
  const rows = await store.listAudit({ actor: 'a@shiftcare.com', action: 'tool.', limit: 1 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'tool.three');
  const older = await store.listAudit({ beforeId: rows[0].id, limit: 10 });
  assert.ok(older.every(r => r.id < rows[0].id));
});
