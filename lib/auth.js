/**
 * Google OAuth (passport-google-oauth20), domain-restricted to shiftcare.com
 * (ALLOWED_GOOGLE_DOMAIN), mirroring the ultra-mega-dashboard pattern.
 *
 * ADMIN_EMAILS are forced to the admin role at every login and request, but
 * they must still use an account in ALLOWED_GOOGLE_DOMAIN. The env controls
 * authorization level; it is not a bypass around the Google-domain boundary.
 *
 * Roles come from the ops DB per request (cookie contents never grant a role);
 * removing a user's row or demoting them takes effect on their next request.
 */

'use strict';

const passport = require('passport');
const { Strategy: GoogleStrategy } = require('passport-google-oauth20');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function emailAllowed(email, config) {
  const e = normalizeEmail(email);
  const at = e.indexOf('@');
  if (at <= 0 || at !== e.lastIndexOf('@') || /\s/.test(e)) return false;
  return e.slice(at + 1) === config.allowedDomain;
}

function isEnvAdmin(email, config) {
  return config.adminEmails.includes(normalizeEmail(email));
}

// Whole-user-in-cookie serialization (cookie-session is stateless). The cookie
// only carries identity — the role is recalculated server-side per request.
function registerSessionSerializers() {
  passport.serializeUser((user, done) => done(null, user));
  passport.deserializeUser((user, done) => done(null, user));
}

function configurePassport({ config, store, audit }) {
  const callbackURL = `${config.baseUrl}/auth/google/callback`;

  passport.use(new GoogleStrategy({
    clientID: config.googleClientId,
    clientSecret: config.googleClientSecret,
    callbackURL,
    state: true,
    pkce: true,
  }, (accessToken, refreshToken, profile, done) => {
    const email = normalizeEmail(profile.emails && profile.emails[0] && profile.emails[0].value);
    const verified = !!(profile.emails && profile.emails[0] && profile.emails[0].verified);
    if (!verified) return done(null, false, { message: 'Email not verified by Google' });
    if (!emailAllowed(email, config)) {
      return done(null, false, { message: `Only ${config.allowedDomain} accounts may sign in` });
    }
    const name = profile.displayName || email;
    // Provision/refresh the user row; env admins are re-stamped admin here.
    store.upsertUser({ email, name, role: isEnvAdmin(email, config) ? 'admin' : undefined })
      .then(() => audit.record({ actorEmail: email, action: 'auth.login', params: { method: 'google' } }))
      .then(() => done(null, {
        email, name,
        picture: (profile.photos && profile.photos[0] && profile.photos[0].value) || null,
      }))
      .catch(err => done(err));
  }));

  registerSessionSerializers();
}

function makeAuthMiddleware({ config, store }) {
  const { atLeast } = require('./roles');

  async function resolveRole(email) {
    if (isEnvAdmin(email, config)) return 'admin';
    const row = await store.getUser(email);
    return row && row.role;
  }

  async function requireAuth(req, res, next) {
    const authed = req.isAuthenticated && req.isAuthenticated();
    const email = authed ? normalizeEmail(req.user && req.user.email) : '';
    // Re-check allowance on every request: domain/admin-list changes lock a
    // user out on their next request even with a valid signed cookie.
    if (!authed || !emailAllowed(email, config)) {
      if (authed) req.session = null;
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ error: 'Not authenticated', loginUrl: '/auth/google' });
      }
      if (req.session) req.session.returnTo = req.originalUrl;
      return res.redirect('/');
    }
    try {
      const role = await resolveRole(email);
      if (!role) {
        req.session = null;
        if (req.path.startsWith('/api/')) {
          return res.status(401).json({ error: 'Account is no longer provisioned', loginUrl: '/auth/google' });
        }
        return res.redirect('/');
      }
      req.user.email = email;
      req.user.role = role;
      return next();
    } catch (err) {
      console.error('[ops-console] role lookup failed:', err.message);
      return res.status(503).json({ error: 'Role lookup unavailable — try again shortly' });
    }
  }

  function requireRole(minRole) {
    return function roleGate(req, res, next) {
      if (req.user && atLeast(req.user.role, minRole)) return next();
      return res.status(403).json({ error: `Requires ${minRole} role` });
    };
  }

  return { requireAuth, requireRole, resolveRole };
}

module.exports = {
  emailAllowed,
  isEnvAdmin,
  normalizeEmail,
  configurePassport,
  registerSessionSerializers,
  makeAuthMiddleware,
};
