import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import * as schema from '../db/sqlite/schema';
import {
  assertDeviceLoginSaved,
  bindLoginDevice,
  createDeviceLoginAttempt,
  type DeviceLoginAttempt,
  DeviceLoginError,
  enforceDevicePolicy,
  recordDeviceLogin,
} from './login-devices';
import { createAuthOptions } from './options';

export {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  EMAIL_OTP_EXPIRES_IN_SECONDS,
} from './options';

// 发布源码已核验：规范化 options 会被复制，但原数据库 adapter 身份保持不变。
// 每个事务认证实例独有的服务端状态，不读取请求正文或客户端声明的角色。
const deviceLoginBindings = new WeakMap<
  object,
  {
    database: import('../db/sqlite/client').SqliteTransaction;
    attempt: DeviceLoginAttempt;
  }
>();

export const auth = betterAuth(
  createAuthOptions({
    database: drizzleAdapter(drizzle.mock({ schema }), {
      provider: 'sqlite',
      schema,
    }),
    beforeSessionCreate: async (record, context) => {
      if (context?.request) context.setHeader('cache-control', 'no-store');
      const adapter = context?.context.options.database;
      const binding =
        adapter &&
        (typeof adapter === 'object' || typeof adapter === 'function')
          ? deviceLoginBindings.get(adapter)
          : undefined;
      if (binding)
        return {
          data: {
            ...record,
            deviceId: await bindLoginDevice(
              binding.database,
              record.userId,
              binding.attempt,
            ),
          },
        };
      // 受控 server-only 调用可产生存量测试／内部会话，但无绑定不能过公开认证检查。
      if (context?.request)
        throw new APIError('FORBIDDEN', {
          code: 'DEVICE_BINDING_REQUIRED',
          message: '请使用项目的设备绑定登录入口。',
        });
    },
  }),
);

export function createTransactionAuth(
  database: import('../db/sqlite/client').SqliteTransaction,
  options: {
    readOnlySession?: boolean;
    disableVerificationCleanup?: boolean;
    deviceLogin?: DeviceLoginAttempt;
  } = {},
) {
  const currentOptions: BetterAuthOptions = auth.options;
  const adapter = drizzleAdapter(database, { provider: 'sqlite', schema });
  if (options.deviceLogin)
    deviceLoginBindings.set(adapter, {
      database,
      attempt: options.deviceLogin,
    });
  // 调用方先开启事务；认证库的读写复用同一连接，异常不进入库日志。
  return betterAuth({
    ...auth.options,
    database: adapter,
    logger: { disabled: true },
    ...(options.disableVerificationCleanup
      ? {
          verification: {
            ...currentOptions.verification,
            disableCleanup: true,
          },
        }
      : {}),
    ...(options.readOnlySession
      ? {
          session: {
            ...auth.options.session,
            disableSessionRefresh: true,
            deferSessionRefresh: true,
          },
        }
      : {}),
  });
}

export const authOpenApiSchema = await auth.api.generateOpenAPISchema();

export async function enforceSessionDevicePolicy(
  headers: Headers,
  database: Database = db,
) {
  const input = {
    headers,
    query: { disableCookieCache: true, disableRefresh: true },
  };
  return database.transaction(async (transaction) => {
    const initial = await createTransactionAuth(transaction, {
      readOnlySession: true,
    }).api.getSession(input);
    if (!initial) return { checked: false, valid: false };
    const [owner] = await transaction
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.id, initial.user.id))
      .limit(1);
    if (!owner) return { checked: true, valid: false };
    const current = await createTransactionAuth(transaction, {
      readOnlySession: true,
    }).api.getSession(input);
    if (!current || current.user.id !== owner.id)
      return { checked: true, valid: false };
    const result = await enforceDevicePolicy(transaction, owner.id);
    return {
      checked: true,
      valid:
        !result.removed.has(current.session.id) &&
        Boolean(current.session.deviceId) &&
        current.session.expiresAt.getTime() > Date.now(),
    };
  });
}

const allowedAuthRoutes = new Set([
  'POST /sign-in/email',
  'GET /get-session',
  'POST /sign-out',
]);

