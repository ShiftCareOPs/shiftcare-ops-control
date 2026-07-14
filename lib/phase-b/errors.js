'use strict';

class PhaseBError extends Error {
  constructor(code, message, { retryable = false, details = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PhaseBError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

function asPhaseBError(error, fallbackCode = 'ACTION_FAILED') {
  if (error instanceof PhaseBError) return error;
  return new PhaseBError(
    fallbackCode,
    error && error.message ? error.message : 'The action failed',
    { cause: error }
  );
}

module.exports = { PhaseBError, asPhaseBError };
