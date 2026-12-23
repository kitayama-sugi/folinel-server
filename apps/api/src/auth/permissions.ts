import { createAccessControl } from 'better-auth/plugins/access';

export const adminAccessControl = createAccessControl({
  management: ['access'],
  siteSettings: ['read', 'publish'],
  aiProvider: ['read', 'publish', 'test'],
  vectorProvider: ['read', 'publish'],
  aiPrompt: ['read', 'publish'],
  aiWallet: ['read', 'manage'],
  opsAlert: ['read', 'publish', 'test'],
  opsBackup: ['read', 'publish', 'test', 'run'],
  opsMetrics: ['read'],
  auditEvent: ['list'],
  user: ['list', 'get', 'ban', 'set-role'],
  blockedEmailDomain: ['list', 'create', 'delete'],
  membership: ['get'],
  redemptionCode: ['create', 'list', 'get', 'disable'],
} as const);

export const adminRoles = {
  user: adminAccessControl.newRole({}),
  admin: adminAccessControl.newRole({
    management: ['access'],
    user: ['list', 'get', 'ban'],
    membership: ['get'],
  }),
  super_admin: adminAccessControl.newRole({
    management: ['access'],
    siteSettings: ['read', 'publish'],
    vectorProvider: ['read', 'publish'],
    aiProvider: ['read', 'publish', 'test'],
    opsAlert: ['read', 'publish', 'test'],
    opsBackup: ['read', 'publish', 'test', 'run'],
    opsMetrics: ['read'],
    auditEvent: ['list'],
    user: ['list', 'get', 'ban', 'set-role'],
    blockedEmailDomain: ['list', 'create', 'delete'],
    membership: ['get'],
    redemptionCode: ['create', 'list', 'get', 'disable'],
    aiPrompt: ['read', 'publish'],
    aiWallet: ['read', 'manage'],
  }),
};
