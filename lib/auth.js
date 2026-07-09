/**
 * Google OAuth (passport-google-oauth20) with a STRICT email allowlist.
 *
 * Unlike the dashboard (domain-locked), this service holds live data-source
 * keys, so access is exact-match per email via ALLOWED_EMAILS. No domain-wide
 * access, ever.
 */

'use strict';

const passport = require('passport');
const { Strategy: GoogleStrategy } = require('passport-google-oauth20');

function parseAllowedEmails(raw) {
  return String(raw || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => e.includes('@'));
}

function emailAllowed(email, allowlist) {
  if (!email || !Array.isArray(allowlist)) return false;
  return allowlist.includes(String(email).trim().toLowerCase());
}

/**
 * Validate critical config before the server goes live in production.
 * Returns an array of human-readable problem strings (empty = all good).
 */
function collectProductionConfigIssues(env) {
  const e = env || process.env;
  const issues = [];

  const secret = e.SESSION_SECRET || '';
  if (!secret || secret === 'dev-secret-change-me' || secret.length < 32) {
    issues.push('SESSION_SECRET missing/weak (need >= 32 chars, not the dev default).');
  }
  if (parseAllowedEmails(e.ALLOWED_EMAILS).length === 0) {
    issues.push('ALLOWED_EMAILS is empty — no one can log in. Set comma-separated exact emails.');
  }
  if (!e.GOOGLE_CLIENT_ID) issues.push('GOOGLE_CLIENT_ID is not set.');
  if (!e.GOOGLE_CLIENT_SECRET) issues.push('GOOGLE_CLIENT_SECRET is not set.');
  if (!e.BASE_URL) issues.push('BASE_URL is not set — OAuth redirect will be wrong.');
  if (!e.DATABASE_URL) issues.push('DATABASE_URL is not set — sessions/audit cannot persist.');
  if (!e.ANTHROPIC_API_KEY) issues.push('ANTHROPIC_API_KEY is not set — the agent cannot run.');

  return issues;
}

function checkProductionConfig() {
  if (process.env.NODE_ENV !== 'production') return;
  const issues = collectProductionConfigIssues();
  if (issues.length === 0) return;
  console.error('[ops-agent] FATAL: production config is unsafe — refusing to start.');
  issues.forEach((msg, i) => console.error(`  ${i + 1}. ${msg}`));
  process.exit(1);
}

function configurePassport(env) {
  const e = env || process.env;
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, BASE_URL } = e;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !BASE_URL) {
    throw new Error('Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / BASE_URL env vars');
  }
  const allowlist = parseAllowedEmails(e.ALLOWED_EMAILS);
  const callbackURL = `${BASE_URL.replace(/\/$/, '')}/auth/google/callback`;

  passport.use(new GoogleStrategy({
    clientID: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callbackURL,
  }, (accessToken, refreshToken, profile, done) => {
    const email = (profile.emails && profile.emails[0] && profile.emails[0].value) || '';
    const verified = !!(profile.emails && profile.emails[0] && profile.emails[0].verified);
    if (!verified) return done(null, false, { message: 'Email not verified by Google' });
    if (!emailAllowed(email, allowlist)) {
      return done(null, false, { message: 'Email not on the allowlist' });
    }
    return done(null, {
      id: profile.id,
      email: email.toLowerCase(),
      name: profile.displayName || email,
      picture: (profile.photos && profile.photos[0] && profile.photos[0].value) || null,
    });
  }));

  registerSessionSerializers();
}

// Whole-user-in-cookie serialization. Needed even without OAuth configured
// (dev login), so it is registered separately from the Google strategy.
function registerSessionSerializers() {
  passport.serializeUser((user, done) => done(null, user));
  passport.deserializeUser((user, done) => done(null, user));
}

/**
 * requireAuth re-checks the allowlist on every request (not just at login),
 * so removing an email from ALLOWED_EMAILS locks that user out on the next
 * deploy even if their signed cookie is still valid.
 */
function makeRequireAuth(env) {
  const e = env || process.env;
  return function requireAuth(req, res, next) {
    const allowlist = parseAllowedEmails(e.ALLOWED_EMAILS);
    if (req.isAuthenticated && req.isAuthenticated() && emailAllowed(req.user && req.user.email, allowlist)) {
      return next();
    }
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Not authenticated', loginUrl: '/auth/google' });
    }
    if (req.session) req.session.returnTo = req.originalUrl;
    return res.redirect('/auth/google');
  };
}

module.exports = {
  parseAllowedEmails,
  emailAllowed,
  configurePassport,
  registerSessionSerializers,
  makeRequireAuth,
  checkProductionConfig,
  collectProductionConfigIssues,
};
