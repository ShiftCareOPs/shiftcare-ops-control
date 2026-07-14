'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStore } = require('../lib/store');
const { createAuditLog } = require('../lib/audit');
const { createConfirmations } = require('../lib/confirmations');

function fixture(ttlMs = 60_000) {
  const store = createMemoryStore();
  const audit = createAuditLog({ store, redact: s => s });
  return { store, confirmations: createConfirmations({ store, audit, ttlMs }) };
}

test('confirmation binds actor, action, exact phrase, and an immutable params snapshot', async () => {
  const { store, confirmations } = fixture();
  const params = { target: 'user@shiftcare.com', nested: { role: 'team_leader' } };
  const row = await confirmations.challenge('paul@shiftcare.com', 'role.change', params);
  params.target = 'attacker@shiftcare.com';
  params.nested.role = 'admin';

  const wrongActor = await confirmations.verify({
    actorEmail: 'scott@shiftcare.com', action: 'role.change',
    confirmationId: row.id, confirmationText: row.phrase,
  });
  assert.equal(wrongActor.ok, false);
  const wrongText = await confirmations.verify({
    actorEmail: 'paul@shiftcare.com', action: 'role.change',
    confirmationId: row.id, confirmationText: row.phrase.toUpperCase(),
  });
  assert.equal(wrongText.ok, false);
  const ok = await confirmations.verify({
    actorEmail: 'paul@shiftcare.com', action: 'role.change',
    confirmationId: row.id, confirmationText: row.phrase,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.params, { target: 'user@shiftcare.com', nested: { role: 'team_leader' } });
  const audit = await store.listAudit({ limit: 20 });
  assert.ok(audit.some(r => r.action === 'confirm.challenged'));
  assert.ok(audit.some(r => r.action === 'confirm.rejected'));
  assert.ok(audit.some(r => r.action === 'confirm.accepted'));
});
test('a confirmation is consumable exactly once under a race', async () => {
  const { confirmations } = fixture();
  const row = await confirmations.challenge('paul@shiftcare.com', 'credential.delete', { name: 'x' });
  const args = {
    actorEmail: 'paul@shiftcare.com', action: 'credential.delete',
    confirmationId: row.id, confirmationText: row.phrase,
  };
  const results = await Promise.all([confirmations.verify(args), confirmations.verify(args)]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => !r.ok).length, 1);
});

test('expired challenges are marked expired and rejected', async () => {
  const { store, confirmations } = fixture(1);
  const row = await confirmations.challenge('paul@shiftcare.com', 'credential.delete', { name: 'x' });
  await new Promise(resolve => setTimeout(resolve, 5));
  const result = await confirmations.verify({
    actorEmail: 'paul@shiftcare.com', action: 'credential.delete',
    confirmationId: row.id, confirmationText: row.phrase,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /expired/);
  assert.equal((await store.getConfirmation(row.id)).status, 'expired');
});

test('malformed confirmation IDs fail cleanly without reaching a UUID query', async () => {
  const { confirmations } = fixture();
  const result = await confirmations.verify({
    actorEmail: 'paul@shiftcare.com', action: 'x',
    confirmationId: 'not-a-uuid', confirmationText: 'anything',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'confirmation not found');
});
