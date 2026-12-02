import { eq } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import {
  type AccessFailure,
  AccessRejected,
  lockCurrentSession,
  lockManagementUsers,
  requireAccountSession,
} from '../../auth/management-policy';
import type { SqliteExecutor, SqliteTransaction } from '../../db/sqlite/client';
import type { Database } from '../../db/sqlite/runtime';
import { db } from '../../db/sqlite/runtime';
import { session, syncNotificationState, user } from '../../db/sqlite/schema';
import { syncNotificationSignalKey } from './channel';
import { publishSyncSignal } from './stream-runtime';

type OwnInput = { authorization: string };
type Latest = { version: string; changedAt: string | null };
type LimitFailure = { status: 'limited'; retryAfter: number };
type PublishResult =
  | { status: 'published'; data: { version: string; changedAt: string } }
  | AccessFailure
  | LimitFailure;
type QueryResult =
  | { status: 'queried'; data: Latest & { hasChanges: boolean } }
  | { status: 'invalid' | 'ahead' }
  | AccessFailure
  | LimitFailure;

export const SYNC_NOTIFICATION_MAX_VERSION = 9_223_372_036_854_775_807n;
export const SYNC_NOTIFICATION_VERSION_PATTERN = '^(0|[1-9][0-9]{0,18})$';
const versionPattern = new RegExp(SYNC_NOTIFICATION_VERSION_PATTERN);
export const syncNotificationVersionInput = z
  .string()
  .max(19)
  .refine(
    (value) =>
      versionPattern.test(value) &&
      BigInt(value) <= SYNC_NOTIFICATION_MAX_VERSION,
  );

// 固定窗口仅在当前进程共享；设备键来自原会话，不接受客户端目标或指纹。
export const syncNotificationLimiters = {
  publish: {
    device: new RateLimiterMemory({
      keyPrefix: 'sync-publish-device',
      points: 30,
      duration: 60,
    }),
    account: new RateLimiterMemory({
      keyPrefix: 'sync-publish-account',
      points: 60,
      duration: 60,
    }),
  },
  query: {
    device: new RateLimiterMemory({
      keyPrefix: 'sync-query-device',
      points: 120,
      duration: 60,
    }),
    account: new RateLimiterMemory({
      keyPrefix: 'sync-query-account',
      points: 600,
      duration: 60,
    }),
  },
};
async function consumeLimit(
  action: keyof typeof syncNotificationLimiters,
  userId: string,
  deviceId: string,
): Promise<LimitFailure | undefined> {
  const limits = syncNotificationLimiters[action];
  try {
    await limits.device.consume(`${userId}:${deviceId}`);
    await limits.account.consume(userId);
  } catch (error) {
    if (error instanceof RateLimiterRes)
      return {
        status: 'limited',
        retryAfter: Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
      };
    throw error;
  }
}
export async function readSyncState(database: SqliteExecutor, userId: string) {
  const [record] = await database
    .select()
    .from(syncNotificationState)
    .where(eq(syncNotificationState.userId, userId))
    .limit(1);
  return record;
}
function assertState(
  record: typeof syncNotificationState.$inferSelect | undefined,
) {
  if (
    !record ||
    typeof record.version !== 'bigint' ||
    record.version < 1n ||
    record.version > SYNC_NOTIFICATION_MAX_VERSION ||
    !Number.isFinite(record.changedAt.getTime()) ||
    record.changedAt.getUTCFullYear() < 0 ||
    record.changedAt.getUTCFullYear() > 9999
  )
    throw new Error('通知状态不符合版本或时间范围。');
  return record;
}

// 由调用方持有写事务，只有外层提交成功后才能唤醒 SSE。
export async function advanceSyncVersion(
  transaction: SqliteTransaction,
  userId: string,
) {
  const previous = await readSyncState(transaction, userId);
  if (previous) assertState(previous);
  if (previous?.version === SYNC_NOTIFICATION_MAX_VERSION)
    throw new Error('通知版本范围已耗尽。');
  const expectedVersion = (previous?.version ?? 0n) + 1n;
  // 无全局 sequence 或事件历史；同账号锁＋原子 upsert，回滚恢复原版本。
  const written = await transaction
    .insert(syncNotificationState)
    .values({ userId, version: expectedVersion })
    .onConflictDoUpdate({
      target: syncNotificationState.userId,
      set: {
        version: expectedVersion,
        changedAt: new Date(),
      },
    })
    .returning();
  const returned = assertState(written[0]);
  if (
    written.length !== 1 ||
    returned.userId !== userId ||
    returned.version !== expectedVersion
  )
    throw new Error('通知版本递增结果不符。');
  const saved = assertState(await readSyncState(transaction, userId));
  if (
    saved.version !== expectedVersion ||
    saved.changedAt.getTime() !== returned.changedAt.getTime()
  )
    throw new Error('通知状态未按预期保存。');
  return saved;
}

