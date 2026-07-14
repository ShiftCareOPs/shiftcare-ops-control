/**
 * Audit writer: one redacted, size-capped, append-only row per agent tool
 * execution and per admin action. Callers treat a failed audit write as a
 * failed action (fail closed) — an unaudited mutation must not look like it
 * succeeded, and an unaudited tool result must not reach the model.
 */

'use strict';

const MAX_TEXT = 4000;   // result / error / confirmation text cap per row
const MAX_PARAMS = 8000; // serialized params cap

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max - 20) + ` …[+${s.length - max} chars]` : s;
}

function createAuditLog({ store, redact }) {
  const scrub = typeof redact === 'function' ? redact : (t) => t;

  /** Redact params through their JSON form so nested strings are covered. */
  function redactParams(params) {
    if (params == null) return null;
    let json;
    try {
      json = JSON.stringify(params);
    } catch {
      return { unserializable: true };
    }
    // Redact before clipping. Clipping first can split an exact secret at the
    // boundary and leave an otherwise-matchable fragment in the audit row.
    const clean = clip(scrub(json), MAX_PARAMS);
    try {
      return JSON.parse(clean);
    } catch {
      // redaction or clipping broke the JSON — keep the safe text form
      return { redacted_text: clean };
    }
  }

  return {
    /**
     * record({actorEmail, action, params, confirmationText, result, error})
     * Throws if the store write fails — callers decide what that fails.
     */
    async record({ actorEmail, action, params, confirmationText, result, error }) {
      return store.addAudit({
        actorEmail: String(actorEmail || 'unknown').toLowerCase(),
        action: String(action || 'unknown'),
        params: redactParams(params),
        confirmationText: confirmationText == null ? null : clip(scrub(String(confirmationText)), MAX_TEXT),
        result: result == null ? null : clip(scrub(String(result)), MAX_TEXT),
        error: error == null ? null : clip(scrub(String(error)), MAX_TEXT),
      });
    },
  };
}

module.exports = { createAuditLog, clip, MAX_TEXT, MAX_PARAMS };
