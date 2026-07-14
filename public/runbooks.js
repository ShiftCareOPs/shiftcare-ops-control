/* Runbooks: list, read, edit (audited). */

'use strict';

const { api, el, bootMe } = window.Ops;

const listNode = document.getElementById('rb-list');
const slugNode = document.getElementById('rb-slug');
const titleNode = document.getElementById('rb-title');
const contentNode = document.getElementById('rb-content');
const msgNode = document.getElementById('rb-msg');

function note(text, isErr) {
  msgNode.textContent = text || '';
  msgNode.classList.toggle('warn', !!isErr);
}

async function loadList(selectSlug) {
  const { ok, body } = await api('/api/runbooks');
  if (!ok) return;
  listNode.textContent = '';
  for (const r of body.runbooks || []) {
    listNode.append(el('div', {
      class: 'session-item' + (selectSlug === r.slug ? ' active' : ''),
      onclick: () => open(r.slug),
    }, r.title || r.slug, el('span', { class: 'who' }, `${r.slug} · ${new Date(r.updated_at).toLocaleDateString()} · ${r.updated_by}`)));
  }
}

async function open(slug) {
  const { ok, body } = await api(`/api/runbooks/${encodeURIComponent(slug)}`);
  if (!ok) return note(body.error || 'failed to load', true);
  slugNode.value = body.runbook.slug;
  titleNode.value = body.runbook.title;
  contentNode.value = body.runbook.content_md;
  note(`loaded "${body.runbook.slug}" (last updated by ${body.runbook.updated_by})`);
  loadList(slug);
}

async function save() {
  const slug = slugNode.value.trim().toLowerCase();
  if (!slug) return note('slug is required', true);
  const { ok, body } = await api(`/api/runbooks/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: JSON.stringify({ title: titleNode.value.trim() || slug, content_md: contentNode.value }),
  });
  if (!ok) return note(body.error || 'save failed', true);
  note(`✓ saved "${slug}"`);
  loadList(slug);
}

document.getElementById('rb-save').addEventListener('click', save);
document.getElementById('rb-new').addEventListener('click', () => {
  slugNode.value = '';
  titleNode.value = '';
  contentNode.value = '';
  slugNode.focus();
});

(async () => {
  const me = await bootMe('/runbooks');
  if (!me) return;
  loadList();
})();
