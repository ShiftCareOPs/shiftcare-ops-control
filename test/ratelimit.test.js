'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRateLimiter, limitFromEnv } = require('../lib/ratelimit');

function makeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('allows up to the limit, then blocks', () => {
  const clock = makeClock();
  const rl = createRateLimiter({ limit: 3, windowMs: 60_000, now: clock.now });
  assert.equal(rl.check('paul@shiftcare.com').allowed, true);
  assert.equal(rl.check('paul@shiftcare.com').allowed, true);
  assert.equal(rl.check('paul@shiftcare.com').allowed, true);
  const blocked = rl.check('paul@shiftcare.com');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0 && blocked.retryAfterSeconds <= 60);
});

test('window slides: old hits expire and the user can go again', () => {
  const clock = makeClock();
  const rl = createRateLimiter({ limit: 2, windowMs: 60_000, now: clock.now });
  rl.check('u');
  clock.advance(30_000);
  rl.check('u');
  assert.equal(rl.check('u').allowed, false);
  clock.advance(31_000); // first hit now outside the window
  assert.equal(rl.check('u').allowed, true);
});

test('blocked attempts are not counted against the user', () => {
  const clock = makeClock();
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, now: clock.now });
  rl.check('u');
  for (let i = 0; i < 10; i++) rl.check('u'); // hammering while blocked
  clock.advance(60_001);
  assert.equal(rl.check('u').allowed, true, 'window expiry still frees the user');
});

test('per-user isolation', () => {
  const clock = makeClock();
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, now: clock.now });
  assert.equal(rl.check('a@x.com').allowed, true);
  assert.equal(rl.check('a@x.com').allowed, false);
  assert.equal(rl.check('b@x.com').allowed, true);
});

test('remaining counts down', () => {
  const clock = makeClock();
  const rl = createRateLimiter({ limit: 3, windowMs: 60_000, now: clock.now });
  assert.equal(rl.check('u').remaining, 2);
  assert.equal(rl.check('u').remaining, 1);
  assert.equal(rl.check('u').remaining, 0);
});

test('limitFromEnv: env-tunable with a sane default', () => {
  assert.equal(limitFromEnv({}), 30);
  assert.equal(limitFromEnv({ RATE_LIMIT_TURNS_PER_HOUR: '10' }), 10);
  assert.equal(limitFromEnv({ RATE_LIMIT_TURNS_PER_HOUR: 'nonsense' }), 30);
  assert.equal(limitFromEnv({ RATE_LIMIT_TURNS_PER_HOUR: '-5' }), 30);
});
