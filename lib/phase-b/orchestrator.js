'use strict';

const { PhaseBError, asPhaseBError } = require('./errors');
const {
  getMutationPolicy,
  roleAtLeast,
  snapshotParams,
  validateMutationParams,
} = require('./policy');
const { createAdapters } = require('./adapters');
const { redactValue, redactString } = require('./redaction');
const {
  createMemoryDeployLock,
  requireAcquired,
  DEFAULT_DEPLOY_LOCK_LEASE_MS,
} = require('./deploy-lock');
const {
  createMemoryDeploymentEvidenceStore,
  createMemoryIdempotencyStore,
  DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS,
} = require('./stores');

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const SAFE_REFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,499}$/;

function normalizeActor(actor) {
  if (!actor || typeof actor !== 'object' || !String(actor.email || '').includes('@')) {
    throw new PhaseBError('AUTH_REQUIRED', 'An authenticated actor is required');
  }
  return { email: String(actor.email).trim().toLowerCase(), role: String(actor.role || '') };
}

function normalizeSha(value, field) {
  const sha = String(value || '').trim().toLowerCase();
  if (!SHA_RE.test(sha)) throw new PhaseBError('INVALID_PARAMS', `${field} must be a 7-64 character hexadecimal SHA`);
  return sha;
}

function idempotencyKey(policy, params) {
  if (policy.idempotency !== 'supported' || params.idempotencyKey == null) return null;
  const key = String(params.idempotencyKey);
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw new PhaseBError('INVALID_IDEMPOTENCY_KEY', 'Idempotency key must be 8-128 safe characters');
  }
  return key;
}

function extractCurrentSha(value) {
  const candidate = typeof value === 'string' ? value : value && (value.sha || value.currentSha);
  return normalizeSha(candidate, 'current SHA returned by adapter');
}

function extractSnapshotReference(value) {
  const candidate = value && (value.reference || value.snapshotReference || value.snapshotId || value.id);
  const reference = String(candidate || '').trim();
  if (!SAFE_REFERENCE_RE.test(reference) || redactString(reference) !== reference) {
    throw new PhaseBError(
      'SNAPSHOT_PROOF_MISSING',
      'Snapshot adapter did not return a safe opaque proof/reference'
    );
  }
  return reference;
}

function safeReference(value, field) {
  const reference = String(value || '').trim();
  if (!SAFE_REFERENCE_RE.test(reference) || redactString(reference) !== reference) {
    throw new PhaseBError('INVALID_REFERENCE', `${field} must be a safe opaque reference, not a credential or signed URL`);
  }
  return reference;
}