export async function publishOwnSyncNotification(
  input: OwnInput,
  database: Database = db,
): Promise<PublishResult> {
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  try {
    let signalKey: string | undefined;
    const result = await database.transaction(
      async (transaction): Promise<PublishResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
          disableVerificationCleanup: true,
        });
        const initial = await requireAccountSession(
          scoped,
          input.authorization,
        );
        if (!initial.session.deviceId) throw new AccessRejected('unauthorized');
        const limited = await consumeLimit(
          'publish',
          initial.user.id,
          initial.session.deviceId,
        );
        if (limited) return limited;
        const [owner] = await lockManagementUsers(transaction, [
          initial.user.id,
        ]);
        // 与登录／停用／密码操作使用同一用户锁，等待后重新从数据库认证原 Bearer。
        const current = await requireAccountSession(
          scoped,
          input.authorization,
          initial.user.id,
        );
        if (!owner) throw new AccessRejected('unauthorized');
        if (owner.banned || owner.role !== current.user.role)
          throw new AccessRejected('forbidden');
        const lockedSession = await lockCurrentSession(transaction, current);
        if (!lockedSession.deviceId) throw new AccessRejected('unauthorized');
        if (
          lockedSession.deviceId !== current.session.deviceId ||
          lockedSession.deviceId !== initial.session.deviceId
        )
          throw new Error('通知会话的设备关联发生变化。');
        const saved = await advanceSyncVersion(transaction, owner.id);
        const [preservedOwner] = await transaction
          .select()
          .from(user)
          .where(eq(user.id, owner.id));
        const [preservedSession] = await transaction
          .select()
          .from(session)
          .where(eq(session.id, lockedSession.id));
        if (
          JSON.stringify(preservedOwner) !== JSON.stringify(owner) ||
          JSON.stringify(preservedSession) !== JSON.stringify(lockedSession)
        )
          throw new Error('通知发布改变了账号或会话。');
        if (lockedSession.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        // 这里只准备信号；外层确认 COMMIT 后才通知在线订阅者。
        signalKey = syncNotificationSignalKey(owner.id);
        if (lockedSession.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        return {
          status: 'published',
          data: {
            version: saved.version.toString(),
            changedAt: saved.changedAt.toISOString(),
          },
        };
      },
    );
    if (result.status === 'published' && signalKey)
      publishSyncSignal(signalKey);
    return result;
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

export async function queryOwnSyncNotifications(
  input: OwnInput & { afterVersion?: string },
  database: Database = db,
): Promise<QueryResult> {
  const parsed = syncNotificationVersionInput.safeParse(
    input.afterVersion ?? '0',
  );
  if (!parsed.success) return { status: 'invalid' };
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  const afterVersion = BigInt(parsed.data);
  try {
    return await database.transaction(
      async (transaction): Promise<QueryResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
          disableVerificationCleanup: true,
        });
        const current = await requireAccountSession(
          scoped,
          input.authorization,
        );
        if (!current.session.deviceId) throw new AccessRejected('unauthorized');
        const limited = await consumeLimit(
          'query',
          current.user.id,
          current.session.deviceId,
        );
        if (limited) return limited;
        // 认证和最新版本共用只读快照；不保存客户端已读／完成位置或创建零版本行。
        const record = await readSyncState(transaction, current.user.id);
        if (current.session.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        if (record) assertState(record);
        const version = record?.version ?? 0n;
        if (afterVersion > version) return { status: 'ahead' };
        return {
          status: 'queried',
          data: {
            version: version.toString(),
            changedAt: record?.changedAt.toISOString() ?? null,
            hasChanges: version > afterVersion,
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

export type SyncNotificationStreamIdentity = {
  userId: string;
  sessionId: string;
  deviceId: string;
};
export type SyncNotificationStreamSnapshot =
  | {
      status: 'ready';
      identity: SyncNotificationStreamIdentity;
      expiresAt: number;
      data: Latest;
    }
  | AccessFailure;

export async function readOwnSyncNotificationStreamSnapshot(
  input: OwnInput & { identity?: SyncNotificationStreamIdentity },
  database: Database = db,
): Promise<SyncNotificationStreamSnapshot> {
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  try {
    return await database.transaction(
      async (transaction): Promise<SyncNotificationStreamSnapshot> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
          disableVerificationCleanup: true,
        });
        const current = await requireAccountSession(
          scoped,
          input.authorization,
          input.identity?.userId,
        );
        if (
          !current.session.deviceId ||
          (input.identity &&
            (input.identity.sessionId !== current.session.id ||
              input.identity.deviceId !== current.session.deviceId))
        )
          throw new AccessRejected('unauthorized');
        const record = await readSyncState(transaction, current.user.id);
        if (record) assertState(record);
        const expiresAt = current.session.expiresAt.getTime();
        if (!Number.isFinite(expiresAt))
          throw new Error('同步通知会话期限不符合范围。');
        if (expiresAt <= Date.now()) throw new AccessRejected('unauthorized');
        return {
          status: 'ready',
          identity: {
            userId: current.user.id,
            sessionId: current.session.id,
            deviceId: current.session.deviceId,
          },
          expiresAt,
          data: {
            version: record?.version.toString() ?? '0',
            changedAt: record?.changedAt.toISOString() ?? null,
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}
