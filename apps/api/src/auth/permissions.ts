import { createAccessControl } from 'better-auth/plugins/access';

export const adminAccessControl = createAccessControl({
  management: ['access'],
  auditEvent: ['list'],
  user: ['list', 'get', 'ban', 'set-role'],
  session: ['list', 'revoke'],
  blockedEmailDomain: ['list', 'create', 'delete'],
  membership: ['get'],
  redemptionCode: ['create', 'list', 'get', 'disable'],
} as const);

export const adminRoles = {
  user: adminAccessControl.newRole({}),
  admin: adminAccessControl.newRole({
    management: ['access'],
    user: ['list', 'get', 'ban'],
    session: ['list', 'revoke'],
    membership: ['get'],
  }),
  super_admin: adminAccessControl.newRole({
    management: ['access'],
    auditEvent: ['list'],
    user: ['list', 'get', 'ban', 'set-role'],
    session: ['list', 'revoke'],
    blockedEmailDomain: ['list', 'create', 'delete'],
    membership: ['get'],
    redemptionCode: ['create', 'list', 'get', 'disable'],
  }),
};
