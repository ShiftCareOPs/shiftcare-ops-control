/* Audit viewer (team_leader+): filterable, paged by id. */

'use strict';

const { api, el, bootMe } = window.Ops;

const tbody = document.querySelector('#audit-table tbody');
let oldestId = null;

function detailText(row) {
  const bits = [];
  if (row.params) bits.push(JSON.stringify(row.params));
  if (row.confirmation_text) bits.push(`typed: "${row.confirmation_text}"`);
  if (row.result) bits.push(`→ ${row.result}`);
  if (row.error) bits.push(`✗ ${row.error}`);
  return bits.join('  ');
}

function render(rows, append) {
  if (!append) { tbody.textContent = ''; oldestId = null; }
  for (const r of rows) {
    oldestId = r.id;
    const detail = el('td', { class: 'detail' }, detailText(r));
    if (r.error) detail.classList.add('err');
    tbody.append(el('tr', {},
      el('td', {}, String(r.id)),
      el('td', {}, new Date(r.ts).toLocaleString()),
      el('td', {}, r.actor_email),
      el('td', {}, el('span', { class: 'badge' + (String(r.action).startsWith('admin.') ? ' amber' : '') }, r.action)),
      detail,
    ));
  }
}

async function load(append) {
  const actor = document.getElementById('f-actor').value.trim();
  const action = document.getElementById('f-action').value.trim();
  const params = new URLSearchParams();
  if (actor) params.set('actor', actor);
  if (action) params.set('action', action);
  if (append && oldestId) params.set('beforeId', String(oldestId));
  params.set('limit', '100');
  const { ok, body } = await api(`/api/audit?${params}`);
  if (!ok) return;
  render(body.audit || [], append);
}

document.getElementById('f-apply').addEventListener('click', () => load(false));
document.getElementById('more').addEventListener('click', () => load(true));

(async () => {
  const me = await bootMe('/audit');
  if (!me) return;
  load(false);
})();
