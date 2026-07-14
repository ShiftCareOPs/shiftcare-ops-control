'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { loadConfig, validMasterKey, validDomain, collectProductionConfigIssues } = require('../lib/config');

function validEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    BASE_URL: 'https://ops.shiftcaretools.online',
    SESSION_SECRET: crypto.randomBytes(32).toString('base64'),
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    ALLOWED_GOOGLE_DOMAIN: 'shiftcare.com',
    ADMIN_EMAILS: 'paul@shiftcare.com,scott@shiftcare.com,chris@shiftcare.com',
    DATABASE_URL: 'postgres://ops:password@ops.internal/ops',
    DATABASE_RO_URL: 'postgres://reader:password@warehouse.internal/warehouse',
    ANTHROPIC_API_KEY: 'sk-ant-company-key-value',
    AGENT_THINKING: 'adaptive',
    ...overrides,
  };
}

test('valid production configuration has no safety issues', () => {
  assert.deepEqual(collectProductionConfigIssues(loadConfig(validEnv())), []);
});

test('production validation rejects OAuth, session, DB, dev-stub, and optional-pair mistakes', () => {
  const env = validEnv({
    BASE_URL: 'http://ops.shiftcaretools.online/path?x=1',
    SESSION_SECRET: 'weak',
    ADMIN_EMAILS: 'paul@outside.example',
    DATABASE_RO_URL: 'postgres://ops:password@ops.internal/ops',
    DEV_LOGIN: '1',
    AGENT_THINKING: 'surprise',
    RAILWAY_API_TOKEN: 'token-without-project',
    CRED_MASTER_KEY: 'invalid',
  });
  const issues = collectProductionConfigIssues(loadConfig(env));
  for (const expected of [
    'SESSION_SECRET', 'BASE_URL', 'ADMIN_EMAILS', 'DATABASE_RO_URL', 'DEV_LOGIN',
    'AGENT_THINKING', 'RAILWAY_API_TOKEN', 'CRED_MASTER_KEY',
  ]) assert.ok(issues.some(i => i.includes(expected)), `${expected}: ${issues.join(' | ')}`);
});

test('credential master-key validation accepts safe generated formats', () => {
  const key = crypto.randomBytes(32);
  assert.equal(validMasterKey(key.toString('base64')), true);
  assert.equal(validMasterKey(key.toString('hex')), true);
  assert.equal(validMasterKey('not-a-key'), false);
});

test('allowed Google domain validation rejects malformed hostnames', () => {
  assert.equal(validDomain('shiftcare.com'), true);
  assert.equal(validDomain('@shiftcare.com'), false);
  assert.equal(validDomain('shiftcare..com'), false);
  assert.equal(validDomain('-shiftcare.com'), false);
});

test('production is locked to the ShiftCare Google domain', () => {
  const cfg = loadConfig(validEnv({
    ALLOWED_GOOGLE_DOMAIN: 'example.com',
    ADMIN_EMAILS: 'paul@example.com,scott@example.com,chris@example.com',
  }));
  assert.ok(collectProductionConfigIssues(cfg).some(i => i.includes('must be shiftcare.com')));
});

test('dev defaults stay runnable without production credentials', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.isProd, false);
  assert.equal(cfg.devLogin, false);
  assert.equal(cfg.allowedDomain, 'shiftcare.com');
  assert.equal(cfg.port, 3200);
});

test('Railway cannot silently boot with development safety settings', () => {
  const cfg = loadConfig({ RAILWAY_ENVIRONMENT_ID: 'railway-env-id' });
  const issues = collectProductionConfigIssues(cfg);
  assert.ok(issues.some(i => i.includes('NODE_ENV')));
  assert.ok(issues.some(i => i.includes('SESSION_SECRET')));
});
