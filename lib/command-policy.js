/**
 * Command policy — THE security boundary for Phase-2 write powers.
 *
 *   classify(toolName, input)           -> 'allow' | 'approve' | 'deny'
 *   classifyWithReason(toolName, input) -> { decision, reason }
 *
 * Philosophy: fail CLOSED to 'approve' (a human sees it), never to 'allow'.
 * 'deny' is reserved for the two hard lines: touching another Railway
 * project, and Railway SSH-key management.
 *
 * Pure module: no I/O, no env reads at call time (project id is injectable
 * for tests via classifyWithReason's opts).
 */

'use strict';

// Railway project this agent is allowed to manage. The live project id is
// c0ab8727-…; we prefix-match so both the short and full form pass.
const ALLOWED_RAILWAY_PROJECT_PREFIX = 'c0ab8727';

// Tools that never touch anything mutable.
const READONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebFetch']);

// Plain read-only executables (no argument inspection needed beyond the
// global redirection check). Deliberately excludes env/printenv/set — they
// dump every secret in the environment.
const READ_CMDS = new Set([
  'ls', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'sort',
  'uniq', 'cut', 'tr', 'echo', 'printf', 'pwd', 'date', 'which', 'file',
  'stat', 'du', 'df', 'md5sum', 'sha1sum', 'sha256sum', 'base64', 'jq',
  'diff', 'comm', 'column', 'basename', 'dirname', 'realpath', 'readlink',
  'seq', 'sleep', 'true', 'false', 'test', '[', 'type', 'hostname', 'uname',
  'whoami', 'id', 'uptime', 'ps',
]);

// git subcommands that only read (or only touch local tracking state).
const GIT_READ_SUBS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-remote',
  'blame', 'describe', 'shortlog', 'reflog', 'fetch', 'grep', 'cat-file',
  'ls-tree', 'show-ref', 'var', 'version', '--version',
]);

// SQL statements that may start a SELECT-only script.
const SQL_STARTERS = /^(select|with|show|explain|table|values)\b/;
// Words that make SQL a write no matter where they appear (post-strip).
const SQL_WRITE_WORDS = /\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|merge|call|do|into|vacuum|reindex|cluster|refresh|lock|import|execute)\b/;

