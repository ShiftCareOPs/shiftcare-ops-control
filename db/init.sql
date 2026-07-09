-- ops-agent schema (prefix oa_). Idempotent: safe to run at every boot.

CREATE TABLE IF NOT EXISTS oa_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title          text NOT NULL DEFAULT 'New session',
  created_by     text NOT NULL,
  sdk_session_id text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oa_messages (
  id         bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES oa_sessions(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oa_messages_session_idx ON oa_messages (session_id, created_at);

-- Append-only from the app's perspective: the app only ever INSERTs here.
CREATE TABLE IF NOT EXISTS oa_audit (
  id            bigserial PRIMARY KEY,
  session_id    uuid REFERENCES oa_sessions(id) ON DELETE CASCADE,
  tool          text NOT NULL,
  input_summary text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oa_audit_session_idx ON oa_audit (session_id, created_at);

-- Column added after initial design; keep for databases created before it existed.
ALTER TABLE oa_sessions ADD COLUMN IF NOT EXISTS sdk_session_id text;
