# ShiftCare Ops Agent

Web console for a Claude data-ops agent. The CS team logs in with Google
(strict email allowlist) and chats with an agent that has shell + web access
inside its container, with the team's data-source credentials in the
environment — warehouse Postgres, HubSpot, ChartMogul, Mixpanel, Intercom,
Recurly. **Phase 2: read + diagnose runs freely; write actions exist but
every one pauses on a human approval card** (Approve/Deny buttons in the
chat) before it executes. Two things are hard-denied without asking anyone:
commands targeting a Railway project other than c0ab8727, and Railway SSH
key management.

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
- **Permission gate (Phase 2)** — the SDK's `canUseTool` callback routes
  every tool call through `lib/command-policy.js`, a pure classifier:
  `allow` (read-only: SELECT-only `psql`, `curl` GETs, `railway
  logs/status/variables`, git reads, coreutils) runs immediately; `approve`
  (deploys, non-SELECT SQL, mutating HTTP, `Write`, `git push`, installs,
  anything unrecognized — fail-closed) persists an `oa_approvals` row,
  renders an approval card over SSE, and parks the agent until an
  allowlisted human clicks Approve/Deny (`APPROVAL_TIMEOUT_MS`, default 10
  min, then auto-deny as `expired`); `deny` (other Railway projects, SSH
  keys) is refused without asking. Requests and decisions (with the
  decider's email) both land in `oa_audit`. Approvals work in degraded
  (in-memory) mode too — the pending wait lives in-process.
- **Railway toolbelt** — the image ships `psql`, `git`, and the `railway`
  CLI (`railpack.json`; see the deploy section for why not nixpacks.toml).
  With a project-scoped `RAILWAY_TOKEN` env var the CLI needs no login and
  is bound to the ultra-mega-dashboard project — `railway whoami`, `railway
  status`, `railway up` etc. just work. Boot logs print
  `[ops-agent] toolbelt: psql=… | railway=… | git=…` so every deploy proves
  what is actually on PATH.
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
| `GET /api/sessions/:id/messages` | ✓ | session history (messages + approvals) |
| `POST /api/chat` | ✓ | run one agent turn (202; output arrives via SSE) |
| `POST /api/approvals/:id/approve` | ✓ | approve a pending tool call (records the decider) |
| `POST /api/approvals/:id/deny` | ✓ | deny a pending tool call |
| `GET /api/chat/stream?sessionId=` | ✓ | SSE: `delta`, `tool`, `approval_required`, `approval_decided`, `policy_deny`, `assistant_message`, `error`, `done` |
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
2. **Builder note:** Railway's default builder is now **Railpack**, which
   silently ignores `nixpacks.toml` — that is why the Phase-1 image was
   missing `psql` despite declaring `postgresql-client`. `railpack.json`
   now carries the toolbelt (`deploy.aptPackages: postgresql-client + git`,
   plus `npm i -g @railway/cli` in the install step); `nixpacks.toml` is
   kept in sync in case the service's builder is explicitly set to
   Nixpacks. Verify via the boot log line `[ops-agent] toolbelt: …` — all
   three binaries must report OK.
3. Set env vars per `.env.example`. Use the project Postgres **private
   network** URL for `DATABASE_URL`.
   - `RAILWAY_TOKEN` — **project-scoped** token (Railway → project →
     Settings → Tokens), environment `production`. With it set, the
     `railway` CLI inside the container needs no `railway login`/`link` and
     is bound to this project only. Never use an account-level token.
   - `APPROVAL_TIMEOUT_MS` — optional; how long an approval card waits for
     a human before auto-denying as expired (default 600000 = 10 min).
4. Add `<BASE_URL>/auth/google/callback` to the Google OAuth client's
   authorized redirect URIs.
5. First boot creates/updates the `oa_*` tables automatically (including
   `oa_approvals`).
6. Live smoke (needs real `ANTHROPIC_API_KEY`) happens at deploy — the local
   suite covers everything around the agent loop with a mock.

## Phase 2 shipped / roadmap

- ✅ Approval gate: classifier + approval cards + audit + timeout.
- ✅ Railway toolbelt: CLI in image, project-scoped token, provable boot log.
- Runbook auto-sync (runbooks editable in the UI / synced from a repo).
- Per-session cost tracking surfaced in the UI.
- GitHub PAT so the agent can ship reviewed fixes end-to-end.