// Node script fragments that imply fs writes / process spawning / mutation.
const NODE_MUTATION = /\b(child_process|execSync|execFileSync|spawnSync|spawn|fork|writeFile|writeFileSync|appendFile|createWriteStream|unlink|rmSync|rmdirSync|rmdir|mkdirSync|mkdir|renameSync|rename|chmodSync|chmod|chownSync|chown|truncateSync|copyFileSync|copyFile|symlinkSync|symlink|linkSync|process\.kill|worker_threads)\b/;
const NODE_HTTP_MUTATION = /\bmethod\s*[:=]\s*['"`](post|put|patch|delete)/i;

function allow(reason) { return { decision: 'allow', reason }; }
function approve(reason) { return { decision: 'approve', reason }; }
function deny(reason) { return { decision: 'deny', reason }; }

/** Worst-of combiner: deny > approve > allow. */
function worst(results) {
  let out = allow('read-only');
  for (const r of results) {
    if (r.decision === 'deny') return r;
    if (r.decision === 'approve') out = r;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shell text helpers (quote-aware)
// ---------------------------------------------------------------------------

/**
 * Split a shell command into top-level segments on ; && || | & and newlines,
 * respecting single/double quotes. Also extracts $(...)/`...`/<(...) bodies
 * as their own segments (they execute too). Returns { segments, parseOk }.
 * parseOk=false on unterminated quotes — callers fail closed.
 */
function splitShellSegments(command) {
  const segments = [];
  let buf = '';
  let i = 0;
  const n = command.length;
  let q = null; // null | "'" | '"'

  const push = () => { if (buf.trim()) segments.push(buf.trim()); buf = ''; };

  while (i < n) {
    const c = command[i];
    if (q === "'") {
      if (c === "'") q = null; else buf += c === '\n' ? ' ' : c;
      if (c !== "'") { i++; continue; }
      buf += c; i++; continue;
    }
    if (q === '"') {
      if (c === '\\' && i + 1 < n) { buf += c + command[i + 1]; i += 2; continue; }
      if (c === '"') { q = null; buf += c; i++; continue; }
      if (c === '$' && command[i + 1] === '(') {
        const sub = readParenBody(command, i + 1);
        if (!sub) return { segments, parseOk: false };
        for (const s of splitShellSegments(sub.body).segments) segments.push(s);
        buf += ' ';
        i = sub.end;
        continue;
      }
      if (c === '`') {
        const sub = readBacktickBody(command, i);
        if (!sub) return { segments, parseOk: false };
        for (const s of splitShellSegments(sub.body).segments) segments.push(s);
        buf += ' ';
        i = sub.end;
        continue;
      }
      buf += c; i++; continue;
    }
    // unquoted
    if (c === '\\' && i + 1 < n) { buf += c + command[i + 1]; i += 2; continue; }
    if (c === "'" || c === '"') { q = c; buf += c; i++; continue; }
    if (c === '$' && command[i + 1] === '(') {
      const sub = readParenBody(command, i + 1);
      if (!sub) return { segments, parseOk: false };
      for (const s of splitShellSegments(sub.body).segments) segments.push(s);
      buf += ' ';
      i = sub.end;
      continue;
    }
    if (c === '<' && command[i + 1] === '(') {
      const sub = readParenBody(command, i + 1);
      if (!sub) return { segments, parseOk: false };
      for (const s of splitShellSegments(sub.body).segments) segments.push(s);
      buf += ' ';
      i = sub.end;
      continue;
    }
    if (c === '`') {
      const sub = readBacktickBody(command, i);
      if (!sub) return { segments, parseOk: false };
      for (const s of splitShellSegments(sub.body).segments) segments.push(s);
      buf += ' ';
      i = sub.end;
      continue;
    }
    if (c === '&' && (command[i + 1] === '>' || command[i - 1] === '>')) {
      // part of a redirection (2>&1, >&2, &>file), not a separator
      buf += c; i++;
      continue;
    }
    if (c === ';' || c === '\n' || c === '&' || c === '|') {
      push();
      // swallow doubled operators (&&, ||)
      if ((c === '&' || c === '|') && command[i + 1] === c) i++;
      i++;
      continue;
    }
    buf += c; i++;
  }
  if (q !== null) return { segments, parseOk: false };
  push();
  return { segments, parseOk: true };
}

/** Read a (...) body starting at the '(' index; returns {body, end} or null. */
function readParenBody(s, openIdx) {
  let depth = 0;
  let q = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return { body: s.slice(openIdx + 1, i), end: i + 1 };
    }
  }
  return null;
}

/** Read a `...` body starting at the opening backtick; {body, end} or null. */
function readBacktickBody(s, openIdx) {
  for (let i = openIdx + 1; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '`') return { body: s.slice(openIdx + 1, i), end: i + 1 };
  }
  return null;
}

/**
 * Tokenize one segment into words, respecting quotes. Quoted content is
 * returned WITHOUT the surrounding quotes (so `-c "SELECT 1"` yields the SQL
 * as one token). Returns null on unterminated quote (fail closed upstream).
 */
function tokenize(segment) {
  const tokens = [];
  let buf = '';
  let started = false;
  let q = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (q === "'") {
      if (c === "'") { q = null; continue; }
      buf += c; continue;
    }
    if (q === '"') {
      if (c === '\\' && i + 1 < segment.length) {
        // POSIX: inside double quotes, backslash only escapes $ ` " \ — for
        // anything else it stays literal. Getting this right matters: the
        // SQL scanner must see E'\'' exactly as psql would.
        const nx = segment[i + 1];
        if (nx === '$' || nx === '`' || nx === '"' || nx === '\\') { buf += nx; i++; }
        else buf += c;
        continue;
      }
      if (c === '"') { q = null; continue; }
      buf += c; continue;
    }
    if (c === '\\' && i + 1 < segment.length) { buf += segment[i + 1]; i++; started = true; continue; }
    if (c === "'" || c === '"') { q = c; started = true; continue; }
    if (/\s/.test(c)) {
      if (started) { tokens.push(buf); buf = ''; started = false; }
      continue;
    }
    buf += c; started = true;
  }
  if (q !== null) return null;
  if (started) tokens.push(buf);
  return tokens;
}

