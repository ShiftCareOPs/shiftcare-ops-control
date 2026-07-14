'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createConfirmationGateway,
  createMemoryConfirmationStore,
  createMemoryDeployLock,
  createMemoryDeploymentEvidenceStore,
  createPhaseBOrchestrator,
  DEFAULT_CONFIRMATION_TTL_MS,
} = require('../lib/phase-b');

const ADMIN = Object.freeze({ email: 'admin@shiftcare.com', role: 'admin' });
const LEADER = Object.freeze({ email: 'leader@shiftcare.com', role: 'team_leader' });
const MEMBER = Object.freeze({ email: 'member@shiftcare.com', role: 'member' });
const A_SHA = 'a'.repeat(40);
const B_SHA = 'b'.repeat(40);
const C_SHA = 'c'.repeat(40);

function createHarness(options = {}) {
  let clock = options.clock == null ? Date.now() : options.clock;
  const now = () => clock;
  const confirmationStore = createMemoryConfirmationStore({ now });
  const confirmations = createConfirmationGateway({ store: confirmationStore, now });
  const auditRows = [];
  const audit = options.audit || {
    async record(row) {
      auditRows.push(structuredClone(row));
      return row;
    },
  };
  const deployLock = options.deployLock || createMemoryDeployLock({ now });
  const deploymentEvidence = options.deploymentEvidence || createMemoryDeploymentEvidenceStore({ now });
  const orchestrator = createPhaseBOrchestrator({
    confirmations,
    audit,
    adapters: options.adapters,
    deployLock,
    deploymentEvidence,
    idempotency: options.idempotency,
    productionEnabled: options.productionEnabled,
    productionGate: options.productionGate,
    deployLockLeaseMs: options.deployLockLeaseMs || 30_000,
  });
  return {
    orchestrator,
    auditRows,
    deployLock,
    deploymentEvidence,
    advance(ms) { clock += ms; },
  };
}

async function challenge(harness, action, params, actor = ADMIN) {
  const response = await harness.orchestrator.requestConfirmation({ actor, action, params });
  assert.equal(response.code, 'CONFIRMATION_REQUIRED');
  return response.confirmation;
}

async function confirm(harness, action, params, actor = ADMIN) {
  const confirmation = await challenge(harness, action, params, actor);
  return harness.orchestrator.execute({
    actor,
    action,
    confirmationId: confirmation.id,
    confirmationText: confirmation.phrase,
  });
}

test('authorization is centralized by role and denied attempts are audited', async () => {
  const harness = createHarness();
  const denied = await harness.orchestrator.requestConfirmation({
    actor: MEMBER,
    action: 'sync.run',
    params: { sync: 'warehouse' },
  });
  assert.equal(denied.code, 'FORBIDDEN');
  assert.equal(denied.status, 'denied');
  assert.ok(harness.auditRows.some(row => row.action === 'phase_b.sync.run.failed'));

  const allowed = await harness.orchestrator.requestConfirmation({
    actor: LEADER,
    action: 'sync.run',
    params: { sync: 'warehouse' },
  });
  assert.equal(allowed.code, 'CONFIRMATION_REQUIRED');

  const adminOnly = await harness.orchestrator.requestConfirmation({
    actor: LEADER,
    action: 'config.update',
    params: { key: 'limit', value: 5 },
  });
  assert.equal(adminOnly.code, 'FORBIDDEN');
});

test('every registered mutation produces a typed-confirmation challenge', async () => {
  const harness = createHarness();
  const cases = [
    ['sync.run', { sync: 'warehouse' }, LEADER],
    ['sync.cancel', { runId: 'run-1' }, LEADER],
    ['sync.retry', { runId: 'run-1' }, LEADER],
    ['account.resync', { accountId: 'account-1' }, LEADER],
    ['config.update', { key: 'limit', value: 5 }, ADMIN],
    ['deploy', { environment: 'staging', expectedCurrentSha: A_SHA, targetSha: B_SHA }, ADMIN],
    ['rollback', { environment: 'staging', expectedCurrentSha: B_SHA, targetSha: A_SHA }, ADMIN],
    ['repair', { repair: 'rebuild-index' }, ADMIN],
  ];

  for (const [action, params, actor] of cases) {
    const confirmation = await challenge(harness, action, params, actor);
    assert.match(confirmation.phrase, new RegExp(`^CONFIRM ${action.toUpperCase().replace('.', '\\.')} `));
  }
});

