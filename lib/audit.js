/**
 * Audit helpers: turn a tool call into a short human-readable summary for
 * oa_audit rows and "[tool] ..." stream notices.
 */

'use strict';

const MAX_SUMMARY_LENGTH = 500;

function summarizeToolInput(tool, input) {
  let s;
  if (input && typeof input === 'object') {
    if (typeof input.command === 'string') {
      s = input.command;
    } else if (typeof input.file_path === 'string') {
      s = input.file_path + (typeof input.content === 'string' ? ` (${input.content.length} chars)` : '');
    } else if (typeof input.pattern === 'string') {
      s = input.pattern + (input.path ? ` in ${input.path}` : '');
    } else if (typeof input.url === 'string') {
      s = input.url;
    } else {
      try { s = JSON.stringify(input); } catch { s = String(input); }
    }
  } else {
    s = input == null ? '' : String(input);
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > MAX_SUMMARY_LENGTH) s = s.slice(0, MAX_SUMMARY_LENGTH - 3) + '...';
  return s;
}

module.exports = { summarizeToolInput, MAX_SUMMARY_LENGTH };
