import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { SqliteExecutor } from '../db/sqlite/client';
import type { Database } from '../db/sqlite/runtime';
import * as schema from '../db/sqlite/schema';
import { createTransactionAuth } from './config';
import { isEmailDomainBlocked } from './email-domain-policy';

export const bootstrapEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254));
export const bootstrapPasswordSchema = z.string().min(8).max(128);

const bootstrapInputSchema = z.object({
  email: bootstrapEmailSchema,
  password: bootstrapPasswordSchema,
});

const messages = {
  INVALID_INPUT: '邮箱格式或密码长度不符合要求。',
  SUPER_ADMIN_EXISTS: '数据库中已有超级管理员，不能重复初始化。',
  EMAIL_ALREADY_USED:
    '邮箱已被使用，请选择新邮箱；此命令不会提权或覆盖已有账号。',
  EMAIL_DOMAIN_BLOCKED: '此邮箱域名暂不支持创建新账号，请使用其他邮箱。',
} as const;

export class SuperAdminBootstrapError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'SuperAdminBootstrapError';
  }
}

export async function hasSuperAdmin(
  database: SqliteExecutor,
): Promise<boolean> {
  const [existing] = await database
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.role, 'super_admin'))
    .limit(1);
  return existing !== undefined;
}

export async function initializeSuperAdmin(
  database: Database,
  input: { email: string; password: string },
) {
  const parsed = bootstrapInputSchema.safeParse(input);
  if (!parsed.success) throw new SuperAdminBootstrapError('INVALID_INPUT');
  const { email, password } = parsed.data;

  return database.transaction(async (transaction) => {
    // 锁与写入共用本次事务；等待锁后必须重新查询，不能依赖交互前的检查。
    if (await hasSuperAdmin(transaction)) {
      throw new SuperAdminBootstrapError('SUPER_ADMIN_EXISTS');
    }
    const [existing] = await transaction
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(sql`lower(${schema.user.email}) = ${email}`)
      .limit(1);
    if (existing) throw new SuperAdminBootstrapError('EMAIL_ALREADY_USED');
    if (await isEmailDomainBlocked(email, transaction)) {
      throw new SuperAdminBootstrapError('EMAIL_DOMAIN_BLOCKED');
    }

    // 复用当前认证配置，但所有 Better Auth 写入必须绑定到这条事务连接。
    const bootstrapAuth = createTransactionAuth(transaction);
    const { user } = await bootstrapAuth.api.createUser({
      body: {
        email,
        password,
        name: email.slice(0, email.lastIndexOf('@')),
        role: 'super_admin',
        data: { emailVerified: true },
      },
    });
    return { id: user.id, email, role: 'super_admin' as const };
  });
}
