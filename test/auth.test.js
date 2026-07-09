'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseAllowedEmails, emailAllowed, collectProductionConfigIssues } = require('../lib/auth');

test('parseAllowedEmails: splits, trims, lowercases', () => {
  assert.deepEqual(
    parseAllowedEmails(' Paul@ShiftCare.com , jane@shiftcare.com,  ops@example.org '),
    ['paul@shiftcare.com', 'jane@shiftcare.com', 'ops@example.org']
  );
});

test('parseAllowedEmails: drops empties and non-email junk', () => {
  assert.deepEqual(parseAllowedEmails('paul@shiftcare.com,,shiftcare.com, ,'), ['paul@shiftcare.com']);
  assert.deepEqual(parseAllowedEmails(''), []);
  assert.deepEqual(parseAllowedEmails(undefined), []);
});

test('emailAllowed: exact match, case-insensitive', () => {
  const list = parseAllowedEmails('paul@shiftcare.com');
  assert.equal(emailAllowed('paul@shiftcare.com', list), true);
  assert.equal(emailAllowed('PAUL@SHIFTCARE.COM', list), true);
  assert.equal(emailAllowed('  paul@shiftcare.com ', list), true);
});

test('emailAllowed: NO domain-wide access — other same-domain emails rejected', () => {
  const list = parseAllowedEmails('paul@shiftcare.com');
  assert.equal(emailAllowed('someoneelse@shiftcare.com', list), false);
  assert.equal(emailAllowed('paul@shiftcare.com.evil.com', list), false);
  assert.equal(emailAllowed('xpaul@shiftcare.com', list), false);
});

test('emailAllowed: empty/missing input rejected', () => {
  const list = parseAllowedEmails('paul@shiftcare.com');
  assert.equal(emailAllowed('', list), false);
  assert.equal(emailAllowed(null, list), false);
  assert.equal(emailAllowed(undefined, list), false);
  assert.equal(emailAllowed('paul@shiftcare.com', undefined), false);
});

test('collectProductionConfigIssues: flags every missing critical var', () => {
  const issues = collectProductionConfigIssues({});
  const text = issues.join('\n');
  for (const name of ['SESSION_SECRET', 'ALLOWED_EMAILS', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'BASE_URL', 'DATABASE_URL', 'ANTHROPIC_API_KEY']) {
    assert.match(text, new RegExp(name), `expected an issue mentioning ${name}`);
  }
});

test('collectProductionConfigIssues: clean config yields no issues', () => {
  const issues = collectProductionConfigIssues({
    SESSION_SECRET: 'x'.repeat(64),
    ALLOWED_EMAILS: 'paul@shiftcare.com',
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    BASE_URL: 'https://ops.example.com',
    DATABASE_URL: 'postgres://u:p@h:5432/db',
    ANTHROPIC_API_KEY: 'sk-ant-xxx',
  });
  assert.deepEqual(issues, []);
});
