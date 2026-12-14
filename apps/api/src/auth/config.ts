import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { z } from 'zod';
import { db } from '../db/sqlite/runtime';
import * as schema from '../db/sqlite/schema';
import { createAuthOptions } from './options';
import { createTransactionSessionReader } from './session-reader';

export {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  EMAIL_OTP_EXPIRES_IN_SECONDS,
} from './options';

export const auth = betterAuth(
  createAuthOptions({
    database: drizzleAdapter(drizzle.mock({ schema }), {
      provider: 'sqlite',
      schema,
    }),
  }),
);

export const readTransactionSession = createTransactionSessionReader(
  auth.options,
);

export function createTransactionAuth(
  database: import('../db/sqlite/client').SqliteTransaction,
  options: {
    readOnlySession?: boolean;
    disableVerificationCleanup?: boolean;
  } = {},
) {
  const currentOptions: BetterAuthOptions = auth.options;
  const adapter = drizzleAdapter(database, { provider: 'sqlite', schema });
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
  }
  return response;
}
async function handlePasswordSignIn(request: Request): Promise<Response> {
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
  // 1.7.18 原生支持 JSON／表单；无效参数仍交给原 handler。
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
      const scoped = createTransactionAuth(transaction);
      const response = await runNativeAuthHandler(scoped.handler, request);
      response.headers.set('cache-control', 'no-store');
      if (response.status >= 400) {
        response.headers.delete('set-cookie');
        response.headers.delete('set-auth-token');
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
      // 保留库原响应；数据库确认提交前，不把 Cookie／Bearer 交给客户端。
      return response;
    });
  } catch (error) {
    if (error instanceof SignInRejected) return error.response;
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
  return db.transaction((transaction) =>
    runNativeAuthHandler(createTransactionAuth(transaction).handler, request),
  );
};
