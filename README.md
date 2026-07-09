# ShiftCare Ops Agent

Web console for a Claude data-ops agent. The CS team logs in with Google
(strict email allowlist) and chats with an agent that has shell + web access
inside its container, with the team's data-source credentials in the
environment — warehouse Postgres, HubSpot, ChartMogul, Mixpanel, Intercom,
Recurly. **Phase 1 is read + diagnose only** — the system prompt forbids
deploys, warehouse writes, source-API writes, and spending money.

## How it works

- **Server** — Node 20 + Express, no build step. UI is plain HTML/JS/CSS in
  `public/`.
- **Auth** — Google OAuth (passport-google-oauth20) with an exact-match,
  case-insensitive email allowlist (`ALLOWED_EMAILS`). No domain-wide access.
  Stateless signed-cookie sessions (cookie-session + `SESSION_SECRET`).
  The allowlist is re-checked on every request, so removing an email revokes
  access immediately on the next deploy.
- **Agent loop** — `@anthropic-ai/claude-agent-sdk` (`query()` with
  `includePartialMessages` for live streaming). Built-in tools only (Bash,
  Read, Write, Glob, Grep, WebFetch), working directory locked to
  `AGENT_WORKDIR` (default `/tmp/agent-work`). System prompt is read from
  `runbooks/SYSTEM.md` on every turn, so runbook edits apply without a
  restart.
- **Persistence** — sessions/messages/audit in Postgres (`oa_sessions`,
  `oa_messages`, `oa_audit`), created idempotently from `db/init.sql` at
  boot. Every tool call the agent makes writes an `oa_audit` row (append-only
  from the app's perspective). Without `DATABASE_URL` the server falls back
  to an in-memory store — dev only; production refuses to start without a DB.
- **DB resilience** — an unreachable Postgres degrades the service instead of
  taking it down: boot succeeds, login works, chat keeps running with
  sessions/messages/audit held in memory only, the UI shows a "warehouse DB
  unreachable — this conversation won't be saved" banner, and `/healthz`
  returns HTTP 200 `{status:'degraded', db:'down'}` (so Railway doesn't
  restart-loop). A timer (`DB_RETRY_INTERVAL_MS`, default 30s) retries the DB
  and restores persistence when it recovers; data written while degraded
  stays in memory only.
- **Resume** — each ops session stores the SDK's session id and resumes it
  natively on the next message. If resume fails (e.g. a container restart
  wiped the SDK's on-disk session), the server replays the stored message
  history into a fresh SDK session.
- **Safety** — sessions are per-user but visible to all allowlisted users
  (small trusted team). A regex-free literal scrubber replaces the exact
  values of secret env vars (`*TOKEN*`, `*KEY*`, `*SECRET*`, `*PASSWORD*`,
  `DATABASE_URL` + its embedded password) with `[redacted]` in every streamed
  event, audit row, and persisted message. Per-user rate limit
  (`RATE_LIMIT_TURNS_PER_HOUR`, default 30) bounds API spend.

## Routes

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /` | — | login page (redirects to `/app` when signed in) |
| `GET /auth/google[/callback]` | — | OAuth flow |
| `GET /app` | ✓ | chat console |
| `GET /api/sessions` / `POST /api/sessions` | ✓ | list / create sessions |
| `GET /api/sessions/:id/messages` | ✓ | session history |
| `POST /api/chat` | ✓ | run one agent turn (202; output arrives via SSE) |
| `GET /api/chat/stream?sessionId=` | ✓ | SSE: `delta`, `tool`, `assistant_message`, `error`, `done` |
| `GET /healthz` | — | `{status, db, uptime}` |

## Local dev

```bash
npm install
cp .env.example .env       # fill in what you have; everything is optional locally
AGENT_STUB=1 DEV_LOGIN=1 node server.js
# open http://localhost:3100/auth/dev → fake login, canned agent replies
```

- `AGENT_STUB=1` — canned streaming agent (no ANTHROPIC_API_KEY needed).
- `DEV_LOGIN=1` — `/auth/dev` grants a fake session. Both are ignored/refused
  in production (`NODE_ENV=production` boot check).
- No `DATABASE_URL` → in-memory store, nothing persists.

```bash
npm test                   # node --test; no DB or network needed
```

## Deploy (Railway — second service in the ultra-mega-dashboard project)

1. In Railway project `ultra-mega-dashboard` (c0ab8727): **New Service → this
   repo**, root directory `ops-agent/`.
2. `nixpacks.toml` installs `postgresql-client` so the agent can use `psql`.
3. Set env vars per `.env.example`. Use the project Postgres **private
   network** URL for `DATABASE_URL`.
4. Add `<BASE_URL>/auth/google/callback` to the Google OAuth client's
   authorized redirect URIs.
5. First boot creates the `oa_*` tables automatically.
6. Live smoke (needs real `ANTHROPIC_API_KEY`) happens at deploy — the local
   suite covers everything around the agent loop with a mock.

## Phase 2 roadmap (stub)

- Approval buttons for write actions: agent proposes a mutation, a second
  allowlisted human approves in the UI before it executes.
- Railway deploy tool + GitHub PAT so the agent can ship reviewed fixes.
- Runbook auto-sync (runbooks editable in the UI / synced from a repo).
- Per-session cost tracking surfaced in the UI.
