'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const passport = require('passport');

const { emailAllowed, isEnvAdmin, normalizeEmail, configurePassport, makeAuthMiddleware } = require('../lib/auth');

const config = {
  allowedDomain: 'shiftcare.com',
  adminEmails: ['paul@shiftcare.com', 'scott@shiftcare.com', 'chris@shiftcare.com'],
  googleClientId: 'client-id',
  googleClientSecret: 'client-secret',
  baseUrl: 'https://ops.shiftcaretools.online',
};

test('email allowance is an exact, case-insensitive domain boundary', () => {
  assert.equal(emailAllowed(' Person@ShiftCare.com ', config), true);
  assert.equal(emailAllowed('person@sub.shiftcare.com', config), false);
  assert.equal(emailAllowed('person@evilshiftcare.com', config), false);
  assert.equal(emailAllowed('person@@shiftcare.com', config), false);
  assert.equal(emailAllowed('@shiftcare.com', config), false);
  assert.equal(emailAllowed('paul@outside.example', { ...config, adminEmails: ['paul@outside.example'] }), false);
  assert.equal(normalizeEmail(' A@B.COM '), 'a@b.com');
  assert.equal(isEnvAdmin('PAUL@SHIFTCARE.COM', config), true);
});

test('Google OAuth strategy uses exact callback, state, and PKCE', () => {
  configurePassport({
    config,
    store: { upsertUser: async () => ({}) },
    audit: { record: async () => ({}) },
  });
  const strategy = passport._strategy('google');
  assert.equal(strategy._callbackURL, 'https://ops.shiftcaretools.online/auth/google/callback');
  assert.equal(strategy._pkceMethod, 'S256');
  assert.equal(strategy._stateStore.constructor.name, 'PKCESessionStore');
});

test('missing user rows revoke a non-env-admin signed session', async () => {
  const { requireAuth } = makeAuthMiddleware({ config, store: { getUser: async () => null } });
  const req = {
    path: '/api/me', originalUrl: '/api/me', session: { passport: {} },
    user: { email: 'former@shiftcare.com' }, isAuthenticated: () => true,
  };
  let status;
  let body;
  const res = { status(n) { status = n; return this; }, json(v) { body = v; return this; }, redirect() { throw new Error('unexpected redirect'); } };
  await requireAuth(req, res, () => { throw new Error('unexpected next'); });
  assert.equal(status, 401);
  assert.match(body.error, /no longer provisioned/);
  assert.equal(req.session, null);
});
