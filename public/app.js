/* Chat console: sessions sidebar, SSE-streamed agent turns, quota chip. */

'use strict';

const { api, el, bootMe, renderQuota } = window.Ops;

const listNode = document.getElementById('session-list');
const threadNode = document.getElementById('thread');
const emptyHint = document.getElementById('empty-hint');
const titleNode = document.getElementById('session-title');
const connNode = document.getElementById('conn');
const inputNode = document.getElementById('input');
const sendBtn = document.getElementById('send');

let me = null;
let sessions = [];
let active = null;
let eventSource = null;
let streamingMsg = null;

function fmtWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function renderSessions() {
  listNode.textContent = '';
  for (const s of sessions) {
    const item = el('div', {
      class: 'session-item' + (active && s.id === active.id ? ' active' : ''),
      onclick: () => selectSession(s.id),
    }, s.title, el('span', { class: 'who' }, fmtWhen(s.last_message_at || s.created_at)));
    listNode.append(item);
  }
}

function addMsg(role, content) {
  if (emptyHint && emptyHint.isConnected) emptyHint.remove();
  const node = el('div', { class: `msg ${role}` },
    el('span', { class: 'tag' }, role === 'user' ? 'you' : 'agent'),
    document.createTextNode(content || ''));
  threadNode.append(node);
  threadNode.scrollTop = threadNode.scrollHeight;
  return node;
}

function addLine(cls, text) {
  if (emptyHint && emptyHint.isConnected) emptyHint.remove();
  threadNode.append(el('div', { class: cls }, text));
  threadNode.scrollTop = threadNode.scrollHeight;
}

function ensureStreamingMsg() {
  if (!streamingMsg) {
    streamingMsg = addMsg('assistant', '');
    streamingMsg.classList.add('streaming');
  }
  return streamingMsg;
}

function endStreaming(finalText) {
  if (streamingMsg) {
    streamingMsg.classList.remove('streaming');
    if (typeof finalText === 'string') {
      streamingMsg.childNodes[1].textContent = finalText;
    }
    streamingMsg = null;
  } else if (typeof finalText === 'string' && finalText) {
    addMsg('assistant', finalText);
  }
}

function connectStream(sessionId) {
  if (eventSource) { eventSource.close(); eventSource = null; }
  eventSource = new EventSource(`/api/chat/stream?sessionId=${encodeURIComponent(sessionId)}`);
  eventSource.onopen = () => connNode.classList.add('on');
  eventSource.onerror = () => connNode.classList.remove('on');
  eventSource.onmessage = (e) => {
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === 'delta') {
      const node = ensureStreamingMsg();
      node.childNodes[1].textContent += ev.text;
      threadNode.scrollTop = threadNode.scrollHeight;
    } else if (ev.type === 'tool') {
      addLine('tool-line', `⚙ ${ev.name}: ${ev.summary || ''}`);
    } else if (ev.type === 'tool_result') {
      addLine('tool-line', `${ev.ok ? '✓' : '✗'} ${ev.name}`);
    } else if (ev.type === 'notice') {
      addLine('tool-line', `ℹ ${ev.text}`);
    } else if (ev.type === 'quota') {
      for (const q of document.querySelectorAll('[data-quota]')) renderQuota(q, ev);
    } else if (ev.type === 'assistant_message') {
      endStreaming(ev.content);
    } else if (ev.type === 'error') {
      addLine('error-line', `error: ${ev.message}`);
      endStreaming();
    } else if (ev.type === 'done') {
      endStreaming();
      sendBtn.disabled = false;
      refreshSessions();
    }
  };
}

async function refreshSessions() {
  const { body } = await api('/api/sessions');
  sessions = body.sessions || [];
  renderSessions();
}

async function selectSession(id) {
  const { ok, body } = await api(`/api/sessions/${id}/messages`);
  if (!ok) return;
  active = body.session;
  titleNode.textContent = active.title;
  threadNode.textContent = '';
  streamingMsg = null;
  for (const m of body.messages) addMsg(m.role, m.content);
  if (body.turnRunning) {
    addLine('tool-line', '… a turn is still running');
    sendBtn.disabled = true;
  } else {
    sendBtn.disabled = false;
  }
  renderSessions();
  connectStream(active.id);
}

async function newSession() {
  const { body } = await api('/api/sessions', { method: 'POST', body: JSON.stringify({}) });
  await refreshSessions();
  if (body.session) selectSession(body.session.id);
}

async function send(e) {
  e.preventDefault();
  const text = inputNode.value.trim();
  if (!text || !active) return;
  sendBtn.disabled = true;
  inputNode.value = '';
  addMsg('user', text);
  const { status, body } = await api('/api/chat', {
    method: 'POST',
    body: JSON.stringify({ sessionId: active.id, text }),
  });
  if (status !== 202) {
    addLine('error-line', body.error || `send failed (${status})`);
    sendBtn.disabled = false;
  }
}

document.getElementById('composer').addEventListener('submit', send);
document.getElementById('new-session').addEventListener('click', newSession);
inputNode.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(e); }
});

(async () => {
  me = await bootMe('/app');
  if (!me) return;
  await refreshSessions();
  if (sessions.length) selectSession(sessions[0].id);
})();
