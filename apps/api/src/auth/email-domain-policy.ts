import { asc, eq, inArray } from 'drizzle-orm';
import type { SqliteExecutor } from '../db/sqlite/client';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, blockedEmailDomain, user } from '../db/sqlite/schema';
import { auth } from './config';
import {
  blockedEmailDomainSchema,
  normalizeEmailDomain,
} from './email-domain-validation';

type CreateBlockedEmailDomainResult =
  | { status: 'created'; domain: string }
  | { status: 'invalid' | 'duplicate' | 'forbidden' };

type DeleteBlockedEmailDomainResult =
  | { status: 'deleted'; domain: string }
  | { status: 'invalid' | 'missing' | 'forbidden' };

async function authorizeBlockedEmailDomainChange(
  transaction: SqliteExecutor,
  actorUserId: string,
  action: 'create' | 'delete',
): Promise<boolean> {
  // 新增和删除都锁住当前操作者，授权变化和配置写入不能交叉提交。
  const [actor] = await transaction
    .select({ role: user.role, banned: user.banned })
    .from(user)
    .where(eq(user.id, actorUserId))
    .limit(1);
  if (actor?.role !== 'super_admin' || actor.banned) return false;

  const permission = await auth.api.userHasPermission({
    body: {
      role: actor.role,
      permissions: { management: ['access'], blockedEmailDomain: [action] },
    },
  });
  return permission.success;
}

export async function createBlockedEmailDomain(
  input: { domain: string; actorUserId: string },
  database: Database = db,
): Promise<CreateBlockedEmailDomainResult> {
  const parsed = blockedEmailDomainSchema.safeParse(input.domain);
  if (!parsed.success) return { status: 'invalid' };

  return database.transaction(async (transaction) => {
    const authorized = await authorizeBlockedEmailDomainChange(
      transaction,
      input.actorUserId,
      'create',
    );
    if (!authorized) {
      return { status: 'forbidden' };
    }

    const [created] = await transaction
      .insert(blockedEmailDomain)
      .values({ domain: parsed.data })
      .onConflictDoNothing({ target: blockedEmailDomain.domain })
      .returning({ domain: blockedEmailDomain.domain });
    if (!created) return { status: 'duplicate' };

    // 只有真实新增才记成功审计；任意写入失败由 Drizzle 回滚整笔事务。
    await transaction.insert(auditEvent).values({
      actorUserId: input.actorUserId,
      eventType: 'blocked_email_domain.created',
      target: created.domain,
      outcome: 'success',
    });
    return { status: 'created', domain: created.domain };
  });
}

export async function deleteBlockedEmailDomain(
  input: { domain: string; actorUserId: string },
  database: Database = db,
): Promise<DeleteBlockedEmailDomainResult> {
  const parsed = blockedEmailDomainSchema.safeParse(input.domain);
  if (!parsed.success) return { status: 'invalid' };

  return database.transaction(async (transaction) => {
    const authorized = await authorizeBlockedEmailDomainChange(
      transaction,
      input.actorUserId,
      'delete',
    );
    if (!authorized) {
      return { status: 'forbidden' };
    }
    // 由 DELETE RETURNING 判断实际删除结果，不先查询，也不展开子域名。
    const [deleted] = await transaction
      .delete(blockedEmailDomain)
      .where(eq(blockedEmailDomain.domain, parsed.data))
      .returning({ domain: blockedEmailDomain.domain });
    if (!deleted) return { status: 'missing' };

    // 仅追加删除审计；写入失败会回滚规则删除，历史审计始终保留。
    await transaction.insert(auditEvent).values({
      actorUserId: input.actorUserId,
      eventType: 'blocked_email_domain.deleted',
      target: deleted.domain,
      outcome: 'success',
    });
    return { status: 'deleted', domain: deleted.domain };
  });
}

export async function listBlockedEmailDomains(database: Database = db) {
  return database.transaction((transaction) =>
    transaction
      .select({ domain: blockedEmailDomain.domain })
      .from(blockedEmailDomain)
      .orderBy(asc(blockedEmailDomain.domain)),
  );
}

export async function isEmailDomainBlocked(
  email: string,
  database: SqliteExecutor,
): Promise<boolean> {
  const domain = normalizeEmailDomain(email.slice(email.lastIndexOf('@') + 1));
  const labels = domain.split('.');
  const domains = labels.map((_, index) => labels.slice(index).join('.'));

  const [match] = await database
    .select({ domain: blockedEmailDomain.domain })
    .from(blockedEmailDomain)
    .where(inArray(blockedEmailDomain.domain, domains))
    .limit(1);

  return match !== undefined;
}
