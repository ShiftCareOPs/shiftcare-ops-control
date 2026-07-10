/* ShiftCare Ops Agent console — plain JS, no build step. */

'use strict';

const els = {
  sessionList: document.getElementById('session-list'),
  newSession: document.getElementById('new-session'),
  thread: document.getElementById('thread'),
  emptyHint: document.getElementById('empty-hint'),
  composer: document.getElementById('composer'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  title: document.getElementById('session-title'),
  conn: document.getElementById('conn'),
  me: document.getElementById('me'),
};

let sessions = [];
let currentSession = null;
let eventSource = null;
let streamingEl = null; // assistant bubble currently receiving deltas

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (res.status === 401) { window.location.href = '/'; throw new Error('unauthenticated'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ---- sessions sidebar ----

async function loadSessions() {
  sessions = (await api('/api/sessions')).sessions;
  renderSessionList();
}

function renderSessionList() {
  els.sessionList.innerHTML = '';
  for (const s of sessions) {
    const div = document.createElement('div');
    div.className = 'session-item' + (currentSession && s.id === currentSession.id ? ' active' : '');
    div.textContent = s.title;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = s.created_by;
    div.appendChild(who);
    div.onclick = () => selectSession(s.id);
    els.sessionList.appendChild(div);
  }
}

async function selectSession(id) {
  const { session, messages, approvals, turnRunning } = await api(`/api/sessions/${encodeURIComponent(id)}/messages`);
  currentSession = session;
  els.title.textContent = session.title;
  renderSessionList();
  removeTicker();
  els.thread.innerHTML = '';
  streamingEl = null;
  // Interleave messages and approval cards chronologically.
  const items = [
    ...messages.map(m => ({ at: new Date(m.created_at).getTime(), kind: 'msg', m })),
    ...(approvals || []).map(a => ({ at: new Date(a.created_at).getTime(), kind: 'approval', a })),
  ].sort((x, y) => x.at - y.at);
  for (const it of items) {
    if (it.kind === 'msg') appendMessage(it.m.role, it.m.content);
    else appendApprovalCard({
      id: it.a.id, tool: it.a.tool, commandText: it.a.command_text,
      requestedBy: it.a.requested_by, status: it.a.status,
      decidedBy: it.a.decided_by, createdAt: it.a.created_at,
    });
  }
  connectStream(session.id);
  // Reload/reconnect mid-turn: the server knows a turn is in flight even
  // though we missed its earlier events — show the ticker from here on.
  els.send.disabled = !!turnRunning;
  if (turnRunning) {
    const pending = (approvals || []).some(a => a.status === 'pending');
    showTicker(pending ? 'waiting for approval…' : 'thinking…');
  }
  scrollToBottom();
}

els.newSession.onclick = async () => {
  const { session } = await api('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ title: `Session ${new Date().toISOString().slice(0, 16).replace('T', ' ')}` }),
  });
  await loadSessions();
  await selectSession(session.id);
  els.input.focus();
};

// ---- thread rendering ----

function appendMessage(role, content) {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = role === 'user' ? '> you' : '« agent';
  div.appendChild(tag);
  div.appendChild(document.createTextNode(content));
  els.thread.appendChild(div);
  return div;
}

function appendToolLine(tool, summary) {
  const div = document.createElement('div');
  div.className = 'tool-line';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = `[tool] ${tool}: `;
  div.appendChild(name);
  div.appendChild(document.createTextNode(summary || ''));
  els.thread.appendChild(div);
}

function appendErrorLine(message) {
  const div = document.createElement('div');
  div.className = 'error-line';
  div.textContent = `[error] ${message}`;
  els.thread.appendChild(div);
}

function scrollToBottom() {
  els.thread.scrollTop = els.thread.scrollHeight;
}

// ---- processing ticker ----
// Covers the silent gaps in a turn: before the first streamed output, between
// tool calls, and while parked on an approval. Removed on the 'done' event.

let ticker = null; // { el, statusEl, elapsedEl, toolEl, timer }

function showTicker(status) {
  if (!ticker) {
    const el = document.createElement('div');
    el.className = 'ticker';

    const row = document.createElement('div');
    row.className = 'ticker-row';
    const dots = document.createElement('span');
    dots.className = 'ticker-dots';
    for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));
    const statusEl = document.createElement('span');
    statusEl.className = 'ticker-status';
    const elapsedEl = document.createElement('span');
    elapsedEl.className = 'ticker-elapsed';
    elapsedEl.textContent = '0s';
    row.appendChild(dots);
    row.appendChild(statusEl);
    row.appendChild(elapsedEl);
    el.appendChild(row);

    const toolEl = document.createElement('div');
    toolEl.className = 'ticker-tool';
    toolEl.hidden = true;
    el.appendChild(toolEl);

    const startedAt = Date.now();
    const timer = setInterval(() => {
      elapsedEl.textContent = `${Math.floor((Date.now() - startedAt) / 1000)}s`;
    }, 1000);
    ticker = { el, statusEl, elapsedEl, toolEl, timer };
  }
  ticker.statusEl.textContent = status || ticker.statusEl.textContent || 'thinking…';
  ticker.el.hidden = false;
  els.thread.appendChild(ticker.el); // (re)appending keeps it below the latest content
}

