import { APIError } from 'better-auth/api';
import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../db/sqlite/client';
import {
  auditEvent,
  loginDevice,
  membership,
  session,
  user,
} from '../db/sqlite/schema';

import {
  type DeviceLoginAttempt,
  DeviceLoginError,
  deviceLimitFor,
  generateDeviceToken,
  hashDeviceToken,
} from './device-policy';

export {
  createDeviceLoginAttempt,
  DEVICE_TOKEN_PATTERN,
  type DeviceLoginAttempt,
  DeviceLoginError,
  deviceLimitFor,
  generateDeviceToken,
  hashDeviceToken,
} from './device-policy';

type DeviceDatabase = SqliteTransaction;
async function readDeviceMemberships(database: DeviceDatabase, userId: string) {
  return database
    .select({ plan: membership.plan, expiresAt: membership.expiresAt })
    .from(membership)
    .where(eq(membership.userId, userId));
}
// 登录额度与本人设备列表共用有效安装定义，不按会话行数或客户端线索计数。
export async function readActiveLoginDevices(
  database: DeviceDatabase,
  userId: string,
) {
  return database
    .selectDistinct({
      id: loginDevice.id,
      createdAt: loginDevice.createdAt,
      lastLoggedInAt: loginDevice.lastLoggedInAt,
    })
    .from(loginDevice)
    .innerJoin(
      session,
      and(
        eq(session.deviceId, loginDevice.id),
        eq(session.userId, loginDevice.userId),
        gt(session.expiresAt, new Date()),
        isNull(session.impersonatedBy),
      ),
    )
    .where(eq(loginDevice.userId, userId))
    .orderBy(desc(loginDevice.lastLoggedInAt), asc(loginDevice.id));
}
async function pruneDeviceSessions(
  database: DeviceDatabase,
  userId: string,
  active: Awaited<ReturnType<typeof readActiveLoginDevices>>,
  limit: ReturnType<typeof deviceLimitFor>,
) {
  const overLimit =
    limit === null ? [] : active.slice(limit).map((device) => device.id);
  const legacy = await database
    .select({ id: session.id })
    .from(session)
    .where(and(eq(session.userId, userId), isNull(session.deviceId)))
    .limit(1);
  if (!legacy.length && !overLimit.length) return [];
  const removed = await database
    .delete(session)
    .where(
      and(
        eq(session.userId, userId),
        or(
          isNull(session.deviceId),
          // JSON 数组绑定为一个参数，避免大量设备突破 SQLite 占位符上限。
          ...(overLimit.length
            ? [
                sql`${session.deviceId} in (select value from json_each(${JSON.stringify(overLimit)}))`,
              ]
            : []),
        ),
      ),
    )
    .returning({ id: session.id });
  if (removed.length)
    await database.insert(auditEvent).values({
      actorUserId: userId,
      eventType: 'session.device_policy_enforced',
      target: userId,
      outcome: 'success',
    });
  return removed.map((record) => record.id);
}

// 调用方持有共享 store 的 SQLite 写事务；仅认证检查负责过渡／到期撤销，业务查询本身仍可只读。
export async function enforceDevicePolicy(
  database: DeviceDatabase,
  userId: string,
) {
  const rows = await readDeviceMemberships(database, userId);
  let active = await readActiveLoginDevices(database, userId);
  let limit = deviceLimitFor(rows);
  const removed = await pruneDeviceSessions(database, userId, active, limit);
  // 会员时间不会因本事务变长；最后的审计／删除期间到期时只需再降到免费一次。
  const latestLimit = deviceLimitFor(rows);
  if (limit === null && latestLimit !== null) {
    limit = latestLimit;
    active = await readActiveLoginDevices(database, userId);
    removed.push(
      ...(await pruneDeviceSessions(database, userId, active, limit)),
    );
  }
  return {
    limit,
    removed: new Set(removed),
    activeDeviceIds: (limit === null ? active : active.slice(0, limit)).map(
      (device) => device.id,
    ),
  };
}

