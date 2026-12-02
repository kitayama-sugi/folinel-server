import { APIError } from 'better-auth/api';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Database } from '../db/sqlite/runtime';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
} from '../db/sqlite/schema';
import { normalizeEmailDomain } from './email-domain-validation';
import {
  assertDeviceLoginSaved,
  bindLoginDevice,
  recordDeviceLogin,
} from './login-devices';
import {
  createRegistrationWorkflow,
  type RegistrationStorage,
} from './registration-workflow';
import { createSqliteAuth } from './sqlite';

// 调用方共用已打开的 store；本服务不创建库、不缓存 tx、不自行重试或管理生命周期。
export function createSqliteRegistrationService(store: Database) {
  const storage: RegistrationStorage = {
    transaction: (email, deviceLogin, work) =>
      store.transaction(async (transaction) => {
        const auth = createSqliteAuth(transaction, async (record) => {
          if (!deviceLogin)
            throw new APIError('FORBIDDEN', {
              code: 'DEVICE_BINDING_REQUIRED',
              message: '请使用项目的设备绑定登录入口。',
            });
          return {
            data: {
              ...record,
              deviceId: await bindLoginDevice(
                transaction,
                record.userId,
                deviceLogin,
              ),
            },
          };
        });
        return work({
          auth,
          readUser: async () => {
            const rows = await transaction
              .select({
                id: user.id,
                email: user.email,
                emailVerified: user.emailVerified,
                role: user.role,
                banned: user.banned,
                updatedAt: user.updatedAt,
              })
              .from(user)
              .where(sql`lower(${user.email}) = ${email}`)
              .limit(2);
            if (rows.length > 1)
              throw new Error('同一规范化邮箱存在多个账号。');
            const current = rows[0] ?? null;
            if (current && current.email !== email)
              throw new Error('存量邮箱规范化不符合当前认证契约。');
            return current;
          },
          isDomainBlocked: async () => {
            const domain = normalizeEmailDomain(
              email.slice(email.lastIndexOf('@') + 1),
            );
            const labels = domain.split('.');
            const domains = labels.map((_, index) =>
              labels.slice(index).join('.'),
            );
            return (
              (
                await transaction
                  .select({ domain: blockedEmailDomain.domain })
                  .from(blockedEmailDomain)
                  .where(inArray(blockedEmailDomain.domain, domains))
                  .limit(1)
              ).length > 0
            );
          },
          readCredentials: (userId) =>
            transaction
              .select({
                providerId: account.providerId,
                password: account.password,
              })
              .from(account)
              .where(eq(account.userId, userId)),
          hasOtherSessions: async (userId, sessionId) =>
            (
              await transaction
                .select({ id: session.id })
                .from(session)
                .where(
                  and(eq(session.userId, userId), ne(session.id, sessionId)),
                )
                .limit(1)
            ).length > 0,
          recordRegistration: async (userId) => {
            await transaction.insert(auditEvent).values({
              actorUserId: userId,
              eventType: 'user.registered',
              target: userId,
              outcome: 'success',
            });
          },
          recordDeviceLogin: (attempt) =>
            recordDeviceLogin(transaction, attempt),
          assertDeviceLoginSaved: (attempt, sessionId) =>
            assertDeviceLoginSaved(transaction, attempt, sessionId),
        });
      }),
  };
  return createRegistrationWorkflow(storage);
}
