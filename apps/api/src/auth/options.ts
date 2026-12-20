import type { drizzleAdapter } from '@better-auth/drizzle-adapter';
import type { BetterAuthOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import {
  bearer,
  deviceAuthorization,
  emailOTP,
  openAPI,
} from 'better-auth/plugins';
import { admin } from 'better-auth/plugins/admin';
import { captureEmailChangeCode } from '../email/email-change-delivery';
import { sendRegistrationCode } from '../email/smtp';
import { adminAccessControl, adminRoles } from './permissions';

export const EMAIL_OTP_EXPIRES_IN_SECONDS = 600;
export const EMAIL_OTP_ALLOWED_ATTEMPTS = 5;
type DatabaseHooks = NonNullable<BetterAuthOptions['databaseHooks']>;
type SessionHooks = NonNullable<DatabaseHooks['session']>;
export type SessionCreateHook = NonNullable<
  NonNullable<SessionHooks['create']>['before']
>;

// 项目共用同一认证规则，基础会话由 Better Auth 创建。
export function createAuthOptions(input: {
  database: ReturnType<typeof drizzleAdapter>;
  beforeSessionCreate?: SessionCreateHook;
}) {
  const secret = process.env.BETTER_AUTH_SECRET;
  const baseURL = process.env.BETTER_AUTH_URL;
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET 必须配置为至少 32 个字符。');
  }

  if (!baseURL) {
    throw new Error('BETTER_AUTH_URL 环境变量未配置。');
  }

  return {
    appName: 'Folinel',
    baseURL,
    // 官网与后台都通过同源网关登录；不关闭库的 Origin／CSRF 校验。
    trustedOrigins: [
      ...new Set([
        'https://whispera.ink',
        'https://admin.whispera.ink',
        ...(process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? '')
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ]),
    ],
    basePath: '/api/auth',
    secret,
    logger: { disabled: true },
    // Better Call 的未知异常默认分支仍可能打印 SQL 参数；交给项目边界处理。
    onAPIError: { throw: true },
    database: input.database,
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: true,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: {
      sendOnSignUp: false,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
    },
    session: {
      cookieCache: { enabled: false },
    },
    databaseHooks: {
      ...(input.beforeSessionCreate
        ? {
            session: {
              create: {
                before: input.beforeSessionCreate,
              },
            },
          }
        : {}),
      user: {
        update: {
          before: async (record, context) => {
            // Admin 插件会尝试自动解除过期停用；本项目只允许显式手动恢复。
            if (
              'banned' in record &&
              record.banned === false &&
              context?.path !== '/admin/unban-user'
            )
              throw new APIError('FORBIDDEN', {
                code: 'BANNED_USER',
                message: '当前账号已停用，请联系管理员。',
              });
          },
        },
      },
      verification: {
        create: {
          before: async (record, context) => {
            const serverOnlyEmailCode =
              context?.path === 'virtual:' &&
              (context?.body?.type === 'sign-in' ||
                context?.body?.type === 'forget-password');
            if (
              context?.path !== '/email-otp/request-email-change' &&
              !serverOnlyEmailCode
            )
              return;
            // 原生请求不会轮换同标识旧码；使用库提供的标识，不拼接或折叠用户 ID。
            // 外层事务负责失败恢复；错误计数恢复的路径不轮换旧码。
            await context.context.internalAdapter.deleteVerificationByIdentifier(
              record.identifier,
            );
          },
        },
      },
    },
    plugins: [
      bearer(),
      deviceAuthorization({
        expiresIn: '5m',
        interval: '5s',
        deviceCodeLength: 40,
        userCodeLength: 32,
        verificationUri: 'folinel://login/qr',
        validateClient: (clientId) =>
          clientId === 'folinel-desktop' || clientId === 'folinel-extension',
      }),
      admin({
        ac: adminAccessControl,
        roles: adminRoles,
        defaultRole: 'user',
        adminRoles: ['admin', 'super_admin'],
        bannedUserMessage: '当前账号已停用，请联系管理员。',
      }),
      {
        id: 'private-ban-reason',
        // 官方 schema 扩展只调整输出，不新增字段、迁移或原生入口。
        schema: {
          user: {
            fields: {
              banReason: {
                type: 'string',
                required: false,
                input: false,
                returned: false,
              },
            },
          },
        },
      },
      emailOTP({
        otpLength: 6,
        expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS,
        allowedAttempts: EMAIL_OTP_ALLOWED_ATTEMPTS,
        storeOTP: 'hashed',
        overrideDefaultEmailVerification: false,
        changeEmail: { enabled: true },
        sendVerificationOTP: async ({ email, otp, type }, context) => {
          if (type === 'change-email') {
            captureEmailChangeCode(
              email,
              otp,
              context?.context.session?.user.id,
            );
            return;
          }
          if (type !== 'email-verification') {
            throw new Error('未开放的验证码用途。');
          }
          // 尝试发送时由 SMTP transport 记录本次请求的投递结果。
          await sendRegistrationCode(email, otp);
        },
      }),
      openAPI(),
    ],
  } satisfies BetterAuthOptions;
}