/** A path is "scratch-safe" if relative without .. traversal, or under /tmp. */
function isScratchPath(p) {
  if (!p) return false;
  const clean = p.replace(/^["']|["']$/g, '');
  if (/(^|\/)\.\.(\/|$)/.test(clean)) return false;
  // Shell expansion could resolve anywhere — not provably scratch.
  if (clean.includes('$') || clean.includes('~') || clean.includes('`')) return false;
  if (clean.startsWith('/')) return clean.startsWith('/tmp/') || clean === '/tmp' || clean.startsWith('/dev/null');
  if (/^[A-Za-z]:[\\/]/.test(clean)) return false; // windows abs (defensive)
  return true;
}

/**
 * Find unquoted output redirections in a segment. Returns:
 *   { targets: [paths...], parseOk }
 * Ignores fd duplication (2>&1, >&2) and /dev/null sinks.
 */
function findRedirectTargets(segment) {
  const targets = [];
  let q = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (q) {
      if (c === '\\' && q === '"') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '>' || (c === '&' && segment[i + 1] === '>')) {
      let j = i;
      if (c === '&') j++;           // &> form
      if (segment[j + 1] === '>') j++; // >> form
      let k = j + 1;
      if (segment[k] === '&') { i = k; continue; } // fd dup: >&2, 2>&1
      while (k < segment.length && /\s/.test(segment[k])) k++;
      let t = '';
      let tq = null;
      while (k < segment.length) {
        const tc = segment[k];
        if (tq) { if (tc === tq) tq = null; else t += tc; k++; continue; }
        if (tc === "'" || tc === '"') { tq = tc; k++; continue; }
        if (/\s/.test(tc)) break;
        t += tc; k++;
      }
      if (t) targets.push(t);
      i = k - 1;
    }
  }
  return targets;
}

// ---------------------------------------------------------------------------
// SQL: SELECT-only checker (mini-lexer matching Postgres string/comment rules)
// ---------------------------------------------------------------------------

/**
 * Strip strings and comments from SQL the way Postgres lexes them:
 * '...' ('' doubling), E'...' (backslash escapes), "identifiers",
 * $tag$...$tag$ dollar quoting, -- line comments, nested block comments.
 * Returns the residual code text, or null if anything is unterminated
 * (callers fail closed). Getting E-strings and dollar quotes right matters:
 * a naive stripper misaligns on them and lets `SELECT E'\''; DROP ...`
 * smuggle a write inside a phantom string.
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

/** True iff the SQL text is provably SELECT-only. Any doubt → false. */
function sqlIsSelectOnly(sql) {
  const stripped = stripSqlLiterals(String(sql || ''));
  if (stripped === null) return false; // unterminated construct
  const code = stripped.toLowerCase();
  if (SQL_WRITE_WORDS.test(code)) return false;
  const statements = code.split(';').map(s => s.trim()).filter(Boolean);
  if (statements.length === 0) return false; // nothing recognizable
  for (const st of statements) {
    if (SQL_STARTERS.test(st)) continue;
    if (/^\\d/.test(st) || /^\\l\b/.test(st)) continue; // psql describe/list meta
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Per-command classifiers
// ---------------------------------------------------------------------------

function classifyRailway(tokens, projectPrefix) {
  // Hard line 1: another Railway project.
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    let val = null;
    if (t === '--project' || t === '-p') val = tokens[i + 1];
    else if (t.startsWith('--project=')) val = t.slice('--project='.length);
    if (val != null) {
      const v = String(val).toLowerCase();
      if (!v.startsWith(projectPrefix.toLowerCase())) {
        return deny(`railway --project ${val} targets a different Railway project (only ${projectPrefix}* is permitted)`);
      }
    }
  }

  const args = tokens.slice(1).filter(t => !t.startsWith('-'));
  const sub = (args[0] || '').toLowerCase();

  // Hard line 2: SSH key management.
  if (sub === 'ssh') {
    const next = (args[1] || '').toLowerCase();
    if (next.startsWith('key')) return deny('railway ssh key management is forbidden');
    return approve('railway ssh executes commands in a live container');
  }

  if (sub === 'logs' || sub === 'status' || sub === 'whoami') {
    return allow(`railway ${sub} is read-only`);
  }
  if (sub === 'variables' || sub === 'variable') {
    if (tokens.some(t => t === '--set' || t.startsWith('--set='))) {
      return approve('railway variables --set changes service configuration');
    }
    return allow('railway variables (read) is read-only');
  }
  if (sub === 'deployment' || sub === 'deployments') {
    const next = (args[1] || 'list').toLowerCase();
    if (next === 'list') return allow('railway deployment list is read-only');
    return approve(`railway ${sub} ${next} mutates deployments`);
  }
  if (sub === '' && tokens.some(t => t === '--version' || t === '-V')) {
    return allow('railway --version is read-only');
  }
  // up/redeploy/down/restart/domain/add/link/unlink/service/environment/run/
  // volume/scale/init/login/… and anything unrecognized → human approval.
  return approve(`railway ${sub || '(bare)'} can change production — requires approval`);
}

function classifyPsql(tokens) {
  const sqls = [];
  let hasFileOrStdin = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '-c' || t === '--command') { sqls.push(tokens[i + 1] || ''); i++; }
    else if (t.startsWith('--command=')) sqls.push(t.slice('--command='.length));
    else if (t === '-f' || t === '--file' || t.startsWith('--file=')) hasFileOrStdin = true;
  }
  if (hasFileOrStdin) return approve('psql -f runs SQL from a file we cannot inspect');
  if (sqls.length === 0) return approve('psql without inline -c SQL (interactive or piped input)');
  for (const sql of sqls) {
    if (!sqlIsSelectOnly(sql)) return approve('SQL is not provably SELECT-only');
  }
  return allow('psql with SELECT-only SQL');
}