function setTickerTool(text) {
  if (!ticker) return;
  ticker.toolEl.textContent = text || '';
  ticker.toolEl.hidden = !text;
}

// Deltas are streaming into the bubble — the ticker hides but keeps its clock,
// so it reappears with the right elapsed time if more tool calls follow.
function hideTicker() {
  if (ticker) ticker.el.hidden = true;
}

function removeTicker() {
  if (!ticker) return;
  clearInterval(ticker.timer);
  ticker.el.remove();
  ticker = null;
}

// ---- approval cards (Phase 2) ----

function fmtClock(iso) {
  const d = iso ? new Date(iso) : new Date();
  return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function appendApprovalCard(a) {
  const card = document.createElement('div');
  card.className = 'approval-card';
  card.dataset.approvalId = a.id;

  const head = document.createElement('div');
  head.className = 'approval-head';
  const title = document.createElement('span');
  title.textContent = `⚠ APPROVAL REQUIRED — ${a.tool}`;
  const meta = document.createElement('span');
  meta.className = 'approval-meta';
  meta.textContent = `requested by ${a.requestedBy || 'agent'} · ${fmtClock(a.createdAt)}`;
  head.appendChild(title);
  head.appendChild(meta);
  card.appendChild(head);

  const pre = document.createElement('pre');
  pre.textContent = a.commandText || '';
  card.appendChild(pre);

  const actions = document.createElement('div');
  actions.className = 'approval-actions';
  const btnApprove = document.createElement('button');
  btnApprove.className = 'btn-approve';
  btnApprove.textContent = 'Approve';
  const btnDeny = document.createElement('button');
  btnDeny.className = 'btn-deny';
  btnDeny.textContent = 'Deny';
  const state = document.createElement('span');
  state.className = 'approval-state';
  actions.appendChild(btnApprove);
  actions.appendChild(btnDeny);
  actions.appendChild(state);
  card.appendChild(actions);

  const decideFn = (verb) => async () => {
    btnApprove.disabled = btnDeny.disabled = true;
    try {
      await api(`/api/approvals/${encodeURIComponent(a.id)}/${verb}`, { method: 'POST' });
      // Final state is rendered by the approval_decided SSE event.
    } catch (err) {
      state.textContent = err.message;
      btnApprove.disabled = btnDeny.disabled = false;
    }
  };
  btnApprove.onclick = decideFn('approve');
  btnDeny.onclick = decideFn('deny');

  els.thread.appendChild(card);
  if (a.status && a.status !== 'pending') {
    setApprovalState(a.id, a.status, a.decidedBy);
  }
  return card;
}

function setApprovalState(id, status, decidedBy) {
  const card = els.thread.querySelector(`.approval-card[data-approval-id="${CSS.escape(id)}"]`);
  if (!card) return;
  card.classList.remove('approved', 'denied', 'expired');
  card.classList.add(status);
  const head = card.querySelector('.approval-head span');
  const state = card.querySelector('.approval-state');
  for (const b of card.querySelectorAll('.approval-actions button')) b.disabled = true;
  if (status === 'approved') {
    if (head) head.textContent = '✓ APPROVED';
    if (state) state.textContent = `approved by ${decidedBy || 'a reviewer'} · ${fmtClock()}`;
  } else if (status === 'denied') {
    if (head) head.textContent = '✕ DENIED';
    if (state) state.textContent = `denied by ${decidedBy || 'a reviewer'} · ${fmtClock()}`;
  } else if (status === 'expired') {
    if (head) head.textContent = '◌ EXPIRED';
    if (state) state.textContent = 'no decision before the timeout — auto-denied';
  }
}

// ---- SSE stream ----

function connectStream(sessionId) {
  if (eventSource) eventSource.close();
  eventSource = new EventSource(`/api/chat/stream?sessionId=${encodeURIComponent(sessionId)}`);
  eventSource.onopen = () => els.conn.classList.add('on');
  eventSource.onerror = () => els.conn.classList.remove('on');
  eventSource.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    handleStreamEvent(ev);
    scrollToBottom();
  };
}

