/**
 * Role model: member < team_leader < admin.
 * Roles live in the ops DB (oa_users); ADMIN_EMAILS overrides to admin.
 */

'use strict';

const ROLES = ['member', 'team_leader', 'admin'];

function isRole(r) {
  return ROLES.includes(r);
}

function rank(role) {
  const i = ROLES.indexOf(role);
  return i === -1 ? -1 : i;
}

/** true iff `role` meets or exceeds `minRole`. Unknown roles never pass. */
function atLeast(role, minRole) {
  const r = rank(role);
  const m = rank(minRole);
  return r >= 0 && m >= 0 && r >= m;
}

module.exports = { ROLES, isRole, rank, atLeast };
