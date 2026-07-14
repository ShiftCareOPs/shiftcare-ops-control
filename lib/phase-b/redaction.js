'use strict';

const SENSITIVE_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:credential|password|private.?key|secret|token)$/i;

const VALUE_PATTERNS = Object.freeze([
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bghp_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
]);

function redactString(text, suppliedRedactor) {
  let clean = String(text);
  if (typeof suppliedRedactor === 'function') clean = suppliedRedactor(clean);
  for (const pattern of VALUE_PATTERNS) clean = clean.replace(pattern, '[redacted]');
  clean = clean.replace(/\b(postgres(?:ql)?:\/\/[^:/@\s]+):([^@\s]+)@/gi, '$1:[redacted]@');
  return clean;
}

function redactValue(value, suppliedRedactor, seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value, suppliedRedactor);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[redacted:circular]';

  seen.add(value);
  if (Array.isArray(value)) {
    const output = value.map(item => redactValue(item, suppliedRedactor, seen));
    seen.delete(value);
    return output;
  }

  const output = {};
  const sensitiveSelector = ['key', 'name'].some(selector =>
    typeof value[selector] === 'string' && SENSITIVE_KEY.test(value[selector])
  );
  for (const [key, item] of Object.entries(value)) {
    output[key] = SENSITIVE_KEY.test(key) || (sensitiveSelector && key === 'value')
      ? '[redacted]'
      : redactValue(item, suppliedRedactor, seen);
  }
  seen.delete(value);
  return output;
}

module.exports = { redactString, redactValue, SENSITIVE_KEY, VALUE_PATTERNS };