function classifyCurl(tokens) {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    const tl = t.toLowerCase();
    if (t === '-X' || tl === '--request') {
      const method = String(tokens[i + 1] || '').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') return approve(`curl -X ${method} is a mutating request`);
      i++;
      continue;
    }
    if (tl.startsWith('--request=')) {
      const method = tl.slice('--request='.length).toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') return approve(`curl --request=${method} is a mutating request`);
      continue;
    }
    if (t === '-d' || tl.startsWith('--data') || t === '-F' || tl === '--form' || tl.startsWith('--form=') ||
        tl === '--json' || tl.startsWith('--json=') || t === '-T' || tl === '--upload-file' || tl.startsWith('--upload-file=')) {
      return approve('curl with a request body is a mutating request');
    }
    if (t === '-o' || tl === '--output') {
      if (!isScratchPath(tokens[i + 1])) return approve(`curl -o writes outside the scratch dir (${tokens[i + 1]})`);
      i++;
    }
  }
  return allow('curl GET without body');
}

function classifyGit(tokens) {
  const args = tokens.slice(1).filter(t => !t.startsWith('-') || t === '--version');
  const sub = (args[0] || '').toLowerCase();
  if (sub === 'push') return approve('git push publishes commits');
  if (sub === 'branch') {
    if (tokens.some(t => ['-d', '-D', '-m', '-M', '--delete', '--move', '--copy'].includes(t))) {
      return approve('git branch with a mutating flag');
    }
    return allow('git branch (list) is read-only');
  }
  if (sub === 'remote') {
    const next = (args[1] || '').toLowerCase();
    if (!next || next === 'show' || next === 'get-url' || tokens.includes('-v')) return allow('git remote (read) is read-only');
    return approve(`git remote ${next} changes remotes`);
  }
  if (sub === 'tag') {
    const rest = tokens.slice(2).filter(t => !t.startsWith('-'));
    if (rest.length === 0 && !tokens.some(t => t === '-d' || t === '-D' || t === '--delete')) return allow('git tag (list) is read-only');
    return approve('git tag creating/deleting a tag');
  }
  if (sub === 'stash') {
    const next = (args[1] || '').toLowerCase();
    if (next === 'list' || next === 'show') return allow('git stash list/show is read-only');
    return approve('git stash mutates the working tree');
  }
  if (sub === 'config') {
    if (tokens.some(t => t === '--get' || t === '--list' || t === '-l' || t.startsWith('--get-'))) {
      return allow('git config read');
    }
    return approve('git config write');
  }
  if (GIT_READ_SUBS.has(sub)) return allow(`git ${sub} is read-only`);
  return approve(`git ${sub || '(bare)'} mutates repository state`);
}

