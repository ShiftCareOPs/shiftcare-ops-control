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
  const { session, messages } = await api(`/api/sessions/${encodeURIComponent(id)}/messages`);
  currentSession = session;
  els.title.textContent = session.title;
  renderSessionList();
  els.thread.innerHTML = '';
  streamingEl = null;
  for (const m of messages) appendMessage(m.role, m.content);
  connectStream(session.id);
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
    if (!streamingEl) {
      streamingEl = appendMessage('assistant', '');
      streamingEl.classList.add('streaming');
    }
    streamingEl.appendChild(document.createTextNode(ev.text));
  } else if (ev.type === 'tool') {
    appendToolLine(ev.tool, ev.summary);
  } else if (ev.type === 'assistant_message') {
    // Replace the streamed bubble with the final text (they should match,
    // but the persisted content is canonical).
    if (streamingEl) { streamingEl.remove(); streamingEl = null; }
    appendMessage('assistant', ev.content);
  } else if (ev.type === 'user_message') {
    // Another allowlisted user (or another tab) sent a message in this session.
    appendMessage('user', ev.content);
  } else if (ev.type === 'error') {
    appendErrorLine(ev.message);
  } else if (ev.type === 'done') {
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
  scrollToBottom();
  try {
    await api('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ sessionId: currentSession.id, text }),
    });
  } catch (err) {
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
