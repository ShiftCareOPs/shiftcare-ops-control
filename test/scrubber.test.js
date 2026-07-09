'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { collectSecretValues, buildScrubber, buildScrubberFromEnv } = require('../lib/scrubber');

test('collectSecretValues: picks values of secret-named vars only', () => {
  const values = collectSecretValues({
    HUBSPOT_TOKEN: 'pat-na1-abcdef123456',
    CHARTMOGUL_API_KEY: 'cm_key_9876543210',
    SESSION_SECRET: 'super-long-session-secret-value',
    PORT: '3100',
    BASE_URL: 'https://ops.example.com',
    AGENT_MODEL: 'claude-sonnet-4-6',
  });
  assert.ok(values.includes('pat-na1-abcdef123456'));
  assert.ok(values.includes('cm_key_9876543210'));
  assert.ok(values.includes('super-long-session-secret-value'));
  assert.ok(!values.includes('3100'));
  assert.ok(!values.includes('https://ops.example.com'));
  assert.ok(!values.includes('claude-sonnet-4-6'));
});

test('collectSecretValues: ignores short values (would mangle prose)', () => {
  const values = collectSecretValues({ SOME_TOKEN: 'test' });
  assert.deepEqual(values, []);
});

test('collectSecretValues: extracts embedded DB password from DATABASE_URL', () => {
  const values = collectSecretValues({
    DATABASE_URL: 'postgres://warehouse:sup3rSecretPw@pg.internal:5432/railway',
  });
  assert.ok(values.includes('postgres://warehouse:sup3rSecretPw@pg.internal:5432/railway'));
  assert.ok(values.includes('sup3rSecretPw'));
});

test('scrub: replaces every occurrence of every secret with [redacted]', () => {
  const scrub = buildScrubber(['pat-na1-abcdef123456', 'cm_key_9876543210']);
  const out = scrub('token=pat-na1-abcdef123456 again pat-na1-abcdef123456 and cm_key_9876543210');
  assert.equal(out, 'token=[redacted] again [redacted] and [redacted]');
});

test('scrub: literal matching — regex metacharacters in secrets are safe', () => {
  const scrub = buildScrubber(['p@$$w(rd).*+?[]{}|^']);
  assert.equal(scrub('the secret is p@$$w(rd).*+?[]{}|^ ok'), 'the secret is [redacted] ok');
  assert.equal(scrub('unrelated text stays intact'), 'unrelated text stays intact');
});

test('scrub: longer secrets scrubbed before their substrings (no fragments)', () => {
  const scrub = buildScrubberFromEnv({
    A_TOKEN: 'secretvalue',
    B_TOKEN: 'secretvalue-extended-form',
  });
  assert.equal(scrub('x secretvalue-extended-form y'), 'x [redacted] y');
});

test('scrub: non-string and empty inputs pass through', () => {
  const scrub = buildScrubber(['longsecretvalue']);
  assert.equal(scrub(''), '');
  assert.equal(scrub(null), null);
  assert.equal(scrub(undefined), undefined);
});
