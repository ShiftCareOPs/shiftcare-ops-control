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

const MAX_COMMAND_TEXT_LENGTH = 10_000;

/**
 * Full (untruncated-within-reason) command text for approval cards — the
 * human must see exactly what they are approving, not a 500-char summary.
 */
function fullCommandText(tool, input) {
  let s;
  if (tool === 'Bash' && input && typeof input.command === 'string') {
    s = input.command;
  } else if (tool === 'Write' && input && typeof input.file_path === 'string') {
    const body = typeof input.content === 'string' ? input.content : '';
    s = `Write ${input.file_path}\n---\n${body}`;
  } else {
    try { s = `${tool} ${JSON.stringify(input, null, 2)}`; } catch { s = `${tool} ${String(input)}`; }
  }
  if (s.length > MAX_COMMAND_TEXT_LENGTH) {
    s = s.slice(0, MAX_COMMAND_TEXT_LENGTH) + `\n… [truncated, ${s.length} chars total]`;
  }
  return s;
}

module.exports = { summarizeToolInput, fullCommandText, MAX_SUMMARY_LENGTH, MAX_COMMAND_TEXT_LENGTH };
