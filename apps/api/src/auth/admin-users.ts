import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { user } from '../db/sqlite/schema';
import { createTransactionAuth } from './config';
import {
  type AccessFailure,
  AccessRejected,
  canViewUser,
  type ManagementInput,
  requireAdminSession,
} from './management-policy';

const filters = z
  .object({
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0).max(1_000_000),
    email: z.string().max(254).trim().toLowerCase().pipe(z.email()).optional(),
    role: z.enum(['user', 'admin', 'super_admin']).optional(),
    emailVerified: z.boolean().optional(),
    banned: z.boolean().optional(),
    createdFrom: z.iso.datetime({ offset: true }).optional(),
    createdTo: z.iso.datetime({ offset: true }).optional(),
    keyword: z.string().max(100).trim().min(1).optional(),
  })
  .refine(
    ({ createdFrom, createdTo }) =>
      createdFrom === undefined ||
      createdTo === undefined ||
      Date.parse(createdFrom) <= Date.parse(createdTo),
  );
const pageFields = {
  id: user.id,
  email: user.email,
  role: user.role,
  emailVerified: user.emailVerified,
  banned: user.banned,
};
type PageUser = {
  id: string;
  email: string;
  role: 'user' | 'admin' | 'super_admin';
  emailVerified: boolean;
  banned: boolean;
};
type AdminUserPage = {
  users: PageUser[];
  total: number;
  limit: number;
  offset: number;
};
type ListResult =
  | { status: 'listed'; data: AdminUserPage }
  | { status: 'invalid' }
  | AccessFailure;

