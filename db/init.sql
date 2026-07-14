-- Ops console schema (Phase A). Idempotent: safe to run at every boot.
-- Fresh table names (oa_audit_log, oa_chat_*) so this can never collide with
-- the P1/P2 service's oa_audit / oa_sessions shapes if pointed at an old DB.

CREATE TABLE IF NOT EXISTS oa_users (
  email         text PRIMARY KEY,
  name          text NOT NULL DEFAULT '',
  role          text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'team_leader', 'admin')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- Append-only audit trail: every agent tool execution and every admin action.
CREATE TABLE IF NOT EXISTS oa_audit_log (
  id                bigserial PRIMARY KEY,
  ts                timestamptz NOT NULL DEFAULT now(),
  actor_email       text NOT NULL,
  action            text NOT NULL,
  params            jsonb,
  confirmation_text text,
  result            text,
  error             text
);
CREATE INDEX IF NOT EXISTS oa_audit_log_ts_idx ON oa_audit_log (ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS oa_audit_log_actor_idx ON oa_audit_log (actor_email, ts DESC);
CREATE INDEX IF NOT EXISTS oa_audit_log_action_idx ON oa_audit_log (action, ts DESC);

-- Append-only is enforced in the database, not just by app convention.
CREATE OR REPLACE FUNCTION oa_audit_log_immutable() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'oa_audit_log is append-only';
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS oa_audit_log_no_rewrite ON oa_audit_log;
CREATE TRIGGER oa_audit_log_no_rewrite
  BEFORE UPDATE OR DELETE ON oa_audit_log
  FOR EACH ROW EXECUTE FUNCTION oa_audit_log_immutable();

-- Typed-confirmation challenges for sensitive actions.
CREATE TABLE IF NOT EXISTS oa_confirmations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_email  text NOT NULL,
  action       text NOT NULL,
  params       jsonb NOT NULL DEFAULT '{}'::jsonb,
  phrase       text NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'confirmed', 'expired', 'cancelled')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  confirmed_at timestamptz
);
CREATE INDEX IF NOT EXISTS oa_confirmations_actor_idx ON oa_confirmations (actor_email, created_at DESC);

-- Sealed credential store. `sealed` = iv(12) || gcm tag(16) || ciphertext,
-- AES-256-GCM under CRED_MASTER_KEY with the credential name as AAD.
-- No API or UI path ever returns the plaintext; only server-side code can open it.
CREATE TABLE IF NOT EXISTS oa_credentials (
  name       text PRIMARY KEY,
  sealed     bytea NOT NULL,
  version    integer NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per-API-call token spend, one row per Anthropic response.
CREATE TABLE IF NOT EXISTS oa_spend_log (
  id                    bigserial PRIMARY KEY,
  ts                    timestamptz NOT NULL DEFAULT now(),
  actor_email           text NOT NULL,
  model                 text NOT NULL DEFAULT '',
  input_tokens          integer NOT NULL DEFAULT 0,
  output_tokens         integer NOT NULL DEFAULT 0,
  cache_creation_tokens integer NOT NULL DEFAULT 0,
  cache_read_tokens     integer NOT NULL DEFAULT 0,
  session_id            uuid
);
CREATE INDEX IF NOT EXISTS oa_spend_log_actor_idx ON oa_spend_log (actor_email, ts);

-- Team runbooks: markdown the agent (and the UI) can read and write.
CREATE TABLE IF NOT EXISTS oa_runbooks (
  slug       text PRIMARY KEY,
  title      text NOT NULL DEFAULT '',
  content_md text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per-user chat sessions (owner-scoped).
CREATE TABLE IF NOT EXISTS oa_chat_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_email text NOT NULL,
  title       text NOT NULL DEFAULT 'New session',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oa_chat_sessions_owner_idx ON oa_chat_sessions (owner_email, created_at DESC);

CREATE TABLE IF NOT EXISTS oa_chat_messages (
  id         bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES oa_chat_sessions(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('user', 'assistant')),
  content    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oa_chat_messages_session_idx ON oa_chat_messages (session_id, created_at, id);
