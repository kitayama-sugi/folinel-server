import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, loginDevice, session } from '../db/sqlite/schema';
import { createTransactionAuth } from './config';
import { readActiveLoginDevices } from './login-devices';
import {
  type AccessFailure,
  AccessRejected,
  lockCurrentSession,
  lockManagementUsers,
  requireAccountSession,
} from './management-policy';

type OwnInput = { authorization: string };
type DeviceItem = {
  id: string;
  createdAt: string;
  lastLoggedInAt: string;
  isCurrent: boolean;
};
type ListResult =
  | { status: 'listed'; data: { devices: DeviceItem[] } }
  | AccessFailure;
type RevokeResult =
  | { status: 'revoked'; data: { revokedCount: number } }
  | { status: 'invalid' | 'device_missing' }
  | AccessFailure;
const deviceIdInput = z.uuid();

export async function listOwnDevices(
  input: OwnInput,
  database: Database = db,
): Promise<ListResult> {
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  try {
    return await database.transaction(
      async (transaction): Promise<ListResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const current = await requireAccountSession(
          scoped,
          input.authorization,
        );
        if (!current.session.deviceId) throw new AccessRejected('unauthorized');
        // 认证与列表共用只读快照；前置设备策略的撤销在 app 认证阶段独立完成。
        const records = await readActiveLoginDevices(
          transaction,
          current.user.id,
        );
        if (
          !records.some(({ id }) => id === current.session.deviceId) ||
          current.session.expiresAt.getTime() <= Date.now()
        )
          throw new AccessRejected('unauthorized');
        return {
          status: 'listed',
          data: {
            devices: records.map((record) => ({
              id: record.id,
              createdAt: record.createdAt.toISOString(),
              lastLoggedInAt: record.lastLoggedInAt.toISOString(),
              isCurrent: record.id === current.session.deviceId,
            })),
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

export async function revokeOwnDevice(
  input: OwnInput & { deviceId: string },
  database: Database = db,
): Promise<RevokeResult> {
  const parsed = deviceIdInput.safeParse(input.deviceId);
  if (!parsed.success) return { status: 'invalid' };
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  try {
    return await database.transaction(
      async (transaction): Promise<RevokeResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const initial = await requireAccountSession(
          scoped,
          input.authorization,
        );
        if (!initial.session.deviceId) throw new AccessRejected('unauthorized');
        const owners = await lockManagementUsers(transaction, [
          initial.user.id,
        ]);
        // 等待登录／改密码／停用的用户锁后重新从数据库验证，不能沿用在途旧主体。
        const current = await requireAccountSession(
          scoped,
          input.authorization,
          initial.user.id,
        );
        const owner = owners.find(({ id }) => id === current.user.id);
        if (!owner || owner.banned || owner.role !== current.user.role)
          throw new AccessRejected('forbidden');
        const lockedCurrent = await lockCurrentSession(transaction, current);
        if (!lockedCurrent.deviceId) throw new AccessRejected('unauthorized');
        const [device] = await transaction
          .select()
          .from(loginDevice)
          .where(
            and(
              eq(loginDevice.userId, owner.id),
              eq(loginDevice.id, parsed.data.toLowerCase()),
            ),
          )
          .limit(1);
        if (!device) return { status: 'device_missing' };
        const where = and(
          eq(session.userId, owner.id),
          eq(session.deviceId, device.id),
        );
        const selected = await transaction
          .select({
            id: session.id,
            expiresAt: session.expiresAt,
            impersonatedBy: session.impersonatedBy,
          })
          .from(session)
          .where(where)
          .orderBy(asc(session.id));
        if (
          !selected.some(
            (record) =>
              record.expiresAt.getTime() > Date.now() && !record.impersonatedBy,
          )
        )
          return { status: 'device_missing' };
        // 官方 adapter 批量按当前用户＋设备删除，包含过期／异常残留，无 token 枚举上限。
        const removed = await (await scoped.$context).adapter.deleteMany({
          model: 'session',
          where: [
            { field: 'userId', value: owner.id },
            { field: 'deviceId', value: device.id },
          ],
        });
        if (removed !== selected.length)
          throw new Error('设备会话撤销数量不符。');
        if (
          (
            await transaction
              .select({ id: session.id })
              .from(session)
              .where(where)
              .limit(1)
          ).length
        )
          throw new Error('设备会话撤销不完整。');
        const [preservedDevice] = await transaction
          .select()
          .from(loginDevice)
          .where(eq(loginDevice.id, device.id))
          .limit(1);
        if (JSON.stringify(preservedDevice) !== JSON.stringify(device))
          throw new Error('设备退出改变了登记记录。');
        if (lockedCurrent.deviceId !== device.id) {
          const [preservedCurrent] = await transaction
            .select()
            .from(session)
            .where(eq(session.id, lockedCurrent.id))
            .limit(1);
          if (
            JSON.stringify(preservedCurrent) !== JSON.stringify(lockedCurrent)
          )
            throw new Error('设备退出改变了当前会话。');
        }
        await transaction.insert(auditEvent).values({
          actorUserId: owner.id,
          eventType: 'session.device_revoked',
          target: device.id,
          outcome: 'success',
        });
        if (lockedCurrent.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        return { status: 'revoked', data: { revokedCount: removed } };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}
