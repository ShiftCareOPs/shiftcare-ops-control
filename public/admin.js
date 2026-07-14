/* Admin page: users & roles + sealed credential store (write-only). */

'use strict';

const { api, el, bootMe, withConfirmation } = window.Ops;

const usersBody = document.querySelector('#users-table tbody');
const usersMsg = document.getElementById('users-msg');
const credsBody = document.querySelector('#creds-table tbody');
const credsMsg = document.getElementById('creds-msg');

function note(node, text, isErr) {
  node.textContent = text || '';
  node.classList.toggle('warn', !!isErr);
}

async function setRole(email, role) {
  const res = await withConfirmation((extra) => api(`/api/admin/users/${encodeURIComponent(email)}/role`, {
    method: 'PUT',
    body: JSON.stringify({ role, ...extra }),
  }));
  if (res.cancelled) return note(usersMsg, 'cancelled');
  if (!res.ok) return note(usersMsg, res.body.error || 'failed', true);
  note(usersMsg, `✓ ${email} → ${role}`);
  loadUsers();
}

async function loadUsers() {
  const { ok, body } = await api('/api/admin/users');
  if (!ok) return;
  usersBody.textContent = '';
  for (const u of body.users) {
    const roleCell = el('td');
    if (u.env_admin) {
      roleCell.append(el('span', { class: 'badge' }, 'admin (env)'));
    } else {
      const sel = el('select', { class: 'field slim' });
      for (const r of ['member', 'team_leader', 'admin']) {
        const opt = el('option', { value: r }, r);
        if (r === u.role) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener('change', () => setRole(u.email, sel.value));
      roleCell.append(sel);
    }
    usersBody.append(el('tr', {},
      el('td', {}, u.email),
      el('td', {}, u.name || ''),
      roleCell,
      el('td', {}, u.last_login_at ? new Date(u.last_login_at).toLocaleString() : '—'),
      el('td', {}),
    ));
  }
}

document.getElementById('new-user-add').addEventListener('click', () => {
  const email = document.getElementById('new-user-email').value.trim();
  const role = document.getElementById('new-user-role').value;
  if (!email) return;
  setRole(email, role);
});

// ----- credentials -----

async function loadCreds() {
  const { ok, body } = await api('/api/admin/credentials');
  if (!ok) return;
  document.getElementById('creds-disabled').hidden = body.enabled;
  document.getElementById('cred-save').disabled = !body.enabled;
  credsBody.textContent = '';
  for (const c of body.credentials || []) {
    const delBtn = el('button', { class: 'btn danger slim', onclick: () => deleteCred(c.name) }, 'delete');
    credsBody.append(el('tr', {},
      el('td', {}, c.name),
      el('td', {}, `v${c.version}`),
      el('td', {}, new Date(c.updated_at).toLocaleString()),
      el('td', {}, c.updated_by),
      el('td', {}, delBtn),
    ));
  }
}

async function saveCred() {
  const name = document.getElementById('cred-name').value.trim();
  const valueInput = document.getElementById('cred-value');
  const value = valueInput.value;
  if (!name || !value) return note(credsMsg, 'name and value are required', true);
  const res = await withConfirmation((extra) => api(`/api/admin/credentials/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify({ value, ...extra }),
  }));
  if (res.cancelled) return note(credsMsg, 'cancelled');
  if (!res.ok) return note(credsMsg, res.body.error || 'failed', true);
  valueInput.value = '';
  note(credsMsg, `✓ sealed "${name}" (v${res.body.credential.version}) — the value cannot be viewed again`);
  loadCreds();
}

async function deleteCred(name) {
  const res = await withConfirmation((extra) => api(`/api/admin/credentials/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    body: JSON.stringify({ ...extra }),
  }));
  if (res.cancelled) return note(credsMsg, 'cancelled');
  if (!res.ok) return note(credsMsg, res.body.error || 'failed', true);
  note(credsMsg, `✓ deleted "${name}"`);
  loadCreds();
}

document.getElementById('cred-save').addEventListener('click', saveCred);

(async () => {
  const me = await bootMe('/admin');
  if (!me) return;
  loadUsers();
  loadCreds();
})();
