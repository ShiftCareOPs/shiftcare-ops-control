'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createMemoryDeployLock,
  confirmationPhrase,
} = require('../lib/phase-b');

test('deterministic confirmation challenge is stable across object key ordering', () => {
  const first = confirmationPhrase('config.update', { value: 2, name: 'limit' });
  const second = confirmationPhrase('config.update', { name: 'limit', value: 2 });
  const changed = confirmationPhrase('config.update', { name: 'limit', value: 3 });

  assert.equal(first, second);
  assert.notEqual(first, changed);
  assert.match(first, /^CONFIRM CONFIG\.UPDATE [0-9A-F]{12}$/);
});

test('deploy lock contends, renews, releases by token, and permits stale takeover', async () => {
  let clock = 1_000;
  let token = 0;
  const lock = createMemoryDeployLock({
    now: () => clock,
    tokenFactory: () => `token-${++token}`,
  });

  const first = await lock.acquire({ resource: 'deploy:api', owner: 'first', leaseMs: 100 });
  assert.equal(first.acquired, true);

  const contended = await lock.acquire({ resource: 'deploy:api', owner: 'second', leaseMs: 100 });
  assert.equal(contended.acquired, false);
  assert.equal(contended.holder.owner, 'first');
  assert.equal(await lock.release({ resource: 'deploy:api', token: 'wrong' }), false);

  clock = 1_050;
  assert.equal(await first.renew(), true);
  clock = 1_120;
  const stillHeld = await lock.acquire({ resource: 'deploy:api', owner: 'second', leaseMs: 100 });
  assert.equal(stillHeld.acquired, false);

  clock = 1_151;
  const takeover = await lock.acquire({ resource: 'deploy:api', owner: 'second', leaseMs: 100 });
  assert.equal(takeover.acquired, true);
  assert.equal(await first.release(), false, 'stale owner cannot release the replacement lease');
  assert.equal(await takeover.release(), true);

  const afterRelease = await lock.acquire({ resource: 'deploy:api', owner: 'third', leaseMs: 100 });
  assert.equal(afterRelease.acquired, true);
});