test('confirmation mismatch does not mutate, success consumes once, and replay is rejected', async () => {
  let runs = 0;
  const harness = createHarness({
    adapters: { sync: { run: async () => ({ runId: `run-${++runs}` }) } },
  });
  const confirmation = await challenge(harness, 'sync.run', { sync: 'warehouse' }, LEADER);

  const mismatch = await harness.orchestrator.execute({
    actor: LEADER,
    action: 'sync.run',
    confirmationId: confirmation.id,
    confirmationText: `${confirmation.phrase} `,
  });
  assert.equal(mismatch.code, 'CONFIRMATION_MISMATCH');
  assert.equal(runs, 0);

  const success = await harness.orchestrator.execute({
    actor: LEADER,
    action: 'sync.run',
    confirmationId: confirmation.id,
    confirmationText: confirmation.phrase,
  });
  assert.equal(success.ok, true);
  assert.equal(runs, 1);

  const replay = await harness.orchestrator.execute({
    actor: LEADER,
    action: 'sync.run',
    confirmationId: confirmation.id,
    confirmationText: confirmation.phrase,
  });
  assert.equal(replay.code, 'CONFIRMATION_REPLAYED');
  assert.equal(runs, 1);
});

test('expired confirmation is rejected before adapter invocation', async () => {
  let runs = 0;
  const harness = createHarness({
    clock: 10_000,
    adapters: { sync: { run: async () => { runs += 1; } } },
  });
  const confirmation = await challenge(harness, 'sync.run', { sync: 'warehouse' }, LEADER);
  harness.advance(DEFAULT_CONFIRMATION_TTL_MS + 1);

  const response = await harness.orchestrator.execute({
    actor: LEADER,
    action: 'sync.run',
    confirmationId: confirmation.id,
    confirmationText: confirmation.phrase,
  });
  assert.equal(response.code, 'CONFIRMATION_EXPIRED');
  assert.equal(runs, 0);
});

test('audit covers successful and failed adapters, and pre-action audit failure is fail-closed', async () => {
  const successHarness = createHarness({
    adapters: { sync: { run: async () => ({ runId: 'run-ok' }) } },
  });
  const success = await confirm(successHarness, 'sync.run', { sync: 'warehouse' }, LEADER);
  assert.equal(success.ok, true);
  assert.ok(successHarness.auditRows.some(row => row.action === 'phase_b.sync.run.started'));
  assert.ok(successHarness.auditRows.some(row => row.action === 'phase_b.sync.run.succeeded'));

  const failureHarness = createHarness({
    adapters: { sync: { run: async () => { throw new Error('service offline'); } } },
  });
  const failed = await confirm(failureHarness, 'sync.run', { sync: 'warehouse' }, LEADER);
  assert.equal(failed.code, 'ADAPTER_FAILURE');
  assert.ok(failureHarness.auditRows.some(row =>
    row.action === 'phase_b.sync.run.failed' && row.error === 'service offline'));

  let calls = 0;
  const rows = [];
  const audit = {
    async record(row) {
      if (row.action === 'phase_b.sync.run.started') throw new Error('audit unavailable');
      rows.push(row);
      return row;
    },
  };
  const auditHarness = createHarness({
    audit,
    adapters: { sync: { run: async () => { calls += 1; } } },
  });
  const auditFailed = await confirm(auditHarness, 'sync.run', { sync: 'warehouse' }, LEADER);
  assert.equal(auditFailed.code, 'AUDIT_FAILED');
  assert.equal(calls, 0);
  assert.ok(rows.some(row => row.action === 'phase_b.sync.run.failed'));
});

test('missing adapter credentials/config fail closed', async () => {
  const harness = createHarness();
  const response = await confirm(harness, 'sync.retry', { runId: 'run-123' }, LEADER);
  assert.equal(response.code, 'ADAPTER_UNAVAILABLE');
  assert.match(response.error.message, /dedicated service credentials\/configuration are not installed/);
});

test('idempotency key prevents a completed sync mutation from running again', async () => {
  let calls = 0;
  const harness = createHarness({
    adapters: { sync: { run: async () => ({ runId: `run-${++calls}` }) } },
  });
  const params = { sync: 'warehouse', idempotencyKey: 'sync-request-0001' };
  const first = await confirm(harness, 'sync.run', params, LEADER);
  assert.equal(first.ok, true);

  const replay = await harness.orchestrator.requestConfirmation({ actor: LEADER, action: 'sync.run', params });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.runId, 'run-1');
  assert.equal(calls, 1);
});

