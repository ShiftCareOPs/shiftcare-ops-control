/**
 * SELECT-only SQL guard for the warehouse query tool.
 *
 * Defence-in-depth layer 1 of 3 (2: the DATABASE_RO_URL role is read-only;
 * 3: the session sets default_transaction_read_only=on). The lexer is
 * Postgres-faithful — proven in the Phase-2 command policy — because a naive
 * literal stripper misaligns on E'\'' strings and dollar quoting, letting
 * `SELECT E'\''; DROP ...` smuggle a write inside a phantom string.
 */

'use strict';

const SQL_STARTERS = /^(select|with|show|explain|table|values)\b/;

const SQL_WRITE_WORDS = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|merge|call|do|into|vacuum|reindex|cluster|refresh|lock|import|execute|set|reset|listen|notify|unlisten|prepare|deallocate|declare|fetch|move|checkpoint|discard|load|security|analyze|analyse|comment)\b/;

// SELECT can still call volatile or privileged functions. The warehouse role
// must independently have EXECUTE revoked where appropriate; this deny-list
// blocks the dangerous built-ins and common extension escape hatches before
// they reach Postgres.
const SQL_DANGEROUS_FUNCTIONS = /\b(pg_(?:(?:advisory_(?:xact_)?lock(?:_shared)?|advisory_unlock(?:_all|_shared)?)|cancel_backend|terminate_backend|reload_conf|rotate_logfile|create_restore_point|switch_wal|wal_replay_(?:pause|resume)|notify|sleep|read_file|read_binary_file|ls_dir|stat_file)|set_config|lo_(?:import|export)|dblink(?:_exec)?|nextval|setval)\s*\(/;

/**
 * Strip string literals / quoted identifiers / comments so keyword checks run
 * against real code only. Handles '...' ('' doubling), E'...' (backslash
 * escapes), "..." identifiers, $tag$...$tag$ dollar quoting, -- comments and
 * nested block comments. Returns null if anything is unterminated (callers
 * fail closed).
 */
function stripSqlLiterals(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const prev = i > 0 ? sql[i - 1] : '';
    // line comment
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    // block comment (nested per SQL standard / Postgres)
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue; }
        i++;
      }
      if (depth > 0) return null;
      out += ' ';
      continue;
    }
    // E'...' string (backslash escapes active)
    if ((c === 'e' || c === 'E') && sql[i + 1] === "'" && !/[a-z0-9_]/i.test(prev)) {
      i += 2;
      for (;;) {
        if (i >= n) return null;
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; } // '' doubling
          i++; break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    // standard '...' string ('' doubling only — backslash is literal)
    if (c === "'") {
      i++;
      for (;;) {
        if (i >= n) return null;
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    // "quoted identifier" ("" doubling)
    if (c === '"') {
      i++;
      for (;;) {
        if (i >= n) return null;
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++; break;
        }
        i++;
      }
      out += ' ';
      continue;
    }
    // $tag$ ... $tag$ dollar quoting
    if (c === '$') {
      const m = /^\$([a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const closer = m[0];
        const end = sql.indexOf(closer, i + closer.length);
        if (end === -1) return null;
        i = end + closer.length;
        out += ' ';
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Validate one read-only statement. Returns { ok } or { ok:false, reason }.
 * Exactly one statement, must start with SELECT/WITH/SHOW/EXPLAIN/TABLE/VALUES,
 * and must contain no write/DDL/session keywords anywhere. Any doubt → reject.
 */
function checkReadOnlySql(sql) {
  const raw = String(sql || '').trim();
  if (!raw) return { ok: false, reason: 'empty SQL' };
  const stripped = stripSqlLiterals(raw);
  if (stripped === null) return { ok: false, reason: 'unterminated string/comment/quote' };
  const code = stripped.toLowerCase();
  const statements = code.split(';').map(s => s.trim()).filter(Boolean);
  if (statements.length === 0) return { ok: false, reason: 'no recognizable statement' };
  if (statements.length > 1) return { ok: false, reason: 'multiple statements — send one at a time' };
  const st = statements[0];
  if (!SQL_STARTERS.test(st)) return { ok: false, reason: 'only SELECT / WITH / SHOW / EXPLAIN / TABLE / VALUES are allowed' };
  const writeHit = st.match(SQL_WRITE_WORDS);
  if (writeHit) return { ok: false, reason: `write/DDL keyword not allowed: ${writeHit[0].toUpperCase()}` };
  const functionHit = st.match(SQL_DANGEROUS_FUNCTIONS);
  if (functionHit) return { ok: false, reason: `dangerous/side-effecting function not allowed: ${functionHit[0].replace(/\s*\($/, '')}` };
  return { ok: true };
}

module.exports = {
  stripSqlLiterals,
  checkReadOnlySql,
  SQL_STARTERS,
  SQL_WRITE_WORDS,
  SQL_DANGEROUS_FUNCTIONS,
};
