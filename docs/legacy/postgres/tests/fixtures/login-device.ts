import { createHash, randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { z } from 'zod';
import { auth } from '../../src/auth/config';
import { db } from '../../src/db/postgres/client';
import { loginDevice, session, user } from '../../src/db/postgres/schema';

const credentials = new Map<string, string>();
function assertIsolatedDatabase() {
  const selected = process.env.DATABASE_URL;
  const explicit = Object.entries(process.env).some(
    ([key, value]) => key.endsWith('_TEST_DATABASE_URL') && value === selected,
  );
  const target = selected ? new URL(selected) : null;
  if (
    !explicit ||
    target?.hostname !== '127.0.0.1' ||
    !/^\/folinel_[a-z_]+_test_[a-z0-9_]+$/.test(target.pathname) ||
    target.search
  )
    throw new Error('设备夹具只允许显式隔离测试库。');
}

// 旧账户模块的受控 server-only 夹具使用同一测试安装；不调用公开登录或修改会员。
export async function bindIsolatedSession(
  idOrRawToken: string,
): Promise<string> {
  assertIsolatedDatabase();
  const [current] = await db
    .select()
    .from(session)
    .where(or(eq(session.id, idOrRawToken), eq(session.token, idOrRawToken)))
    .limit(1);
  if (!current) throw new Error('隔离设备夹具缺少已保存会话。');
  const [existing] = await db
    .select()
    .from(loginDevice)
    .where(eq(loginDevice.userId, current.userId))
    .limit(1);
  let deviceId = existing?.id;
  if (!deviceId) {
    // 仅夹具的随机安装值；生产秘密仍由标准 randomBytes(32) 生成，不依赖 UUID。
    const token = `DEV-${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`;
    const [created] = await db
      .insert(loginDevice)
      .values({
        userId: current.userId,
        credentialHash: createHash('sha256').update(token).digest('hex'),
      })
      .returning({ id: loginDevice.id });
    if (!created) throw new Error('隔离测试设备未保存。');
    deviceId = created.id;
    credentials.set(current.userId, token);
  }
  await db
    .update(session)
    .set({ deviceId, updatedAt: current.updatedAt })
    .where(and(eq(session.id, current.id), eq(session.userId, current.userId)));
  return deviceId;
}

export const isolatedSignInEmail = (async (
  input: Parameters<typeof auth.api.signInEmail>[0],
) => {
  assertIsolatedDatabase();
  const result = await auth.api.signInEmail(input);
  if (result instanceof Response && result.status >= 400) return result;
  const native: unknown =
    result instanceof Response
      ? await result.clone().json()
      : result && typeof result === 'object' && 'response' in result
        ? result.response
        : result;
  const parsed = z.object({ token: z.string().min(1) }).safeParse(native);
  if (!parsed.success) throw new Error('隔离登录夹具缺少原生会话令牌。');
  await bindIsolatedSession(parsed.data.token);
  return result;
}) as typeof auth.api.signInEmail;

type InternalAdapter = Awaited<typeof auth.$context>['internalAdapter'];
export async function isolatedCreateSession(
  ...args: Parameters<InternalAdapter['createSession']>
) {
  assertIsolatedDatabase();
  const current = await (await auth.$context).internalAdapter.createSession(
    ...args,
  );
  if (!current) return current;
  return { ...current, deviceId: await bindIsolatedSession(current.token) };
}

export async function isolatedDeviceHeaders(
  email: string,
): Promise<Record<string, string>> {
  assertIsolatedDatabase();
  const [owner] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email.toLowerCase()))
    .limit(1);
  const token = owner ? credentials.get(owner.id) : undefined;
  return token ? { 'x-device-token': token } : {};
}