function createPhaseBOrchestrator({
  confirmations,
  audit,
  redact,
  adapters: adapterOverrides,
  deployLock = createMemoryDeployLock(),
  deploymentEvidence = createMemoryDeploymentEvidenceStore(),
  idempotency = createMemoryIdempotencyStore(),
  productionEnabled = false,
  productionGate = null,
  deployLockLeaseMs = DEFAULT_DEPLOY_LOCK_LEASE_MS,
  stagingEvidenceMaxAgeMs = DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS,
  auditPrefix = 'phase_b',
} = {}) {
  if (!confirmations || typeof confirmations.issue !== 'function' || typeof confirmations.verify !== 'function') {
    throw new TypeError('Confirmation gateway is required');
  }
  if (!audit || typeof audit.record !== 'function') throw new TypeError('Audit log is required');

  const adapters = createAdapters(adapterOverrides);
  const productionAllowed = productionEnabled === true;
  const clean = value => redactValue(value, redact);
  const cleanText = value => redactString(value == null ? '' : value, redact);

  async function writeAudit({ event, actorEmail, params, result, error, confirmationText }) {
    await audit.record({
      actorEmail: actorEmail || 'unknown',
      action: `${auditPrefix}.${event}`,
      params: clean(params == null ? null : params),
      confirmationText: confirmationText == null ? null : cleanText(confirmationText),
      result: result == null ? null : JSON.stringify(clean(result)),
      error: error == null ? null : cleanText(error),
    });
  }

  async function writeRequiredAudit(entry) {
    try {
      return await writeAudit(entry);
    } catch (error) {
      throw new PhaseBError(
        'AUDIT_FAILED',
        'The audit record could not be written; the action is fail-closed',
        { retryable: true, cause: error }
      );
    }
  }

  function failure(action, error, extra = {}) {
    const safe = asPhaseBError(error);
    return clean({
      ok: false,
      action,
      status: safe.code === 'FORBIDDEN' || safe.code === 'AUTH_REQUIRED' ? 'denied' : 'failed',
      code: safe.code,
      error: {
        message: safe.message,
        retryable: !!safe.retryable,
        details: safe.details || undefined,
      },
      ...extra,
    });
  }

  async function auditFailure(action, actorEmail, error, params) {
    try {
      await writeAudit({
        event: `${action || 'unknown'}.failed`,
        actorEmail,
        params: { ...(params || {}), errorCode: error && error.code ? error.code : 'ACTION_FAILED' },
        error: error && error.message ? error.message : error,
      });
      return null;
    } catch (auditError) {
      return failure(action, new PhaseBError(
        'AUDIT_FAILED',
        'The audit record could not be written; the action is fail-closed',
        { retryable: true, cause: auditError }
      ));
    }
  }

  function authorize(actor, action) {
    const normalized = normalizeActor(actor);
    const policy = getMutationPolicy(action);
    if (!roleAtLeast(normalized.role, policy.minRole)) {
      throw new PhaseBError('FORBIDDEN', `Action ${action} requires ${policy.minRole} role`);
    }
    return { actor: normalized, policy };
  }

  async function requestConfirmation({ actor, action, params = {} } = {}) {
    let normalized;
    let policy;
    let snapshot;
    try {
      ({ actor: normalized, policy } = authorize(actor, action));
      snapshot = validateMutationParams(action, params);
      const key = idempotencyKey(policy, snapshot);
      if (key) {
        const prior = await idempotency.get({ actorEmail: normalized.email, action, key });
        if (prior) {
          await writeRequiredAudit({
            event: `${action}.idempotent_replay`,
            actorEmail: normalized.email,
            params: { idempotencyKey: key },
            result: prior.result,
          });
          return clean({ ...prior, replayed: true });
        }
      }

      const row = await confirmations.issue({ actorEmail: normalized.email, action, params: snapshot });
      await writeRequiredAudit({
        event: 'confirm.challenged',
        actorEmail: normalized.email,
        params: { action, confirmationId: row.id, params: snapshot },
      });
      return {
        ok: false,
        action,
        status: 'confirmation_required',
        code: 'CONFIRMATION_REQUIRED',
        confirmation: {
          id: row.id,
          phrase: row.phrase,
          expiresAt: row.expires_at,
          message: `Type the phrase back exactly to proceed: "${row.phrase}"`,
        },
      };
    } catch (error) {
      const actorEmail = normalized && normalized.email;
      const auditProblem = await auditFailure(action, actorEmail, error, snapshot || params);
      return auditProblem || failure(action, error);
    }
  }

  async function enforceProductionGate({ actor, action, params, targetSha }) {
    if (params.environment !== 'production') return null;
    if (!productionAllowed) {
      throw new PhaseBError('PRODUCTION_DISABLED', 'Production mutations are disabled by server policy');
    }
    const evidence = await deploymentEvidence.findStagingSuccess({
      targetSha,
      maxAgeMs: stagingEvidenceMaxAgeMs,
    });
    if (!evidence) {
      throw new PhaseBError('STAGING_REQUIRED', 'The exact target SHA must succeed in staging before production');
    }
    if (typeof productionGate !== 'function') {
      throw new PhaseBError('PRODUCTION_GATE_REQUIRED', 'A separate production authorization gate is not configured');
    }
    const verdict = await productionGate({ actor, action, params: snapshotParams(params), stagingEvidence: evidence });
    if (!verdict || verdict.allowed !== true || !String(verdict.reference || '').trim()) {
      throw new PhaseBError('PRODUCTION_NOT_APPROVED', 'Separate production authorization was not granted');
    }
    return {
      stagingEvidence: evidence,
      productionGateReference: safeReference(verdict.reference, 'production gate reference'),
    };
  }

  async function runDeployLike({ actor, action, params, confirmationId }) {
    const environment = String(params.environment || '').toLowerCase();
    if (environment !== 'staging' && environment !== 'production') {
      throw new PhaseBError('INVALID_PARAMS', 'Deployment environment must be staging or production');
    }
    const expectedCurrentSha = normalizeSha(params.expectedCurrentSha, 'expectedCurrentSha');
    const targetSha = normalizeSha(params.targetSha, 'targetSha');
    const gate = await enforceProductionGate({ actor, action, params: { ...params, environment }, targetSha });
    const resource = `deploy:${String(params.service || 'default')}`;
    const owner = `${actor.email}:${action}:${confirmationId}`;
    const lease = requireAcquired(await deployLock.acquire({ resource, owner, leaseMs: deployLockLeaseMs }));

    const controller = new AbortController();
    let leaseLost = false;
    const renewEvery = Math.max(50, Math.floor(deployLockLeaseMs / 3));
    const renewal = typeof lease.renew === 'function' ? setInterval(async () => {
      try {
        if (!(await lease.renew())) {
          leaseLost = true;
          controller.abort(new Error('deploy lock lease lost'));
        }
      } catch {
        leaseLost = true;
        controller.abort(new Error('deploy lock renewal failed'));
      }
    }, renewEvery) : null;
    if (renewal && typeof renewal.unref === 'function') renewal.unref();

    let output;
    let actionError;
    try {
      const currentSha = extractCurrentSha(await adapters.deploy.getCurrentSha({
        environment,
        service: params.service,
        signal: controller.signal,
      }, { actor, action }));
      if (currentSha !== expectedCurrentSha) {
        throw new PhaseBError('STALE_EXPECTED_SHA', 'Current SHA changed; refresh status and request a new confirmation', {
          details: { expectedCurrentSha, currentSha },
        });
      }

      const method = action === 'rollback' ? 'rollback' : 'deploy';
      const result = await adapters.deploy[method]({
        ...snapshotParams(params),
        environment,
        expectedCurrentSha,
        targetSha,
        signal: controller.signal,
      }, { actor, action });
      if (leaseLost) throw new PhaseBError('DEPLOY_LOCK_LOST', 'Deploy lock lease was lost during the operation');

      let stagingEvidence = null;
      if (environment === 'staging') {
        stagingEvidence = await deploymentEvidence.recordStagingSuccess({
          action,
          targetSha,
          sourceSha: expectedCurrentSha,
          actorEmail: actor.email,
          resultReference: result && (result.reference || result.deploymentId || result.id)
            ? safeReference(result.reference || result.deploymentId || result.id, 'deployment result reference')
            : null,
        });
      }
      output = {
        environment,
        expectedCurrentSha,
        targetSha,
        adapterResult: result,
        stagingEvidence,
        productionAuthorization: gate,
      };
    } catch (error) {
      actionError = error;
    } finally {
      if (renewal) clearInterval(renewal);
      try {
        const released = await lease.release();
        if (!released && !actionError) {
          actionError = new PhaseBError('DEPLOY_LOCK_RELEASE_FAILED', 'Deploy lock ownership was lost before release');
        }
      } catch (error) {
        if (!actionError) {
          actionError = new PhaseBError('DEPLOY_LOCK_RELEASE_FAILED', 'Deploy lock could not be released', { cause: error });
        }
      }
    }

    if (actionError) throw actionError;
    return output;
  }

  async function runRepair({ actor, action, params, confirmationId }) {
    const snapshot = await adapters.repair.snapshot(snapshotParams(params), { actor, action });
    const snapshotReference = extractSnapshotReference(snapshot);

    // This audit write is deliberately before repair.execute. If proof cannot
    // be recorded durably, the destructive operation is never invoked.
    await writeRequiredAudit({
      event: 'repair.snapshot_recorded',
      actorEmail: actor.email,
      params: { confirmationId, repair: params.repair || params.name || null },
      result: { snapshotReference },
    });

    const result = await adapters.repair.execute({
      ...snapshotParams(params),
      snapshotReference,
    }, { actor, action });
    return { snapshotReference, adapterResult: result };
  }

  async function runAction(context) {
    const { policy, params } = context;
    if (policy.deployLike) return runDeployLike(context);
    if (policy.snapshotRequired) return runRepair(context);
    const [group, method] = policy.adapter.split('.');
    return adapters[group][method](snapshotParams(params), {
      actor: context.actor,
      action: context.action,
      confirmationId: context.confirmationId,
    });
  }

  async function execute({ actor, action, confirmationId, confirmationText } = {}) {
    let normalized;
    let policy;
    let params;
    let mutationStarted = false;
    try {
      ({ actor: normalized, policy } = authorize(actor, action));
      const verdict = await confirmations.verify({
        actorEmail: normalized.email,
        action,
        confirmationId,
        confirmationText,
      });
      if (!verdict.ok) {
        const rejection = new PhaseBError(verdict.code, verdict.reason);
        await writeRequiredAudit({
          event: 'confirm.rejected',
          actorEmail: normalized.email,
          params: { action, confirmationId, errorCode: verdict.code },
          confirmationText,
          error: verdict.reason,
        });
        return failure(action, rejection);
      }

      params = validateMutationParams(action, verdict.params);
      const key = idempotencyKey(policy, params);
      await writeRequiredAudit({
        event: 'confirm.accepted',
        actorEmail: normalized.email,
        params: { action, confirmationId },
        confirmationText,
      });

      if (key) {
        const prior = await idempotency.get({ actorEmail: normalized.email, action, key });
        if (prior) {
          await writeRequiredAudit({
            event: `${action}.idempotent_replay`,
            actorEmail: normalized.email,
            params: { confirmationId, idempotencyKey: key },
            result: prior.result,
          });
          return clean({ ...prior, replayed: true });
        }
      }

      await writeRequiredAudit({
        event: `${action}.started`,
        actorEmail: normalized.email,
        params: { confirmationId, params },
      });
      mutationStarted = true;

      const adapterResult = await runAction({
        actor: normalized,
        action,
        policy,
        params,
        confirmationId,
      });
      const response = clean({
        ok: true,
        action,
        status: 'succeeded',
        replayed: false,
        result: adapterResult == null ? { accepted: true } : adapterResult,
      });

      await writeRequiredAudit({
        event: `${action}.succeeded`,
        actorEmail: normalized.email,
        params: { confirmationId, idempotencyKey: key },
        result: response.result,
      });
      if (key) {
        await idempotency.put(
          { actorEmail: normalized.email, action, key },
          response
        );
      }
      return response;
    } catch (error) {
      const safeError = asPhaseBError(error, 'ADAPTER_FAILURE');
      const auditProblem = await auditFailure(action, normalized && normalized.email, safeError, {
        confirmationId,
        params,
        mutationStarted,
      });
      return auditProblem || failure(action, safeError, mutationStarted ? { mutationStarted: true } : {});
    }
  }

  return { requestConfirmation, execute };
}

module.exports = {
  createPhaseBOrchestrator,
  SHA_RE,
  IDEMPOTENCY_KEY_RE,
  SAFE_REFERENCE_RE,
  normalizeSha,
};
