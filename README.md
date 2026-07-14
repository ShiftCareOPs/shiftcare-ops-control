# ShiftCare Ops Console — Phase A

Standalone multi-user Node/Express control console for ShiftCare CS operations.
Staff sign in with `shiftcare.com` Google accounts and chat with a server-side
Anthropic agent. The browser never receives the company Anthropic key or any
stored credential.

Phase A is a new application intended for a new, dedicated Railway project at
`https://ops.shiftcaretools.online`. This repository does not create, link, or
modify that Railway project.

## Phase A capabilities

- Google OAuth with state + PKCE and an exact `shiftcare.com` domain boundary.
  `ADMIN_EMAILS` fixes the day-one admins but does not bypass the domain rule.
- A development-only auth stub at `/auth/dev?email=...`; Railway refuses to
  boot unless `NODE_ENV=production`, where the stub is unavailable.
- DB-backed `member < team_leader < admin` roles, resolved on every request.
  Members can chat/read runbooks, team leaders can also view audit history,
  and admins can manage roles and sealed credentials.
- Signed, HTTP-only, SameSite=Lax sessions; Secure cookies and HSTS in
  production; custom-header CSRF protection on every state-changing API.
- Per-user chat sessions, SSE-streamed responses, one running turn per user,
  a sliding hourly turn limit, and a per-UTC-day token quota.
- One `oa_spend_log` row per Anthropic response, including input, output,
  cache-creation, and cache-read tokens, attributed to the signed-in user.
- Read-only agent tools for bounded warehouse SQL, Railway project status/logs,
  and runbook list/read. SQL is guarded in-process, bounded at Postgres, and is
  also run through a read-only connection/session. Railway project ID is fixed
  by server configuration, never supplied by the browser/model.
- Append-only `oa_audit_log` rows for every agent tool execution and every
  mutating admin/runbook action. PostgreSQL rejects audit UPDATE/DELETE.
- A reusable typed-confirmation framework with actor/action/params binding,
  exact phrases, expiry, and exactly-once consumption. Phase A uses it for
  role changes and destructive credential operations.
- AES-256-GCM sealed credential storage with random IVs and the credential name
  as authenticated data. The UI/API can list metadata and write/delete values,
  but there is no plaintext read route.
- Exact configured-secret scrubbing plus credential-shape redaction across
  stored chat, stream boundaries, tool input/output, audit data, API responses,
  and application error logs.

The runbook UI can create/update runbooks and audits those writes. The agent's
runbook tools remain read-only in Phase A.

## Requirements

- Node.js 20 or newer
- An ops PostgreSQL database for persistent production use
- Google OAuth credentials for the production origin
- One server-side Anthropic API key
- Optionally: a separately provisioned read-only warehouse Postgres URL,
  a project-scoped token for the new Railway project, and a credential master
  key

## Local run

Install and test:

```powershell
npm install
npm test
```

For DB-less local development, copy `.env.example` to `.env`, change
`NODE_ENV` to `development`, set `DEV_LOGIN=1`, and provide a development
`SESSION_SECRET`. Leave `DATABASE_URL`, Google OAuth, and Anthropic variables
empty if those features are not needed. Node does not load `.env` implicitly:

```powershell
node --env-file=.env server.js
```

Then open:

```text
http://localhost:3200/auth/dev?email=you@shiftcare.com
```

Without `DATABASE_URL`, local development uses an in-memory store and nothing
persists. Without `ANTHROPIC_API_KEY`, chat records an explicit “agent disabled”
response. `DEV_LOGIN=1` is rejected in production.

## Production run

Set the required variables below, ensure the Google OAuth client authorizes
`https://ops.shiftcaretools.online/auth/google/callback`, then run:

```powershell
npm ci --omit=dev
npm start
```

Database schema initialization is idempotent and runs at boot from
`db/init.sql`. Production refuses to boot with missing/unsafe required config.

## Environment variables

Required for production:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | Must be `production` (enforced automatically on Railway). |
| `BASE_URL` | Clean HTTPS origin, normally `https://ops.shiftcaretools.online`. |
| `SESSION_SECRET` | Signed-cookie key, at least 32 random characters. |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret. |
| `ADMIN_EMAILS` | Comma-separated day-one admins; every address must be in `ALLOWED_GOOGLE_DOMAIN`. |
| `DATABASE_URL` | This new ops console's own Postgres URL for roles, audit, quota, credentials, runbooks, and chat. |
| `ANTHROPIC_API_KEY` | One company key, read only by the server process. |

Optional/defaulted:

| Variable | Default / behavior |
| --- | --- |
| `PORT` | `3200`; Railway may provide it. |
| `ALLOWED_GOOGLE_DOMAIN` | `shiftcare.com`. |
| `DATABASE_RO_URL` | Unset disables warehouse queries. Must be a dedicated read-only warehouse role and must not equal `DATABASE_URL`. |
| `AGENT_MODEL` | `claude-opus-4-8`. |
| `AGENT_THINKING` | `adaptive`; allowed values are `adaptive` or `off`. |
| `AGENT_MAX_TOKENS` | `8192`. |
| `AGENT_MAX_TOOL_ROUNDS` | `12`. |
| `DAILY_TOKEN_QUOTA` | `500000` billed tokens per user per UTC day. |
| `RATE_LIMIT_TURNS_PER_HOUR` | `30` accepted turns per user in a sliding hour. |
| `SQL_ROW_LIMIT` | `500` rows maximum per warehouse tool call. |
| `SQL_TIMEOUT_MS` | `15000` ms Postgres statement timeout. |
| `CRED_MASTER_KEY` | Unset disables credential administration; otherwise exactly 32 bytes as base64 or 64 hex characters. |
| `RAILWAY_API_TOKEN` | Unset disables Railway status/log tools. If set, `RAILWAY_PROJECT_ID` is also required. Use only a project-scoped token for the new ops project. |
| `RAILWAY_PROJECT_ID` | Fixed new ops Railway project ID. Required only with `RAILWAY_API_TOKEN`. |
| `DEV_LOGIN` | Local development only; `1` enables `/auth/dev`. Hard-refused in production. |

`RAILWAY_ENVIRONMENT_ID` is read only as a Railway-provided safety signal; do
not generate or manually configure it.

Generate secrets locally without printing existing values:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Run that command separately for `SESSION_SECRET` and `CRED_MASTER_KEY`; never
reuse one key for both and never commit generated values.

## Routes and authorization

| Route | Minimum role | Purpose |
| --- | --- | --- |
| `/app`, `/api/sessions*`, `/api/chat*` | member | Per-user agent chat. |
| `/runbooks`, `/api/runbooks*` | member | Read/edit team runbooks; writes are audited. |
| `/audit`, `/api/audit` | team_leader | View append-only audit history. |
| `/admin`, `/api/admin/users*`, `/api/admin/credentials*` | admin | Roles and write-only sealed credentials. |
| `/healthz` | public | Process/ops-DB health without secrets. |

All API authorization is enforced server-side; hiding navigation items is only
a UI convenience.