const passwordSignInInput = z.object({
  email: z.email(),
  password: z.string().max(128),
});
const passwordSignInResult = z.object({
  token: z.string().min(1),
  user: z.object({ id: z.string().min(1) }),
});
class SignInRejected extends Error {
  constructor(readonly response: Response) {
    super('密码登录未完成。');
  }
}
async function runNativeAuthHandler(
  handler: typeof auth.handler,
  request: Request,
): Promise<Response> {
  let response: Response;
  try {
    response = await handler(request);
  } catch (error) {
    if (!(error instanceof APIError) || error.statusCode >= 500) throw error;
    // 预期认证错误仍遵循原生契约；未知错误不能在库路由里打印或回显。
    response = Response.json(error.body, { status: error.statusCode });
  }
  if (response.status >= 500) throw new Error('认证库未完成请求。');
  response.headers.set('cache-control', 'no-store');
  if (response.status >= 400) {
    response.headers.delete('set-cookie');
    response.headers.delete('set-auth-token');
    response.headers.delete('set-device-token');
  }
  return response;
}
async function handlePasswordSignIn(request: Request): Promise<Response> {
  let attempt: DeviceLoginAttempt;
  try {
    attempt = createDeviceLoginAttempt(request.headers.get('x-device-token'));
  } catch (error) {
    if (!(error instanceof DeviceLoginError)) throw error;
    return Response.json(
      { error: error.body },
      { status: 422, headers: { 'cache-control': 'no-store' } },
    );
  }
  let body: unknown;
  try {
    body =
      request.headers
        .get('content-type')
        ?.split(';')[0]
        ?.trim()
        .toLowerCase() === 'application/x-www-form-urlencoded'
        ? Object.fromEntries(await request.clone().formData())
        : await request.clone().json();
  } catch {
    return db.transaction((transaction) =>
      runNativeAuthHandler(createTransactionAuth(transaction).handler, request),
    );
  }
  const parsed = passwordSignInInput.safeParse(body);
  // 1.7.18 原生支持 JSON／表单；无效参数仍交给原 handler，创建前 hook 不容许未绑定会话。
  if (!parsed.success)
    return db.transaction((transaction) =>
      runNativeAuthHandler(createTransactionAuth(transaction).handler, request),
    );
  try {
    return await db.transaction(async (transaction) => {
      // 先锁用户再由库读／验证密码和建会话，避免在途旧密码登录跨过改密码撤销。
      const [locked] = await transaction
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.email, parsed.data.email.toLowerCase()))
        .limit(1);
      const scoped = createTransactionAuth(transaction, {
        deviceLogin: attempt,
      });
      const response = await runNativeAuthHandler(scoped.handler, request);
      response.headers.set('cache-control', 'no-store');
      if (response.status >= 400) {
        response.headers.delete('set-cookie');
        response.headers.delete('set-auth-token');
        response.headers.delete('set-device-token');
        const failure = await response
          .clone()
          .json()
          .catch(() => null);
        if (
          attempt.limitRejected &&
          !attempt.binding &&
          response.status === 409 &&
          failure &&
          typeof failure === 'object' &&
          'code' in failure &&
          failure.code === 'DEVICE_LIMIT_REACHED'
        )
          return response;
        throw new SignInRejected(response);
      }
      const result = passwordSignInResult.safeParse(
        await response.clone().json(),
      );
      const bearer = response.headers.get('set-auth-token');
      const current = bearer
        ? await scoped.api.getSession({
            headers: new Headers({ authorization: `Bearer ${bearer}` }),
            query: { disableCookieCache: true, disableRefresh: true },
          })
        : null;
      if (
        !locked ||
        !result.success ||
        result.data.user.id !== locked.id ||
        !current ||
        current.user.id !== locked.id ||
        current.session.token !== result.data.token
      )
        throw new Error('密码登录主体与事务锁或已保存会话不符。');
      await recordDeviceLogin(transaction, attempt);
      await assertDeviceLoginSaved(transaction, attempt, current.session.id);
      if (!attempt.binding) throw new Error('密码登录缺少设备凭据。');
      response.headers.set('set-device-token', attempt.binding.token);
      const exposed = new Set(
        (response.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .map((field) => field.trim())
          .filter(Boolean),
      );
      exposed.add('set-device-token');
      response.headers.set(
        'access-control-expose-headers',
        [...exposed].join(', '),
      );
      // 保留库原响应；数据库确认提交前，不把 Cookie／Bearer 交给客户端。
      return response;
    });
  } catch (error) {
    if (error instanceof SignInRejected) return error.response;
    if (error instanceof DeviceLoginError)
      return Response.json(error.body, {
        status: error.statusCode,
        headers: { 'cache-control': 'no-store' },
      });
    throw error;
  }
}

export const authHandler: typeof auth.handler = async (request) => {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname.slice('/api/auth'.length)}`;

  if (!allowedAuthRoutes.has(route)) {
    return Promise.resolve(
      Response.json(
        { error: { code: 'NOT_FOUND', message: '接口不存在。' } },
        { status: 404 },
      ),
    );
  }

  if (route === 'POST /sign-in/email') return handlePasswordSignIn(request);
  if (route === 'GET /get-session')
    await enforceSessionDevicePolicy(request.headers);
  return db.transaction((transaction) =>
    runNativeAuthHandler(createTransactionAuth(transaction).handler, request),
  );
};