test('stale expected SHA prevents deploy and always releases the deploy lock', async () => {
  let deployCalls = 0;
  const lock = createMemoryDeployLock();
  const harness = createHarness({
    deployLock: lock,
    adapters: {
      deploy: {
        getCurrentSha: async () => ({ sha: B_SHA }),
        deploy: async () => { deployCalls += 1; },
      },
    },
  });
  const response = await confirm(harness, 'deploy', {
    service: 'api',
    environment: 'staging',
    expectedCurrentSha: A_SHA,
    targetSha: C_SHA,
  });
  assert.equal(response.code, 'STALE_EXPECTED_SHA');
  assert.equal(deployCalls, 0);

  const after = await lock.acquire({ resource: 'deploy:api', owner: 'test', leaseMs: 1_000 });
  assert.equal(after.acquired, true, 'failed deploy released its lock');
});

test('held deploy lock blocks the adapter and release permits a later attempt', async () => {
  let currentShaCalls = 0;
  const lock = createMemoryDeployLock();
  const held = await lock.acquire({ resource: 'deploy:api', owner: 'other-worker', leaseMs: 60_000 });
  const harness = createHarness({
    deployLock: lock,
    adapters: {
      deploy: {
        getCurrentSha: async () => { currentShaCalls += 1; return A_SHA; },
        deploy: async () => ({ deploymentId: 'dep-1' }),
      },
    },
  });
  const params = { service: 'api', environment: 'staging', expectedCurrentSha: A_SHA, targetSha: B_SHA };
  const blocked = await confirm(harness, 'deploy', params);
  assert.equal(blocked.code, 'DEPLOY_LOCKED');
  assert.equal(currentShaCalls, 0);

  assert.equal(await held.release(), true);
  const succeeded = await confirm(harness, 'deploy', params);
  assert.equal(succeeded.ok, true);
  assert.equal(currentShaCalls, 1);
});

test('production is independently disabled even when staging evidence exists', async () => {
  const evidence = createMemoryDeploymentEvidenceStore();
  await evidence.recordStagingSuccess({ action: 'deploy', targetSha: B_SHA, sourceSha: A_SHA, actorEmail: ADMIN.email });
  let deployCalls = 0;
  const harness = createHarness({
    deploymentEvidence: evidence,
    productionEnabled: false,
    productionGate: async () => ({ allowed: true, reference: 'change-1' }),
    adapters: {
      deploy: {
        getCurrentSha: async () => A_SHA,
        deploy: async () => { deployCalls += 1; },
      },
    },
  });
  const response = await confirm(harness, 'deploy', {
    environment: 'production', expectedCurrentSha: A_SHA, targetSha: B_SHA,
  });
  assert.equal(response.code, 'PRODUCTION_DISABLED');
  assert.equal(deployCalls, 0);

  const rawStringHarness = createHarness({
    deploymentEvidence: evidence,
    productionEnabled: 'true',
    productionGate: async () => ({ allowed: true, reference: 'change-1' }),
    adapters: {
      deploy: {
        getCurrentSha: async () => A_SHA,
        deploy: async () => { deployCalls += 1; },
      },
    },
  });
  const rawStringResponse = await confirm(rawStringHarness, 'deploy', {
    environment: 'production', expectedCurrentSha: A_SHA, targetSha: B_SHA,
  });
  assert.equal(rawStringResponse.code, 'PRODUCTION_DISABLED', 'only literal boolean true opens the server gate');
  assert.equal(deployCalls, 0);
});

test('production requires exact-target staging evidence and a separate gate reference', async () => {
  let deployCalls = 0;
  const adapters = {
    deploy: {
      getCurrentSha: async () => A_SHA,
      deploy: async () => { deployCalls += 1; return { deploymentId: 'dep-prod' }; },
    },
  };
  const missingStaging = createHarness({
    productionEnabled: true,
    productionGate: async () => ({ allowed: true, reference: 'change-1' }),
    adapters,
  });
  const params = { environment: 'production', expectedCurrentSha: A_SHA, targetSha: B_SHA };
  const deniedForStaging = await confirm(missingStaging, 'deploy', params);
  assert.equal(deniedForStaging.code, 'STAGING_REQUIRED');

  const evidence = createMemoryDeploymentEvidenceStore();
  await evidence.recordStagingSuccess({ action: 'deploy', targetSha: B_SHA, sourceSha: A_SHA, actorEmail: ADMIN.email });
  const missingGate = createHarness({ productionEnabled: true, deploymentEvidence: evidence, adapters });
  const deniedForGate = await confirm(missingGate, 'deploy', params);
  assert.equal(deniedForGate.code, 'PRODUCTION_GATE_REQUIRED');
  assert.equal(deployCalls, 0);

  const allowed = createHarness({
    productionEnabled: true,
    deploymentEvidence: evidence,
    productionGate: async () => ({ allowed: true, reference: 'change-approved-42' }),
    adapters,
  });
  const success = await confirm(allowed, 'deploy', params);
  assert.equal(success.ok, true);
  assert.equal(success.result.productionAuthorization.productionGateReference, 'change-approved-42');
  assert.equal(deployCalls, 1);
});

