'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStore } = require('../lib/store');
const { createQuota, utcDayStart, nextUtcMidnight, tokenCount } = require('../lib/quota');

test('UTC quota boundaries are exact', () => {
  const now = new Date('2026-07-15T23:59:59.900Z');
  assert.equal(utcDayStart(now).toISOString(), '2026-07-15T00:00:00.000Z');
  assert.equal(nextUtcMidnight(now).toISOString(), '2026-07-16T00:00:00.000Z');
});
test('quota counts ordinary and cache tokens per user for the current UTC day', async () => {
  const store = createMemoryStore();
  const quota = createQuota({ store, dailyTokenQuota: 100 });
  await quota.record({
    email: 'a@shiftcare.com', model: 'm', sessionId: null,
    usage: {
      input_tokens: 40, output_tokens: 20,
      cache_creation_input_tokens: 10, cache_read_input_tokens: 29,
    },
  });
  await quota.record({ email: 'b@shiftcare.com', model: 'm', sessionId: null, usage: { input_tokens: 1000 } });
  const usage = await quota.usage('a@shiftcare.com');
  assert.deepEqual(
    {
      used: usage.used, remaining: usage.remaining,
      input: usage.inputTokens, output: usage.outputTokens,
      create: usage.cacheCreationTokens, read: usage.cacheReadTokens,
    },
    { used: 99, remaining: 1, input: 40, output: 20, create: 10, read: 29 }
  );
  assert.equal((await quota.check('a@shiftcare.com')).allowed, true);
  await quota.record({ email: 'a@shiftcare.com', model: 'm', sessionId: null, usage: { output_tokens: 1 } });
  assert.equal((await quota.check('a@shiftcare.com')).allowed, false);
});

test('spend before UTC day start is excluded', async () => {
  const rows = [];
  const store = {
    async spendSince(email, since) {
      assert.equal(email, 'a@shiftcare.com');
      assert.equal(since.toISOString(), '2026-07-15T00:00:00.000Z');
      return { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 4 };
    },
    async addSpend(row) { rows.push(row); },
  };
  const quota = createQuota({ store, dailyTokenQuota: 50 });
  const usage = await quota.usage('a@shiftcare.com', new Date('2026-07-15T12:00:00Z'));
  assert.equal(usage.used, 10);
  assert.equal(usage.resetsAt, '2026-07-16T00:00:00.000Z');
});

test('invalid token counts fail safe to zero and large counts do not wrap negative', () => {
  assert.equal(tokenCount(-1), 0);
  assert.equal(tokenCount('nonsense'), 0);
  assert.equal(tokenCount(4.9), 4);
  assert.equal(tokenCount(9e20), 2_147_483_647);
});
