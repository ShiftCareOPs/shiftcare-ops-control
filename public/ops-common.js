/* Shared client helpers: CSRF'd fetch, /api/me bootstrap + nav, and the
 * typed-confirmation (428) flow. No frameworks, no build step. */

'use strict';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-Ops-CSRF': '1',
      ...(opts.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body };
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const NAV_ITEMS = [
  { href: '/app', label: 'chat', min: 'member' },
  { href: '/runbooks', label: 'runbooks', min: 'member' },
  { href: '/audit', label: 'audit', min: 'team_leader' },
  { href: '/admin', label: 'admin', min: 'admin' },
];

const ROLE_RANK = { member: 0, team_leader: 1, admin: 2 };

function roleAtLeast(role, min) {
  return (ROLE_RANK[role] ?? -1) >= (ROLE_RANK[min] ?? 99);
}

/** Fetch /api/me, populate any [data-nav] container + [data-me] chip. */
async function bootMe(activeHref) {
  const { ok, body: me } = await api('/api/me');
  if (!ok) { window.location.href = '/'; return null; }

  for (const nav of document.querySelectorAll('[data-nav]')) {
    nav.textContent = '';
    for (const item of NAV_ITEMS) {
      if (!roleAtLeast(me.role, item.min)) continue;
      nav.append(el('a', {
        class: 'navlink' + (item.href === activeHref ? ' active' : ''),
        href: item.href,
      }, item.label));
    }
  }
  for (const chip of document.querySelectorAll('[data-me]')) {
    chip.textContent = `${me.email} · ${me.role}`;
  }
  for (const q of document.querySelectorAll('[data-quota]')) {
    renderQuota(q, me.quota);
  }
  return me;
}

function renderQuota(node, quota) {
  if (!quota) return;
  const pct = Math.min(100, Math.round((quota.used / quota.limit) * 100));
  node.textContent = `tokens today: ${quota.used.toLocaleString()} / ${quota.limit.toLocaleString()} (${pct}%)`;
  node.classList.toggle('warn', pct >= 80);
}

/**
 * Run a request that may demand a typed confirmation.
 * makeRequest(extra) must return the {status, ok, body} from api().
 * On 428 it opens a modal, the user types the phrase, and the request is
 * re-sent with {confirmationId, confirmationText}.
 */
async function withConfirmation(makeRequest) {
  const first = await makeRequest({});
  if (first.status !== 428) return first;
  const challenge = first.body && first.body.confirmationRequired;
  if (!challenge) return first;

  const typed = await confirmationModal(challenge);
  if (typed == null) return { status: 0, ok: false, body: { error: 'cancelled' }, cancelled: true };
  return makeRequest({ confirmationId: challenge.id, confirmationText: typed });
}

function confirmationModal(challenge) {
  return new Promise((resolve) => {
    const input = el('input', { class: 'modal-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: challenge.phrase });
    const err = el('div', { class: 'modal-err' });
    const close = (value) => { overlay.remove(); resolve(value); };
    const submit = () => {
      if (input.value !== challenge.phrase) {
        err.textContent = 'Text does not match — type it exactly.';
        return;
      }
      close(input.value);
    };
    const overlay = el('div', { class: 'modal-overlay' },
      el('div', { class: 'modal' },
        el('div', { class: 'modal-title' }, `⚠ Confirmation required: ${challenge.action}`),
        el('p', { class: 'modal-text' }, 'This action is sensitive. Type the phrase below exactly to proceed:'),
        el('pre', { class: 'modal-phrase' }, challenge.phrase),
        input,
        err,
        el('div', { class: 'modal-actions' },
          el('button', { class: 'btn', onclick: () => close(null) }, 'cancel'),
          el('button', { class: 'btn primary', onclick: submit }, 'confirm'),
        ),
      ),
    );
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    document.body.append(overlay);
    input.focus();
  });
}

window.Ops = { api, el, bootMe, renderQuota, withConfirmation };
