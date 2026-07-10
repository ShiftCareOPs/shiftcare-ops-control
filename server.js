/**
 * ShiftCare Ops Agent — web console for a Claude data-ops agent (Phase 1).
 *
 *   /                        → login page (Google OAuth, strict email allowlist)
 *   /auth/google[/callback]  → OAuth flow
 *   /app                     → chat console (authed)
 *   /api/sessions[...]       → session list / create / messages (authed)
 *   POST /api/chat           → run one agent turn (authed, rate-limited)
 *   GET  /api/chat/stream    → SSE event stream per session (authed)
 *   /healthz                 → liveness probe (no auth)
 *
 * Runs from env vars alone — see .env.example. Deploys as a second service
 * in the ultra-mega-dashboard Railway project.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieSession = require('cookie-session');
const passport = require('passport');

const auth = require('./lib/auth');
const { createPgStore, createMemoryStore } = require('./lib/store');
const { createResilientStore } = require('./lib/resilient-store');
const { createEventHub } = require('./lib/events');
const { createAgent } = require('./lib/agent');
const { runChatTurn } = require('./lib/chat');
const { buildScrubberFromEnv } = require('./lib/scrubber');
const { createRateLimiter, limitFromEnv } = require('./lib/ratelimit');
const { createApprovalManager, DEFAULT_TIMEOUT_MS } = require('./lib/approvals');

const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3100;
const SYSTEM_PROMPT_PATH = path.join(__dirname, 'runbooks', 'SYSTEM.md');

auth.checkProductionConfig();

// ----- wiring -----

let store;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  // Idle-client errors are emitted on the pool; unhandled they crash the
  // process. The resilient wrapper handles per-query failures — just log.
  pool.on('error', err => console.error('[ops-agent] pg pool error:', err.message));
  store = createResilientStore({
    pgStore: createPgStore(pool),
    retryIntervalMs: Number(process.env.DB_RETRY_INTERVAL_MS) || 30_000,
  });
} else {
  console.warn('[ops-agent] DATABASE_URL not set — using in-memory store (dev only, nothing persists)');
  store = createMemoryStore();
}

const hub = createEventHub();
const agent = createAgent(process.env);
const scrub = buildScrubberFromEnv(process.env);
const rateLimiter = createRateLimiter({ limit: limitFromEnv(process.env) });
const approvals = createApprovalManager({
  store,
  timeoutMs: Number(process.env.APPROVAL_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
});
const runningTurns = new Set(); // session ids with a turn in flight

function loadSystemPrompt() {
  // Read per turn so runbook edits take effect without a restart.
  try {
    return fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
  } catch (err) {
    console.error('[ops-agent] failed to read runbooks/SYSTEM.md:', err.message);
    return 'You are the ShiftCare CS data-ops agent. Read + diagnose only; never perform destructive or write actions.';
  }
}

// ----- app -----

const app = express();
app.set('trust proxy', 1); // Railway terminates TLS in front of us
app.use(express.json({ limit: '256kb' }));

app.use(cookieSession({
  name: 'oa_session',
  keys: [process.env.SESSION_SECRET || 'dev-secret-change-me'],
  httpOnly: true,
  sameSite: 'lax',
  secure: IS_PROD,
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

const hasOAuthConfig = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.BASE_URL);
if (hasOAuthConfig) {
  auth.configurePassport(process.env);
} else {
  console.warn('[ops-agent] Google OAuth env vars missing — login disabled (dev mode)');
  auth.registerSessionSerializers();
}
const requireAuth = auth.makeRequireAuth(process.env);

// ----- routes: health + auth -----

// Always 200: a down warehouse DB degrades the service (in-memory fallback),
// it does not take it down — Railway must not restart-loop on it.
app.get('/healthz', async (req, res) => {
  const uptime = Math.round(process.uptime());
  await store.ping(); // resilient/memory stores never throw here
  const db = store.dbState();
  res.json({ status: db === 'down' ? 'degraded' : 'ok', db, uptime });
});

app.get('/auth/google', (req, res, next) => {
  if (!hasOAuthConfig) return res.status(503).send('Google OAuth is not configured on this deployment.');
  passport.authenticate('google', { scope: ['profile', 'email'], prompt: 'select_account' })(req, res, next);
});
app.get('/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/auth/forbidden' }),
  (req, res) => {
    const dest = (req.session && req.session.returnTo) || '/app';
    if (req.session) delete req.session.returnTo;
    res.redirect(dest);
  }
);
app.get('/auth/logout', (req, res, next) => {
  req.logout(err => {
    if (err) return next(err);
    req.session = null;
    res.redirect('/');
  });
});
app.get('/auth/forbidden', (req, res) => {
  res.status(403).sendFile(path.join(__dirname, 'public', 'forbidden.html'));
});

// Dev-only login bypass so the console can be exercised locally (screenshots,
// manual poking) without Google creds. Hard-disabled in production.
if (!IS_PROD && process.env.DEV_LOGIN === '1') {
  console.warn('[ops-agent] DEV_LOGIN=1 — /auth/dev grants a fake session (never set in production)');
  app.get('/auth/dev', (req, res) => {
    req.session.passport = { user: { id: 'dev', email: 'dev@localhost', name: 'Dev User', picture: null } };
    res.redirect('/app');
  });
}

// ----- routes: pages -----

app.get('/', (req, res) => {
  if (req.isAuthenticated && req.isAuthenticated()) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/app', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

// ----- routes: API -----

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ email: req.user.email, name: req.user.name, picture: req.user.picture });
});

// Used by the UI to show the "DB unreachable" banner while degraded.
app.get('/api/status', requireAuth, async (req, res) => {
  await store.ping();
  res.json({ db: store.dbState() });
});

app.get('/api/sessions', requireAuth, async (req, res) => {
  res.json({ sessions: await store.listSessions() });
});

app.post('/api/sessions', requireAuth, async (req, res) => {
  const title = (req.body && typeof req.body.title === 'string' && req.body.title.trim()) || 'New session';
  const session = await store.createSession({ title: title.slice(0, 200), createdBy: req.user.email });
  res.status(201).json({ session });
});

app.get('/api/sessions/:id/messages', requireAuth, async (req, res) => {
  const session = await store.getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json({
    session,
    messages: await store.listMessages(session.id),
    approvals: await store.listApprovals(session.id),
    turnRunning: runningTurns.has(session.id),
  });
});

// ----- routes: approvals (Phase 2) -----

async function decideApprovalRoute(req, res, status) {
  const id = String(req.params.id || '');
  const row = await approvals.decide(id, status, req.user.email);
  if (!row) {
    // Not pending in THIS process: already decided, expired, or unknown.
    const existing = await store.getApproval(id);
    if (!existing) return res.status(404).json({ error: 'Approval not found' });
    return res.status(409).json({ error: `Approval is already ${existing.status}`, approval: existing });
  }
  // No SSE publish here: resolving the promise makes the in-turn permission
  // gate emit approval_decided to every subscriber.
  res.json({ approval: row });
}

app.post('/api/approvals/:id/approve', requireAuth, (req, res) => decideApprovalRoute(req, res, 'approved'));
app.post('/api/approvals/:id/deny', requireAuth, (req, res) => decideApprovalRoute(req, res, 'denied'));

app.get('/api/chat/stream', requireAuth, async (req, res) => {
  const session = await store.getSession(String(req.query.sessionId || ''));
  if (!session) return res.status(404).json({ error: 'Session not found' });
  hub.subscribe(session.id, res);
});

app.post('/api/chat', requireAuth, async (req, res) => {
  const { sessionId, text } = req.body || {};
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return res.status(400).json({ error: 'text is required' });

  const session = await store.getSession(String(sessionId || ''));
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (runningTurns.has(session.id)) {
    return res.status(409).json({ error: 'A turn is already running in this session' });
  }

  const verdict = rateLimiter.check(req.user.email);
  if (!verdict.allowed) {
    return res.status(429).json({
      error: `Rate limit reached — try again in ~${Math.ceil(verdict.retryAfterSeconds / 60)} min`,
      retryAfterSeconds: verdict.retryAfterSeconds,
    });
  }

  runningTurns.add(session.id);
  res.status(202).json({ ok: true, streaming: true });

  runChatTurn({
    store, agent, scrub, hub, session, approvals,
    userEmail: req.user.email,
    text: trimmed.slice(0, 20000),
    systemPrompt: loadSystemPrompt(),
  }).catch(err => {
    console.error('[ops-agent] turn failed:', err);
    hub.publish(session.id, { type: 'error', message: scrub(err.message || 'agent turn failed') });
    hub.publish(session.id, { type: 'done' });
  }).finally(() => {
    runningTurns.delete(session.id);
  });
});

// ----- boot -----

// The Railway CLI ships as an app dependency (npm -g installs don't survive
// into Railpack's runtime image), so node_modules/.bin must be on PATH for
// the agent's bash subprocesses to find `railway`.
process.env.PATH = `${path.join(__dirname, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH || ''}`;

// Provable toolbelt: the Phase-1 image silently lacked psql (Railway's
// default builder is Railpack now, which ignores nixpacks.toml). This log
// line makes every deploy show exactly which agent tools are on PATH.
function logToolAvailability() {
  const { execFileSync } = require('child_process');
  const report = ['psql', 'railway', 'git'].map(bin => {
    try {
      const out = execFileSync(bin, ['--version'], { timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().split('\n')[0].trim();
      return `${bin}=OK (${out})`;
    } catch {
      return `${bin}=MISSING`;
    }
  });
  console.log(`[ops-agent] toolbelt: ${report.join(' | ')}`);
}

async function main() {
  await store.init();
  logToolAvailability();
  app.listen(PORT, () => {
    console.log(`[ops-agent] listening on :${PORT} (store=${store.kind}, agent=${agent.kind})`);
  });
}

if (require.main === module) {
  main().catch(err => {
    console.error('[ops-agent] fatal on boot:', err);
    process.exit(1);
  });
}

module.exports = { app, runningTurns };