const NODE_REQUIRE_ALLOWLIST = new Set(['pg', 'url', 'util', 'path', 'crypto', 'querystring', 'assert']);

function classifyNodeScript(script) {
  const s = String(script || '');
  if (NODE_MUTATION.test(s)) return approve('node -e script uses fs-write / child_process APIs');
  if (NODE_HTTP_MUTATION.test(s)) return approve('node -e script issues a mutating HTTP request');
  for (const r of s.match(/\brequire\s*\(\s*['"`][^'"`]*['"`]\s*\)/g) || []) {
    const mod = /['"`]([^'"`]*)['"`]/.exec(r)[1];
    if (!NODE_REQUIRE_ALLOWLIST.has(mod)) return approve(`node -e requires '${mod}' (outside the read allowlist)`);
  }
  if (/\brequire\s*\(\s*[^'"`)\s]/.test(s) || /\bimport\s*\(/.test(s)) {
    return approve('node -e uses dynamic require/import we cannot inspect');
  }
  // Any embedded SQL-looking string literal must be SELECT-only.
  const literals = s.match(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || [];
  for (const raw of literals) {
    const inner = raw.slice(1, -1);
    if (/\b(select|insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|merge)\b/i.test(inner)) {
      if (!sqlIsSelectOnly(inner)) return approve('node -e embeds SQL that is not provably SELECT-only');
    }
  }
  return allow('node -e read-only script');
}

function classifyNode(tokens) {
  const flags = tokens.slice(1);
  if (flags.length === 1 && (flags[0] === '--version' || flags[0] === '-v')) return allow('node --version');
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '-e' || flags[i] === '--eval' || flags[i] === '-p' || flags[i] === '--print') {
      return classifyNodeScript(flags[i + 1] || '');
    }
    if (flags[i].startsWith('--eval=')) return classifyNodeScript(flags[i].slice('--eval='.length));
  }
  return approve('node running a script file we cannot inspect');
}

function classifyPathCmd(cmd, tokens) {
  const paths = tokens.slice(1).filter(t => !t.startsWith('-'));
  if (paths.length > 0 && paths.every(isScratchPath)) {
    return allow(`${cmd} confined to scratch-relative paths`);
  }
  return approve(`${cmd} touches paths outside the scratch dir`);
}

function classifyFind(tokens, projectPrefix) {
  // Where does the walk start? Matches under a scratch start path are
  // themselves scratch files; matches under / or $VAR are not.
  const startPaths = [];
  let i = 1;
  for (; i < tokens.length && !tokens[i].startsWith('-') && tokens[i] !== '!' && tokens[i] !== '('; i++) {
    startPaths.push(tokens[i]);
  }
  const startsScratch = startPaths.length === 0 || startPaths.every(isScratchPath); // bare find = cwd (scratch)

  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '-delete') {
      if (!startsScratch) return approve('find -delete outside the scratch dir');
      continue; // deleting scratch files is scratch cleanup
    }
    if (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') {
      const sub = [];
      for (let j = i + 1; j < tokens.length && tokens[j] !== ';' && tokens[j] !== '+'; j++) {
        // {} expands to each match — stand in a path with the right scratchness
        sub.push(tokens[j] === '{}' ? (startsScratch ? 'found-file' : '/found/file') : tokens[j]);
      }
      const inner = classifySegmentTokens(sub, projectPrefix);
      if (inner.decision !== 'allow') return approve(`find -exec runs: ${sub.join(' ')}`);
    }
  }
  return allow('find (read-only or scratch-confined)');
}

function classifyNpm(tokens) {
  const sub = (tokens[1] || '').toLowerCase();
  if (['ls', 'list', 'view', 'info', 'outdated', 'ping', '--version', '-v', 'config'].includes(sub)) {
    if (sub === 'config' && tokens[2] !== 'get' && tokens[2] !== 'list') return approve('npm config write');
    return allow(`npm ${sub} is read-only`);
  }
  return approve(`npm ${sub || '(bare)'} can install/execute code`);
}

// ---------------------------------------------------------------------------
// Segment dispatch
// ---------------------------------------------------------------------------

/** Strip env-assignment prefixes and wrapper commands; return effective tokens. */
function effectiveTokens(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  const WRAPPERS = new Set(['command', 'exec', 'time', 'nohup', 'nice', 'stdbuf', 'timeout', 'xargs', 'env']);
  while (i < tokens.length) {
    const t = tokens[i].toLowerCase();
    if (WRAPPERS.has(t)) {
      i++;
      // skip the wrapper's own option flags and (for env) assignments
      while (i < tokens.length && (tokens[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function classifySegmentTokens(tokens, projectPrefix) {
  const eff = effectiveTokens(tokens);
  // Wrappers/assignments with no command left (e.g. bare `env`, which dumps
  // every secret) are NOT harmless — fail closed.
  if (eff.length === 0) {
    return tokens.length > 0 ? approve('no inspectable command after wrappers/assignments') : allow('empty segment');
  }
  const rawCmd = eff[0];
  const cmd = rawCmd.replace(/^.*\//, '').toLowerCase();

  if (cmd === 'sudo' || cmd === 'su') return approve('privilege escalation');
  if (cmd === 'railway') return classifyRailway(eff, projectPrefix);
  if (cmd === 'psql') return classifyPsql(eff);
  if (cmd === 'curl') return classifyCurl(eff);
  if (cmd === 'wget') {
    if (eff.some(t => /^--(post-data|post-file|method)/i.test(t))) return approve('wget with a mutating method/body');
    const o = eff.findIndex(t => t === '-O' || t === '--output-document');
    if (o !== -1 && !isScratchPath(eff[o + 1])) return approve('wget -O writes outside the scratch dir');
    return allow('wget GET download');
  }
  if (cmd === 'git') return classifyGit(eff);
  if (cmd === 'node' || cmd === 'nodejs') return classifyNode(eff);
  if (cmd === 'find') return classifyFind(eff, projectPrefix);
  if (cmd === 'npm') return classifyNpm(eff);
  if (['rm', 'mv', 'cp', 'mkdir', 'touch', 'rmdir', 'ln', 'chmod', 'chown', 'unzip', 'tar'].includes(cmd)) {
    return classifyPathCmd(cmd, eff);
  }
  if (cmd === 'bash' || cmd === 'sh' || cmd === 'zsh' || cmd === 'dash') {
    const ci = eff.findIndex(t => t === '-c');
    if (ci !== -1 && typeof eff[ci + 1] === 'string') {
      return classifyBashCommand(eff[ci + 1], projectPrefix); // recurse into the inner script
    }
    return approve('shell invocation we cannot inspect');
  }
  if (READ_CMDS.has(cmd)) return allow(`${cmd} is read-only`);
  return approve(`unrecognized command '${cmd}' — requires approval`); // fail closed
}

function classifyBashCommand(command, projectPrefix) {
  const text = String(command || '');
  if (!text.trim()) return approve('empty Bash command');

  const { segments, parseOk } = splitShellSegments(text);
  if (!parseOk) return approve('could not confidently parse the command (unterminated quoting)');

  const results = [];
  for (const seg of segments) {
    // Output redirection outside scratch → approval, wherever it appears.
    const targets = findRedirectTargets(seg);
    for (const t of targets) {
      if (!isScratchPath(t)) results.push(approve(`redirects output to ${t} (outside scratch)`));
    }
    const tokens = tokenize(seg);
    if (tokens === null) { results.push(approve('could not tokenize a command segment')); continue; }
    results.push(classifySegmentTokens(tokens, projectPrefix));
  }
  return worst(results);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function classifyWithReason(toolName, input, opts) {
  const projectPrefix = (opts && opts.railwayProjectPrefix) || ALLOWED_RAILWAY_PROJECT_PREFIX;
  if (READONLY_TOOLS.has(toolName)) return allow(`${toolName} is a read-only tool`);
  if (toolName === 'Bash') return classifyBashCommand(input && input.command, projectPrefix);
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    return approve(`${toolName} creates or modifies a file`);
  }
  return approve(`unrecognized tool '${toolName}' — requires approval`); // fail closed
}

function classify(toolName, input, opts) {
  return classifyWithReason(toolName, input, opts).decision;
}

module.exports = {
  classify,
  classifyWithReason,
  sqlIsSelectOnly,
  ALLOWED_RAILWAY_PROJECT_PREFIX,
  // exported for focused tests
  _internal: { splitShellSegments, tokenize, isScratchPath, findRedirectTargets, stripSqlLiterals },
};
