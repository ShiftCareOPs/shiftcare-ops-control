# Phase B safety core integration

This branch intentionally does not edit the Phase A hot files. The Phase B
core is server-only CommonJS under `lib/phase-b/`; no adapter makes a network
call unless a later integration worker explicitly injects one.

## Exact Phase A wiring points

1. In `lib/app.js`, after Phase A constructs its `store`, `audit`, and composed
   `redact` function, construct a confirmation gateway with
   `createConfirmationGateway({ store })` and then construct
   `createPhaseBOrchestrator(...)`.
2. In the same composition root, use `createPostgresDeployLock({ pool })`,
   `createPostgresDeploymentEvidenceStore({ pool })`, and
   `createPostgresIdempotencyStore({ pool })` in deployed/multi-process mode.
   The in-memory implementations are for tests and DB-less local development;
   losing their state is fail-closed for production deployment evidence but
   does not provide durable idempotency.
3. Apply `db/migrations/001_phase_b_safety_core.sql` through the normal additive
   migration process. Do not paste it into `db/init.sql` until reconciliation
   determines the repository's final migration convention.
4. In `lib/tools.js`, add agent tool definitions that call
   `requestConfirmation({ actor, action, params })` first and later call
   `execute({ actor, action, confirmationId, confirmationText })`. Pass the
   structured object through unchanged; it is already redacted. Do not expose
   adapter objects or credential accessors to the browser/model.
5. In `lib/agent.js` (or the final tool execution dispatcher), source `actor`
   only from the authenticated server request/session (`email` and DB-resolved
   `role`), never from model-supplied tool arguments.
6. Keep Phase A's audit writer fail-closed. The orchestrator writes challenge,
   rejection/acceptance, started, success/failure, idempotent replay, and
   snapshot-proof events through its existing `audit.record` contract.
7. Add real adapters in new server-only modules and inject only dedicated,
   least-privilege service clients. Deploy adapters should honor the supplied
   `AbortSignal`. Never serialize an adapter/client or opened credential into a
   tool result.

## Later environment/config inputs

The current branch reads no credentials or environment variables. It therefore
fails closed without any setup. A later adapter integration is expected to map
the following server-only inputs (names may be adjusted to the final config
module):

- `OPS_SYNC_SERVICE_URL`, `OPS_SYNC_SERVICE_TOKEN`
- `OPS_CONFIG_SERVICE_URL`, `OPS_CONFIG_SERVICE_TOKEN`
- `OPS_DEPLOY_SERVICE_URL`, `OPS_DEPLOY_SERVICE_TOKEN`
- `OPS_REPAIR_SERVICE_URL`, `OPS_REPAIR_SERVICE_TOKEN`
- `PHASE_B_DEPLOY_LOCK_LEASE_MS` (default in code: 300000)
- `PHASE_B_STAGING_EVIDENCE_MAX_AGE_MS` (default in code: 86400000)
- `PHASE_B_PRODUCTION_ENABLED` (must default to false)

`PHASE_B_PRODUCTION_ENABLED=true` is intentionally insufficient by itself.
The composition root must parse it to a literal boolean; passing the raw string
still leaves production disabled.
Production also requires fresh success evidence for the exact target SHA and
an injected `productionGate` that returns `{ allowed: true, reference }` from a
separate change-control decision. No production gate is supplied here.

## Live-integration blockers

- No dedicated least-privilege service identities or credentials exist.
- Service API contracts, authentication flows, and safe retry semantics are
  not yet supplied.
- The separate production change-control authority is not yet selected.
- Snapshot proof format and restore validation are not yet defined by the
  repair service.
- No live adapter, deploy, rollback, repair, Railway, or production call has
  been implemented or performed in this branch.
