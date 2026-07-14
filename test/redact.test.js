'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildScrubber } = require('../lib/scrubber');
const { redactPatterns, buildRedactor, createStreamingRedactor, partialSecretLength } = require('../lib/redact');

function stream(redact, chunks) {
  const sr = createStreamingRedactor(redact);
  return chunks.map(c => sr.push(c)).join('') + sr.flush();
}

test('pattern redaction covers common keys, JWTs, and database passwords', () => {
  const input = [
    'sk-ant-abcdefgh12345678',
    'ghp_1234567890abcdefghijkl',
    'github_pat_1234567890_abcdefghijklmnop',
    'eyJabcdefghijk.abcdefghijkl.abcdefghijkl',
    'AKIA1234567890ABCDEF',
    'postgresql://reader:supers3cret@db.internal/warehouse',
  ].join(' ');
  const out = redactPatterns(input);
  for (const secret of input.split(' ')) assert.equal(out.includes(secret), false, secret);
  assert.match(out, /\[redacted:anthropic-key\]/);
  assert.match(out, /reader:\[redacted\]@db\.internal/);
});
test('streaming redaction holds pattern tokens split at every trigger boundary', () => {
  const secret = 'sk-ant-abcdefgh12345678';
  const redact = buildRedactor(buildScrubber([]));
  for (let i = 1; i < secret.length; i++) {
    const out = stream(redact, [`before ${secret.slice(0, i)}`, `${secret.slice(i)} after`]);
    assert.equal(out.includes(secret), false, `split ${i}`);
    assert.equal(out, 'before [redacted:anthropic-key] after');
  }
});

test('streaming redaction holds arbitrary configured env secrets at every boundary', () => {
  const secret = 'literal-company-key-with-no-recognisable-prefix';
  const redact = buildRedactor(buildScrubber([secret]));
  for (let i = 1; i < secret.length; i++) {
    const out = stream(redact, [`prefix ${secret.slice(0, i)}`, `${secret.slice(i)} suffix`]);
    assert.equal(out, 'prefix [redacted] suffix', `split ${i}`);
  }
});

test('streaming redaction handles split postgres URLs and drains harmless partial prefixes', () => {
  const redact = buildRedactor(buildScrubber([]));
  const url = 'postgres://reader:password123@db.example/warehouse';
  const out = stream(redact, ['url=postg', 'res://reader:pass', 'word123@db.example/warehouse', ' done']);
  assert.equal(out.includes('password123'), false);
  assert.equal(out, 'url=postgres://reader:[redacted]@db.example/warehouse done');
  assert.equal(stream(redact, ['ordinary sk-a']), 'ordinary sk-a');
});

test('partialSecretLength only holds strict secret prefixes', () => {
  assert.equal(partialSecretLength('hello company-sec', ['company-secret-value']), 11);
  assert.equal(partialSecretLength('company-secret-value', ['company-secret-value']), 0);
  assert.equal(partialSecretLength('unrelated', ['company-secret-value']), 0);
});