export async function listAdminUsers(
  input: ManagementInput & z.input<typeof filters>,
  database: Database = db,
): Promise<ListResult> {
  const parsed = filters.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  const filter = parsed.data;
  try {
    return await database.transaction(
      async (transaction): Promise<ListResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const current = await requireAdminSession(scoped, input, {
          user: ['list'],
        });
        if (
          current.user.role === 'admin' &&
          filter.role !== undefined &&
          filter.role !== 'user'
        )
          throw new AccessRejected('forbidden');
        const conditions: Array<SQL | undefined> = [];
        // 范围和全部筛选同时用于本页与 total，不能靠前端过滤管理员资料。
        if (current.user.role === 'admin')
          conditions.push(eq(user.role, 'user'));
        if (filter.email !== undefined)
          conditions.push(eq(user.email, filter.email));
        if (filter.role !== undefined)
          conditions.push(eq(user.role, filter.role));
        if (filter.emailVerified !== undefined)
          conditions.push(eq(user.emailVerified, filter.emailVerified));
        if (filter.banned !== undefined)
          conditions.push(
            filter.banned
              ? eq(user.banned, true)
              : or(eq(user.banned, false), isNull(user.banned)),
          );
        if (filter.createdFrom !== undefined)
          conditions.push(gte(user.createdAt, new Date(filter.createdFrom)));
        if (filter.createdTo !== undefined)
          conditions.push(lte(user.createdAt, new Date(filter.createdTo)));
        const scope = and(...conditions);
        const keyword = filter.keyword?.toLowerCase();
        // SQLite 只折叠 ASCII，基本汉字无需折叠。其它字符（包括嵌入的 NUL）
        // 交给 JS 做完整 Unicode 比较。GLOB 使用固定范围，不接收用户输入。
        const unusual = sql`(${user.name} glob '*[^ -~一-鿿]*' or ${user.email} glob '*[^ -~一-鿿]*'
          or instr(${user.name}, char(0)) or instr(${user.email}, char(0)))`;
        const literal =
          keyword === undefined
            ? undefined
            : sql`(instr(lower(${user.name}), ${keyword}) or instr(lower(${user.email}), ${keyword}))`;
        const matches = (
          record: { name: string; email: string },
          value: string,
        ) =>
          record.name.toLowerCase().includes(value) ||
          record.email.toLowerCase().includes(value);
        const readPage = async () => {
          const exceptions =
            keyword === undefined
              ? []
              : await transaction
                  .select({ id: user.id, name: user.name, email: user.email })
                  .from(user)
                  .where(and(scope, unusual))
                  .limit(257);
          if (keyword === undefined || exceptions.length <= 256) {
            const ids =
              keyword === undefined
                ? []
                : exceptions
                    .filter((row) => matches(row, keyword))
                    .map((row) => row.id);
            const where = and(
              scope,
              keyword === undefined
                ? undefined
                : or(
                    exceptions.length
                      ? and(sql`not ${unusual}`, literal)
                      : literal,
                    ids.length ? inArray(user.id, ids) : undefined,
                  ),
            );
            const records = await transaction
              .select(pageFields)
              .from(user)
              .where(where)
              .orderBy(asc(user.id))
              .limit(filter.limit)
              .offset(filter.offset);
            const [totalRow] = await transaction
              .select({ total: count() })
              .from(user)
              .where(where);
            return { records, totalRow };
          }
          // 特殊字符记录很多时限制绑定参数和内存，仍由 SQL 先排除普通未命中行。
          const records: Array<{
            id: string;
            email: string;
            role: PageUser['role'];
            emailVerified: boolean;
            banned: boolean | null;
          }> = [];
          let total = 0;
          let afterId: string | undefined;
          while (true) {
            const batch = await transaction
              .select({ ...pageFields, name: user.name })
              .from(user)
              .where(
                and(
                  scope,
                  or(literal, unusual),
                  afterId === undefined ? undefined : gt(user.id, afterId),
                ),
              )
              .orderBy(asc(user.id))
              .limit(256);
            for (const { name, ...record } of batch) {
              if (!matches({ name, email: record.email }, keyword)) continue;
              if (total >= filter.offset && records.length < filter.limit)
                records.push(record);
              total += 1;
            }
            if (batch.length < 256) break;
            const nextId = batch.at(-1)?.id;
            if (!nextId || nextId === afterId)
              throw new Error('用户关键词查询分页未前进。');
            afterId = nextId;
          }
          return { records, totalRow: { total } };
        };
        const { records, totalRow } = await readPage();
        if (
          !totalRow ||
          !Number.isSafeInteger(totalRow.total) ||
          totalRow.total < records.length ||
          records.length > filter.limit
        )
          throw new Error('用户查询的分页结果异常。');
        const users = records.map((record): PageUser => {
          if (
            !canViewUser(current.user.role, record.role) ||
            (filter.email !== undefined && record.email !== filter.email)
          )
            throw new Error('用户查询结果超出授权范围。');
          return { ...record, banned: record.banned ?? false };
        });
        return {
          status: 'listed',
          data: {
            users,
            total: totalRow.total,
            limit: filter.limit,
            offset: filter.offset,
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

type UserDetail = PageUser & {
  name: string;
  image: string | null;
  createdAt: string;
  updatedAt: string;
  banReason: string | null;
  banExpires: string | null;
};
type DetailResult =
  | { status: 'found'; data: UserDetail }
  | { status: 'invalid' | 'missing' }
  | AccessFailure;

export async function getAdminUser(
  input: ManagementInput & { targetUserId: string },
  database: Database = db,
): Promise<DetailResult> {
  if (!z.string().min(1).max(128).safeParse(input.targetUserId).success)
    return { status: 'invalid' };
  try {
    return await database.transaction(
      async (transaction): Promise<DetailResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const current = await requireAdminSession(scoped, input, {
          user: ['get'],
        });
        const [target] = await transaction
          .select({
            ...pageFields,
            name: user.name,
            image: user.image,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            banReason: user.banReason,
            banExpires: user.banExpires,
          })
          .from(user)
          .where(eq(user.id, input.targetUserId))
          .limit(1);
        if (!target) return { status: 'missing' };
        if (!canViewUser(current.user.role, target.role))
          throw new AccessRejected('forbidden');
        return {
          status: 'found',
          data: {
            ...target,
            banned: target.banned ?? false,
            createdAt: target.createdAt.toISOString(),
            updatedAt: target.updatedAt.toISOString(),
            banExpires: target.banExpires?.toISOString() ?? null,
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}
