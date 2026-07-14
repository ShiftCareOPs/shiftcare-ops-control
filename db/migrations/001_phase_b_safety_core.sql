-- Additive Phase B safety state. Apply separately during Phase A/B reconciliation.
-- No existing table, route, or initialization file is modified by this branch.

CREATE TABLE IF NOT EXISTS oa_deploy_locks (
  resource       text PRIMARY KEY,
  owner          text NOT NULL,
  token          uuid NOT NULL,
  acquired_at    timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  CHECK (expires_at > acquired_at)
);

CREATE INDEX IF NOT EXISTS oa_deploy_locks_expiry_idx
  ON oa_deploy_locks (expires_at);

CREATE TABLE IF NOT EXISTS oa_deployment_evidence (
  id               bigserial PRIMARY KEY,
  environment      text NOT NULL CHECK (environment = 'staging'),
  action           text NOT NULL CHECK (action IN ('deploy', 'rollback')),
  target_sha       text NOT NULL CHECK (target_sha ~ '^[0-9a-f]{7,64}$'),
  source_sha       text NOT NULL CHECK (source_sha ~ '^[0-9a-f]{7,64}$'),
  actor_email      text NOT NULL,
  result_reference text,
  recorded_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS oa_deployment_evidence_target_idx
  ON oa_deployment_evidence (target_sha, recorded_at DESC);

CREATE TABLE IF NOT EXISTS oa_mutation_idempotency (
  actor_email     text NOT NULL,
  action          text NOT NULL,
  idempotency_key text NOT NULL,
  response        jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_email, action, idempotency_key)
);