// The user_message event also comes back to the sender over SSE; we already
// rendered it locally on send, so skip one matching echo.
let lastSentText = null;

function handleStreamEvent(ev) {
  if (ev.type === 'user_message' && ev.content === lastSentText) {
    lastSentText = null;
    return;
  }
  if (ev.type === 'delta') {
    hideTicker();
    setTickerTool('');
    if (!streamingEl) {
      streamingEl = appendMessage('assistant', '');
      streamingEl.classList.add('streaming');
    }
    streamingEl.appendChild(document.createTextNode(ev.text));
  } else if (ev.type === 'tool') {
    appendToolLine(ev.tool, ev.summary);
    showTicker('thinking…');
    setTickerTool(`running: ${ev.summary || ev.tool}`);
  } else if (ev.type === 'approval_required') {
    appendApprovalCard(ev.approval);
    showTicker('waiting for approval…');
    setTickerTool('');
  } else if (ev.type === 'approval_decided') {
    setApprovalState(ev.approval.id, ev.approval.status, ev.approval.decidedBy);
    showTicker('thinking…');
  } else if (ev.type === 'policy_deny') {
    appendErrorLine(`policy blocked ${ev.tool}: ${ev.reason}`);
    if (ticker) showTicker(); // keep it below the error line; turn continues
  } else if (ev.type === 'assistant_message') {
    // Replace the streamed bubble with the final text (they should match,
    // but the persisted content is canonical).
    if (streamingEl) { streamingEl.remove(); streamingEl = null; }
    appendMessage('assistant', ev.content);
  } else if (ev.type === 'user_message') {
    // Another allowlisted user (or another tab) sent a message in this session.
    appendMessage('user', ev.content);
    showTicker('thinking…');
    els.send.disabled = true;
  } else if (ev.type === 'error') {
    appendErrorLine(ev.message);
    if (ticker) showTicker(); // 'done' follows a terminal error and removes it
  } else if (ev.type === 'done') {
    removeTicker();
    if (streamingEl) { streamingEl.classList.remove('streaming'); streamingEl = null; }
    els.send.disabled = false;
  }
}

// ---- composer ----

els.composer.onsubmit = async (e) => {
  e.preventDefault();
  const text = els.input.value.trim();
  if (!text || !currentSession) return;
  lastSentText = text;
  els.input.value = '';
  els.send.disabled = true;
  appendMessage('user', text);
  showTicker('thinking…');
  scrollToBottom();
  try {
    await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: currentSession.id, text }),
    });
  } catch (err) {
    removeTicker();
    appendErrorLine(err.message);
    els.send.disabled = false;
  }
};

els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.composer.requestSubmit();
  }
});

// ---- DB status banner ----

async function refreshDbBanner() {
  try {
    const { db } = await api('/api/status');
    document.getElementById('db-banner').hidden = db !== 'down';
  } catch { /* transient; next poll updates the banner */ }
}

// ---- boot ----

(async function boot() {
  const me = await api('/api/me');
  els.me.textContent = me.email;
  await refreshDbBanner();
  setInterval(refreshDbBanner, 30_000);
  await loadSessions();
  if (sessions.length) await selectSession(sessions[0].id);
})().catch(err => console.error('boot failed:', err));
