/**
 * createApp(deps) — the whole HTTP surface, dependency-injected so tests run
 * it with the memory store and a fake Anthropic client.
 *
 * Pages:  /  /app  /audit  /admin  /runbooks       (Google OAuth, httpOnly cookie)
 * API:    /api/*  — JSON, role-gated server-side on every request; every
 *         non-GET requires the X-Ops-CSRF header (browser forms can't forge it).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const passport = require('passport');

const authLib = require('./auth');
const { isRole } = require('./roles');
const { buildScrubberFromEnv } = require('./scrubber');
const { buildRedactor } = require('./redact');
const { createAuditLog } = require('./audit');
const { createConfirmations, withTypedConfirmation } = require('./confirmations');
const { createSealedStore } = require('./sealed-store');
const { createQuota } = require('./quota');
const { buildToolbelt } = require('./tools');
const { createEventHub } = require('./events');
const { createRateLimiter } = require('./ratelimit');
const { runChatTurn } = require('./chat');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SYSTEM_PROMPT_PATH = path.join(__dirname, '..', 'prompts', 'system.md');
const RUNBOOK_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function loadSystemPrompt() {
  // Read per turn so prompt edits take effect without a restart.
  try {
    return fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
  } catch (err) {
    console.error('[ops-console] failed to read prompts/system.md:', err.message);
    return 'You are the ShiftCare CS operations copilot. Use your read-only tools; never reveal secrets.';
  }
}

function redactTree(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(v => redactTree(v, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactTree(v, redact)]));
  }
  return value;
}

function createApp({ config, env, store, warehousePool = null, anthropic = null, fetchImpl } = {}) {
  const scrub = buildScrubberFromEnv(env || process.env);
  const redact = buildRedactor(scrub);
  const audit = createAuditLog({ store, redact });
  const confirmations = createConfirmations({ store, audit });
  const sealed = createSealedStore({ store, masterKey: config.credMasterKey });
  const quota = createQuota({ store, dailyTokenQuota: config.dailyTokenQuota });
  const toolbelt = buildToolbelt({ config, store, audit, redact, warehousePool, fetchImpl });
  const hub = createEventHub();
  const rateLimiter = createRateLimiter({ limit: config.rateLimitTurnsPerHour });
  const runningTurns = new Set();
  const runningUsers = new Set();

  const app = express();
  app.set('trust proxy', 1); // Railway terminates TLS in front of us
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; " +
      "script-src 'self'; style-src 'self'; img-src 'self' data: https://*.googleusercontent.com; " +
      "connect-src 'self'; form-action 'self'"
    );
    if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (req.path.startsWith('/api/') || ['/app', '/admin', '/audit', '/runbooks'].includes(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
  app.use(express.json({ limit: '512kb' }));

  app.use(cookieSession({
    name: 'oa_session',
    keys: [config.sessionSecret],
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  }));
  // passport 0.7 calls req.session.regenerate()/save(); cookie-session has
  // neither (stateless cookie). Shim as no-ops, same as the dashboard.
  app.use((req, res, next) => {
    if (req.session && typeof req.session.regenerate !== 'function') req.session.regenerate = (cb) => cb();
    if (req.session && typeof req.session.save !== 'function') req.session.save = (cb) => cb();
    next();
  });
  app.use(passport.initialize());
  app.use(passport.session());

  const hasOAuthConfig = !!(config.googleClientId && config.googleClientSecret && config.baseUrl);
  if (hasOAuthConfig) {
    authLib.configurePassport({ config, store, audit });
  } else {
    if (!config.isProd) console.warn('[ops-console] Google OAuth env vars missing — Google login disabled (dev mode)');
    authLib.registerSessionSerializers();
  }
  const { requireAuth, requireRole } = authLib.makeAuthMiddleware({ config, store });

  // Custom-header CSRF gate for every state-changing API call.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.headers['x-ops-csrf'] !== '1') {
      return res.status(403).json({ error: 'Missing X-Ops-CSRF header' });
    }
    next();
  });

  /** Async route wrapper: uncaught errors → redacted 500, never a hung request. */
  const wrap = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(err => {
      console.error('[ops-console] route error:', redact(err && err.stack ? err.stack : err && err.message ? err.message : String(err)));
      if (!res.headersSent) res.status(500).json({ error: redact(err.message || 'internal error') });
    });
  };

  /**
   * Ensure every mutating admin/runbook action has a durable intent row before
   * the mutation. A completion/error row follows. If the final audit write is
   * unavailable, the intent still makes the action attributable.
   */
  async function auditedMutation({ actorEmail, action, params, confirmationText, execute, describe }) {
    await audit.record({ actorEmail, action: `${action}.requested`, params, confirmationText });
    try {
      const value = await execute();
      await audit.record({
        actorEmail, action, params, confirmationText,
        result: typeof describe === 'function' ? describe(value) : describe,
      });
      return value;
    } catch (err) {
      try {
        await audit.record({ actorEmail, action, params, confirmationText, error: redact(err.message || String(err)) });
      } catch { /* the .requested row remains the durable attribution */ }
      throw err;
    }
  }

  // ----- health -----

  app.get('/healthz', wrap(async (req, res) => {
    let db = store.dbState();
    try { await store.ping(); } catch { db = 'down'; }
    res.json({ status: db === 'down' ? 'degraded' : 'ok', db, uptime: Math.round(process.uptime()) });
  }));

  // ----- auth -----

  app.get('/auth/google', (req, res, next) => {
    if (!hasOAuthConfig) return res.status(503).send('Google OAuth is not configured on this deployment.');
    passport.authenticate('google', {
      scope: ['profile', 'email'], prompt: 'select_account', hd: config.allowedDomain,
    })(req, res, next);
  });
  app.get('/auth/google/callback', (req, res, next) => {
    if (!hasOAuthConfig) return res.status(503).send('Google OAuth is not configured on this deployment.');
    passport.authenticate('google', { failureRedirect: '/auth/forbidden' })(req, res, () => {
      const dest = (req.session && req.session.returnTo) || '/app';
      if (req.session) delete req.session.returnTo;
      res.redirect(dest);
    });
  });
  app.get('/auth/logout', (req, res, next) => {
    req.logout(err => {
      if (err) return next(err);
      req.session = null;
      res.redirect('/');
    });
  });
  app.get('/auth/forbidden', (req, res) => {
    res.status(403).sendFile(path.join(PUBLIC_DIR, 'forbidden.html'));
  });

  // Dev-only login so the console can be exercised locally without Google
  // creds (real ones don't exist yet). Hard-disabled in production; the same
  // domain/admin-list allowance applies as for real Google sign-in.
  if (!config.isProd && config.devLogin) {
    console.warn('[ops-console] DEV_LOGIN=1 — /auth/dev grants a fake session (never set in production)');
    app.get('/auth/dev', wrap(async (req, res) => {
      const email = authLib.normalizeEmail(req.query.email || `dev@${config.allowedDomain}`);
      if (!authLib.emailAllowed(email, config)) {
        return res.status(403).json({ error: `Email not allowed (domain ${config.allowedDomain} or ADMIN_EMAILS only)` });
      }
      await store.upsertUser({
        email,
        name: email.split('@')[0],
        role: authLib.isEnvAdmin(email, config) ? 'admin' : undefined,
      });
      await audit.record({ actorEmail: email, action: 'auth.login', params: { method: 'dev' } });
      req.session.passport = { user: { email, name: email.split('@')[0], picture: null } };
      res.redirect('/app');
    }));
  }

  // ----- pages -----

  app.get('/', (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated()) {
      const email = authLib.normalizeEmail(req.user && req.user.email);
      if (authLib.emailAllowed(email, config)) return res.redirect('/app');
      req.session = null;
    }
    res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
  });
  app.get('/app', requireAuth, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'app.html')));
  app.get('/audit', requireAuth, requireRole('team_leader'), (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'audit.html')));
  app.get('/admin', requireAuth, requireRole('admin'), (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));
  app.get('/runbooks', requireAuth, (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'runbooks.html')));
  // Do not let express.static bypass the page gates via their physical names.
  app.get('/app.html', requireAuth, (req, res) => res.redirect('/app'));
  app.get('/audit.html', requireAuth, requireRole('team_leader'), (req, res) => res.redirect('/audit'));
  app.get('/admin.html', requireAuth, requireRole('admin'), (req, res) => res.redirect('/admin'));
  app.get('/runbooks.html', requireAuth, (req, res) => res.redirect('/runbooks'));

  // ----- me -----

  app.get('/api/me', requireAuth, wrap(async (req, res) => {
    res.json({
      email: req.user.email,
      name: req.user.name,
      role: req.user.role,
      quota: await quota.usage(req.user.email),
      config: {
        agentModel: config.agentModel,
        warehouseConfigured: toolbelt.configured.warehouse,
        railwayConfigured: toolbelt.configured.railway,
        credStoreEnabled: sealed.enabled,
      },
    });
  }));

  // ----- chat sessions (owner-scoped) -----

  async function ownedSession(req, res) {
    const id = String(req.params.id || req.query.sessionId || (req.body || {}).sessionId || '');
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: 'Session not found' });
      return null;
    }
    const session = await store.getChatSession(id);
    if (!session || session.owner_email !== req.user.email) {
      res.status(404).json({ error: 'Session not found' });
      return null;
    }
    return session;
  }

  app.get('/api/sessions', requireAuth, wrap(async (req, res) => {
    const sessions = await store.listChatSessions(req.user.email);
    res.json({ sessions: sessions.map(s => ({ ...s, title: redact(s.title) })) });
  }));

  app.post('/api/sessions', requireAuth, wrap(async (req, res) => {
    const title = (req.body && typeof req.body.title === 'string' && req.body.title.trim()) || 'New session';
    const session = await store.createChatSession({ ownerEmail: req.user.email, title: redact(title).slice(0, 200) });
    res.status(201).json({ session });
  }));

  app.get('/api/sessions/:id/messages', requireAuth, wrap(async (req, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    res.json({
      session,
      messages: (await store.listChatMessages(session.id)).map(m => ({ ...m, content: redact(m.content) })),
      turnRunning: runningTurns.has(session.id),
    });
  }));

  app.get('/api/chat/stream', requireAuth, wrap(async (req, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    hub.subscribe(session.id, res);
  }));

  app.post('/api/chat', requireAuth, wrap(async (req, res) => {
    const trimmed = typeof (req.body || {}).text === 'string' ? req.body.text.trim() : '';
    if (!trimmed) return res.status(400).json({ error: 'text is required' });
    const session = await ownedSession(req, res);
    if (!session) return;
    if (runningTurns.has(session.id)) {
      return res.status(409).json({ error: 'A turn is already running in this session' });
    }
    if (runningUsers.has(req.user.email)) {
      return res.status(409).json({ error: 'You already have a turn running in another session' });
    }
    // Reserve synchronously before the quota lookup so two concurrent
    // sessions for one user cannot both pass the daily limit.
    runningUsers.add(req.user.email);

    let q;
    try {
      q = await quota.check(req.user.email);
    } catch (err) {
      runningUsers.delete(req.user.email);
      throw err;
    }
    if (!q.allowed) {
      runningUsers.delete(req.user.email);
      return res.status(429).json({
        error: `Daily token quota reached (${q.used.toLocaleString()} / ${q.limit.toLocaleString()}). Resets at ${q.resetsAt}.`,
        quota: q,
      });
    }
    const verdict = rateLimiter.check(req.user.email);
    if (!verdict.allowed) {
      runningUsers.delete(req.user.email);
      return res.status(429).json({
        error: `Rate limit reached — try again in ~${Math.ceil(verdict.retryAfterSeconds / 60)} min`,
        retryAfterSeconds: verdict.retryAfterSeconds,
      });
    }

    runningTurns.add(session.id);
    res.status(202).json({ ok: true, streaming: true });

    runChatTurn({
      store, quota, hub, anthropic, toolbelt, config, redact,
      session, userEmail: req.user.email,
      text: trimmed.slice(0, 20_000),
      systemPrompt: loadSystemPrompt(),
    }).catch(err => {
      console.error('[ops-console] turn failed:', redact(err && err.stack ? err.stack : err.message || String(err)));
      hub.publish(session.id, { type: 'error', message: redact(err.message || 'agent turn failed') });
      hub.publish(session.id, { type: 'done' });
    }).finally(() => {
      runningTurns.delete(session.id);
      runningUsers.delete(req.user.email);
    });
  }));

  // ----- audit viewer (team_leader+) -----

  app.get('/api/audit', requireAuth, requireRole('team_leader'), wrap(async (req, res) => {
    const rows = await store.listAudit({
      actor: req.query.actor ? String(req.query.actor) : undefined,
      action: req.query.action ? String(req.query.action) : undefined,
      beforeId: req.query.beforeId ? Number(req.query.beforeId) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    });
    res.json({ audit: rows.map(row => redactTree(row, redact)) });
  }));

  // ----- users & roles (admin) -----

  app.get('/api/admin/users', requireAuth, requireRole('admin'), wrap(async (req, res) => {
    const users = await store.listUsers();
    res.json({
      users: users.map(u => ({ ...u, env_admin: authLib.isEnvAdmin(u.email, config) })),
      adminEmails: config.adminEmails,
    });
  }));

  app.put('/api/admin/users/:email/role', requireAuth, requireRole('admin'), wrap(async (req, res) => {
    const target = authLib.normalizeEmail(req.params.email);
    const role = String((req.body || {}).role || '');
    if (!isRole(role)) return res.status(400).json({ error: 'role must be member | team_leader | admin' });
    if (!authLib.emailAllowed(target, config)) {
      return res.status(400).json({ error: `Target must be a ${config.allowedDomain} account (or in ADMIN_EMAILS)` });
    }
    if (authLib.isEnvAdmin(target, config)) {
      return res.status(400).json({ error: 'That user is a fixed admin via ADMIN_EMAILS — change the env var instead' });
    }
    if (target === req.user.email) {
      return res.status(400).json({ error: 'You cannot change your own role' });
    }

    await withTypedConfirmation({
      confirmations, req, res,
      action: 'role.change',
      params: { target, role },
      onConfirmed: async (p) => {
        const existing = await store.getUser(p.target);
        const auditParams = { target: p.target, role: p.role, previous: existing ? existing.role : null };
        const row = await auditedMutation({
          actorEmail: req.user.email, action: 'admin.role_change', params: auditParams,
          confirmationText: (req.body || {}).confirmationText,
          execute: () => existing
            ? store.setUserRole(p.target, p.role)
            : store.upsertUser({ email: p.target, name: '', role: p.role }),
          describe: `role of ${p.target} set to ${p.role}`,
        });
        res.json({ user: row });
      },
    });
  }));

  // ----- sealed credentials (admin, write-only) -----

  app.get('/api/admin/credentials', requireAuth, requireRole('admin'), wrap(async (req, res) => {
    res.json({ enabled: sealed.enabled, credentials: sealed.enabled ? await sealed.list() : [] });
  }));

  app.put('/api/admin/credentials/:name', requireAuth, requireRole('admin'), wrap(async (req, res) => {
    if (!sealed.enabled) return res.status(503).json({ error: 'Credential store not configured (CRED_MASTER_KEY missing/invalid)' });
    const name = String(req.params.name || '');
    if (!sealed.validName(name)) return res.status(400).json({ error: 'Invalid credential name (a-z, 0-9, _ . -, max 64)' });
    const value = (req.body || {}).value;
    if (typeof value !== 'string' || value.length === 0) return res.status(400).json({ error: 'value is required' });
    if (value.length > 16_384) return res.status(400).json({ error: 'value too large (max 16KB)' });

    if (!(await sealed.exists(name))) {
      const auditParams = { name, overwrite: false };
      const meta = await auditedMutation({
        actorEmail: req.user.email, action: 'admin.credential_set', params: auditParams,
        execute: () => sealed.put(name, value, req.user.email),
        describe: m => `credential ${name} sealed (v${m.version})`,
      });
      return res.status(201).json({ credential: meta });
    }

    // Overwriting an existing secret is destructive → typed confirmation. Only
    // a short digest is snapshotted — the plaintext never touches the DB.
    const valueDigest = sha256hex(value);
    await withTypedConfirmation({
      confirmations, req, res,
      action: 'credential.overwrite',
      params: { name, valueDigest },
      onConfirmed: async (p) => {
        if (p.name !== name || sha256hex(value) !== p.valueDigest) {
          return res.status(400).json({ error: 'Value changed between challenge and confirmation — start over' });
        }
        const auditParams = { name, overwrite: true };
        const meta = await auditedMutation({
          actorEmail: req.user.email, action: 'admin.credential_set', params: auditParams,
          confirmationText: (req.body || {}).confirmationText,
          execute: () => sealed.put(name, value, req.user.email),
          describe: m => `credential ${name} resealed (v${m.version})`,
        });
        res.json({ credential: meta });
      },
    });
  }));

  app.delete('/api/admin/credentials/:name', requireAuth, requireRole('admin'), wrap(async (req, res) => {
    if (!sealed.enabled) return res.status(503).json({ error: 'Credential store not configured' });
    const name = String(req.params.name || '');
    if (!(await sealed.exists(name))) return res.status(404).json({ error: 'No such credential' });

    await withTypedConfirmation({
      confirmations, req, res,
      action: 'credential.delete',
      params: { name },
      onConfirmed: async (p) => {
        await auditedMutation({
          actorEmail: req.user.email, action: 'admin.credential_delete', params: { name: p.name },
          confirmationText: (req.body || {}).confirmationText,
          execute: () => sealed.remove(p.name),
          describe: `credential ${p.name} deleted`,
        });
        res.json({ deleted: p.name });
      },
    });
  }));

  // ----- runbooks (any authed user; audited) -----

  app.get('/api/runbooks', requireAuth, wrap(async (req, res) => {
    const rows = await store.listRunbooks();
    res.json({ runbooks: rows.map(r => ({ ...r, slug: redact(r.slug), title: redact(r.title), updated_by: redact(r.updated_by) })) });
  }));

  app.get('/api/runbooks/:slug', requireAuth, wrap(async (req, res) => {
    const row = await store.getRunbook(String(req.params.slug || ''));
    if (!row) return res.status(404).json({ error: 'No such runbook' });
    res.json({ runbook: { ...row, title: redact(row.title), content_md: redact(row.content_md), updated_by: redact(row.updated_by) } });
  }));

  app.put('/api/runbooks/:slug', requireAuth, wrap(async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase();
    if (!RUNBOOK_SLUG_RE.test(slug)) return res.status(400).json({ error: 'Invalid slug (kebab-case, max 64)' });
    const { title, content_md: contentMd } = req.body || {};
    if (typeof contentMd !== 'string') return res.status(400).json({ error: 'content_md is required' });
    if (Buffer.byteLength(contentMd, 'utf8') > 100_000) return res.status(400).json({ error: 'Runbook too large (max 100KB)' });
    const safeTitle = redact(String(title || slug)).slice(0, 200);
    const safeContent = redact(contentMd);
    const auditParams = { slug, bytes: Buffer.byteLength(safeContent, 'utf8') };
    const row = await auditedMutation({
      actorEmail: req.user.email, action: 'runbook.write', params: auditParams,
      execute: () => store.upsertRunbook({
        slug, title: safeTitle, contentMd: safeContent, actorEmail: req.user.email,
      }),
      describe: `runbook ${slug} saved`,
    });
    res.json({ runbook: row });
  }));

  // ----- static (after routes) -----

  app.use(express.static(PUBLIC_DIR));

  return {
    app,
    runningTurns,
    runningUsers,
    // exposed for tests and the boot script
    internals: { store, audit, confirmations, sealed, quota, toolbelt, hub, redact },
  };
}

module.exports = { createApp, loadSystemPrompt, redactTree };