test('snapshot failure or missing proof prevents destructive repair', async () => {
  let repairs = 0;
  const failureHarness = createHarness({
    adapters: {
      repair: {
        snapshot: async () => { throw new Error('snapshot service unavailable'); },
        execute: async () => { repairs += 1; },
      },
    },
  });
  const snapshotFailed = await confirm(failureHarness, 'repair', { repair: 'rebuild-index' });
  assert.equal(snapshotFailed.code, 'ADAPTER_FAILURE');
  assert.equal(repairs, 0);

  const noProofHarness = createHarness({
    adapters: {
      repair: {
        snapshot: async () => ({ status: 'created' }),
        execute: async () => { repairs += 1; },
      },
    },
  });
  const noProof = await confirm(noProofHarness, 'repair', { repair: 'rebuild-index' });
  assert.equal(noProof.code, 'SNAPSHOT_PROOF_MISSING');
  assert.equal(repairs, 0);
});

test('snapshot reference is audited before destructive repair executes', async () => {
  const events = [];
  const audit = { async record(row) { events.push(row); return row; } };
  const harness = createHarness({
    audit,
    adapters: {
      repair: {
        snapshot: async () => ({ reference: 'snapshot-immutable-123' }),
        execute: async params => {
          assert.equal(params.snapshotReference, 'snapshot-immutable-123');
          assert.ok(events.some(row => row.action === 'phase_b.repair.snapshot_recorded'));
          return { repairId: 'repair-1' };
        },
      },
    },
  });
  const response = await confirm(harness, 'repair', { repair: 'rebuild-index' });
  assert.equal(response.ok, true);
});

test('adapter results, errors, and audit payloads are recursively secret-redacted', async () => {
  const token = `ghp_${'A'.repeat(24)}`;
  const harness = createHarness({
    adapters: {
      sync: {
        run: async params => ({
          runId: 'run-safe',
          apiToken: token,
          note: `upstream echoed ${token}`,
          nested: { credential: 'opaque-service-secret' },
        }),
      },
    },
  });
  const response = await confirm(harness, 'sync.run', { sync: 'warehouse' }, LEADER);
  const responseText = JSON.stringify(response);
  const auditText = JSON.stringify(harness.auditRows);
  assert.equal(response.ok, true);
  assert.equal(response.result.apiToken, '[redacted]');
  assert.equal(response.result.nested.credential, '[redacted]');
  assert.doesNotMatch(responseText, /ghp_/);
  assert.doesNotMatch(responseText, /opaque-service-secret/);
  assert.doesNotMatch(auditText, /ghp_/);
  assert.doesNotMatch(auditText, /opaque-service-secret/);
});

test('credential-shaped mutation inputs are rejected before challenge or adapter access', async () => {
  let calls = 0;
  const harness = createHarness({
    adapters: { sync: { run: async () => { calls += 1; } } },
  });
  const response = await harness.orchestrator.requestConfirmation({
    actor: LEADER,
    action: 'sync.run',
    params: { sync: 'warehouse', accessToken: 'must-stay-server-side' },
  });
  assert.equal(response.code, 'SECRET_INPUT_FORBIDDEN');
  assert.equal(calls, 0);

  const configSecret = await harness.orchestrator.requestConfirmation({
    actor: ADMIN,
    action: 'config.update',
    params: { key: 'UPSTREAM_API_TOKEN', value: 'not-accepted' },
  });
  assert.equal(configSecret.code, 'SECRET_CONFIG_FORBIDDEN');
  assert.doesNotMatch(JSON.stringify(harness.auditRows), /must-stay-server-side|not-accepted/);
});

test('snapshot audit failure prevents repair after snapshot creation', async () => {
  let repairs = 0;
  const audit = {
    async record(row) {
      if (row.action === 'phase_b.repair.snapshot_recorded') throw new Error('audit unavailable');
      return row;
    },
  };
  const harness = createHarness({
    audit,
    adapters: {
      repair: {
        snapshot: async () => ({ reference: 'snapshot-created-123' }),
        execute: async () => { repairs += 1; },
      },
    },
  });
  const response = await confirm(harness, 'repair', { repair: 'rebuild-index' });
  assert.equal(response.code, 'AUDIT_FAILED');
  assert.equal(repairs, 0);
});
