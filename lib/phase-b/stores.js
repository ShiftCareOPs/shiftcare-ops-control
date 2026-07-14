'use strict';

const { snapshotParams } = require('./policy');

const DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function createMemoryDeploymentEvidenceStore({ now = Date.now } = {}) {
  const evidenceByTarget = new Map();

  return {
    async recordStagingSuccess(evidence) {
      const row = {
        ...snapshotParams(evidence),
        environment: 'staging',
        recordedAt: new Date(now()).toISOString(),
      };
      evidenceByTarget.set(String(row.targetSha).toLowerCase(), row);
      return { ...row };
    },

    async findStagingSuccess({ targetSha, maxAgeMs = DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS }) {
      const row = evidenceByTarget.get(String(targetSha || '').toLowerCase());
      if (!row) return null;
      if (now() - new Date(row.recordedAt).getTime() > maxAgeMs) return null;
      return { ...row };
    },
  };
}

function createMemoryIdempotencyStore() {
  const entries = new Map();
  const entryKey = ({ actorEmail, action, key }) => `${actorEmail}\n${action}\n${key}`;

  return {
    async get(scope) {
      const value = entries.get(entryKey(scope));
      return value ? snapshotParams(value) : null;
    },
    async put(scope, value) {
      const mapKey = entryKey(scope);
      if (!entries.has(mapKey)) entries.set(mapKey, snapshotParams(value));
      return snapshotParams(entries.get(mapKey));
    },
  };
}

function createPostgresDeploymentEvidenceStore({ pool }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('Postgres pool is required');
  return {
    async recordStagingSuccess(evidence) {
      const value = snapshotParams(evidence);
      const { rows } = await pool.query(
        `INSERT INTO oa_deployment_evidence
           (environment, action, target_sha, source_sha, actor_email, result_reference)
         VALUES ('staging', $1, $2, $3, $4, $5)
         RETURNING action, environment, target_sha AS "targetSha",
                   source_sha AS "sourceSha", actor_email AS "actorEmail",
                   result_reference AS "resultReference", recorded_at AS "recordedAt"`,
        [value.action, value.targetSha, value.sourceSha, value.actorEmail, value.resultReference]
      );
      return rows[0];
    },

    async findStagingSuccess({ targetSha, maxAgeMs = DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS }) {
      const { rows } = await pool.query(
        `SELECT action, environment, target_sha AS "targetSha",
                source_sha AS "sourceSha", actor_email AS "actorEmail",
                result_reference AS "resultReference", recorded_at AS "recordedAt"
           FROM oa_deployment_evidence
          WHERE environment = 'staging'
            AND target_sha = $1
            AND recorded_at >= now() - ($2 || ' milliseconds')::interval
          ORDER BY recorded_at DESC
          LIMIT 1`,
        [String(targetSha).toLowerCase(), String(maxAgeMs)]
      );
      return rows[0] || null;
    },
  };
}

function createPostgresIdempotencyStore({ pool }) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('Postgres pool is required');
  return {
    async get({ actorEmail, action, key }) {
      const { rows } = await pool.query(
        `SELECT response
           FROM oa_mutation_idempotency
          WHERE actor_email = $1 AND action = $2 AND idempotency_key = $3`,
        [actorEmail, action, key]
      );
      return rows[0] ? rows[0].response : null;
    },

    async put({ actorEmail, action, key }, value) {
      await pool.query(
        `INSERT INTO oa_mutation_idempotency (actor_email, action, idempotency_key, response)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (actor_email, action, idempotency_key) DO NOTHING`,
        [actorEmail, action, key, JSON.stringify(snapshotParams(value))]
      );
      return this.get({ actorEmail, action, key });
    },
  };
}

module.exports = {
  createMemoryDeploymentEvidenceStore,
  createMemoryIdempotencyStore,
  createPostgresDeploymentEvidenceStore,
  createPostgresIdempotencyStore,
  DEFAULT_STAGING_EVIDENCE_MAX_AGE_MS,
};