// 官方创建前 hook 在密码／OTP 证明后调用；不接受公开设备 ID 或角色决定归属。
export async function bindLoginDevice(
  database: DeviceDatabase,
  userId: string,
  attempt: DeviceLoginAttempt,
): Promise<string> {
  attempt.calls += 1;
  if (attempt.calls !== 1 || attempt.binding)
    throw new Error('同一次登录重复建立设备关联。');
  const [owner] = await database
    .select()
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (
    !owner?.emailVerified ||
    owner.banned ||
    !['user', 'admin', 'super_admin'].includes(owner.role)
  )
    throw new APIError('FORBIDDEN', {
      code: 'FORBIDDEN',
      message: '当前账号不能建立登录会话。',
    });
  const supplied = attempt.suppliedToken;
  const [known] =
    supplied === null
      ? []
      : await database
          .select()
          .from(loginDevice)
          .where(
            and(
              eq(loginDevice.userId, userId),
              eq(loginDevice.credentialHash, hashDeviceToken(supplied)),
            ),
          )
          .limit(1);
  if (supplied !== null && !known) throw new DeviceLoginError('credential');
  const enforced = await enforceDevicePolicy(database, userId);
  if (
    enforced.limit !== null &&
    enforced.activeDeviceIds.filter((id) => id !== known?.id).length >=
      enforced.limit
  ) {
    // 此时尚未生成秘密或写入新设备／会话；外层可提交旧会话失效后返回冲突。
    attempt.limitRejected = true;
    throw new DeviceLoginError('limit');
  }
  const token = supplied ?? generateDeviceToken();
  const loggedInAt = new Date();
  const [device] = known
    ? await database
        .update(loginDevice)
        .set({ lastLoggedInAt: loggedInAt })
        .where(
          and(eq(loginDevice.id, known.id), eq(loginDevice.userId, userId)),
        )
        .returning()
    : await database
        .insert(loginDevice)
        .values({
          userId,
          credentialHash: hashDeviceToken(token),
          createdAt: loggedInAt,
          lastLoggedInAt: loggedInAt,
        })
        .returning();
  if (
    !device ||
    device.userId !== userId ||
    device.credentialHash !== hashDeviceToken(token) ||
    device.lastLoggedInAt.getTime() !== loggedInAt.getTime()
  )
    throw new Error('设备凭据保存结果异常。');
  // 不把列表 API 的默认上限当成完整撤销；同设备所有旧会话一起删除。
  await database
    .delete(session)
    .where(and(eq(session.userId, userId), eq(session.deviceId, device.id)));
  attempt.binding = { userId, deviceId: device.id, token, loggedInAt };
  return device.id;
}

export async function recordDeviceLogin(
  database: DeviceDatabase,
  attempt: DeviceLoginAttempt,
) {
  if (!attempt.binding) throw new Error('登录缺少已保存设备关联。');
  await database.insert(auditEvent).values({
    actorUserId: attempt.binding.userId,
    eventType: 'session.device_logged_in',
    target: attempt.binding.deviceId,
    outcome: 'success',
  });
}
export async function assertDeviceLoginSaved(
  database: DeviceDatabase,
  attempt: DeviceLoginAttempt,
  sessionId: string,
) {
  const binding = attempt.binding;
  if (!binding || attempt.calls !== 1 || attempt.limitRejected)
    throw new Error('登录设备关联未完成。');
  const [saved] = await database
    .select()
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, binding.userId)))
    .limit(1);
  const [device] = await database
    .select()
    .from(loginDevice)
    .where(
      and(
        eq(loginDevice.id, binding.deviceId),
        eq(loginDevice.userId, binding.userId),
      ),
    )
    .limit(1);
  const memberships = await readDeviceMemberships(database, binding.userId);
  const active = await readActiveLoginDevices(database, binding.userId);
  if (
    !saved ||
    saved.deviceId !== binding.deviceId ||
    saved.expiresAt.getTime() <= Date.now() ||
    saved.impersonatedBy ||
    !device ||
    device.credentialHash !== hashDeviceToken(binding.token) ||
    device.lastLoggedInAt.getTime() !== binding.loggedInAt.getTime()
  )
    throw new Error('登录后的设备与会话不一致。');
  // 在最后一次业务读取之后检查真实时间；Pro 在途到期不能提交超额新设备。
  const limit = deviceLimitFor(memberships);
  if (limit !== null && active.length > limit)
    throw new DeviceLoginError('limit');
}
