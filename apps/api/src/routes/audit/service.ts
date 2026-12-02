import { and, eq, gte, lte, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import {
  type AccessFailure,
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { Database } from '../../db/sqlite/runtime';
import { db } from '../../db/sqlite/runtime';
import { auditEvent } from '../../db/sqlite/schema';

const filterTime = z.iso
  .datetime({ offset: true })
  .max(29)
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/,
  )
  .refine(
    (value) =>
      Date.parse(value) >= Date.parse('0001-01-01T00:00:00Z') &&
      Date.parse(value) <= Date.parse('9999-12-31T23:59:59.999Z'),
  );
const filtersModel = z
  .object({
    limit: z.number().int().min(1).max(100),
    cursor: z.string().min(1).max(256).optional(),
    eventType: z.string().min(1).max(100).optional(),
    actorUserId: z.string().min(1).max(128).optional(),
    createdFrom: filterTime.optional(),
    createdTo: filterTime.optional(),
  })
  .refine(
    ({ createdFrom, createdTo }) =>
      createdFrom === undefined ||
      createdTo === undefined ||
      Date.parse(createdFrom) <= Date.parse(createdTo),
  );
const cursorModel = z
  .object({
    createdAt: z.iso
      .datetime({ precision: 6 })
      .length(27)
      .refine((value) => !value.startsWith('0000-')),
    id: z.uuid().transform((value) => value.toLowerCase()),
  })
  .strict();
export type AuditFilters = z.input<typeof filtersModel>;
type AuditEventView = {
  id: string;
  actorUserId: string;
  eventType: string;
  target: string;
  outcome: string;
  createdAt: string;
};
type AuditResult =
  | {
      status: 'listed';
      data: {
        events: AuditEventView[];
        limit: number;
        nextCursor: string | null;
      };
    }
  | { status: 'invalid' }
  | AccessFailure;
function readCursor(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) return null;
  try {
    const result = cursorModel.safeParse(JSON.parse(bytes.toString('utf8')));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export async function listAuditEvents(
  input: ManagementInput & { filters: AuditFilters },
  database: Database = db,
): Promise<AuditResult> {
  const parsed = filtersModel.safeParse(input.filters);
  if (!parsed.success) return { status: 'invalid' };
  const filter = parsed.data;
  const cursor =
    filter.cursor === undefined ? undefined : readCursor(filter.cursor);
  if (cursor === null) return { status: 'invalid' };
  try {
    return await database.transaction(
      async (transaction): Promise<AuditResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
          disableVerificationCleanup: true,
        });
        const current = await requireAdminSession(scoped, input, {
          auditEvent: ['list'],
        });
        if (current.user.role !== 'super_admin')
          throw new AccessRejected('forbidden');
        const conditions: Array<SQL | undefined> = [];
        if (filter.actorUserId !== undefined)
          conditions.push(eq(auditEvent.actorUserId, filter.actorUserId));
        if (filter.eventType !== undefined)
          conditions.push(eq(auditEvent.eventType, filter.eventType));
        if (filter.createdFrom !== undefined)
          conditions.push(
            gte(
              auditEvent.createdAt,
              new Date(filter.createdFrom).toISOString().replace('Z', '000Z'),
            ),
          );
        if (filter.createdTo !== undefined)
          conditions.push(
            lte(
              auditEvent.createdAt,
              new Date(filter.createdTo).toISOString().replace('Z', '000Z'),
            ),
          );
        // 使用参数化原始时间保留微秒；游标只是查询边界，不能绕过上述认证。
        if (cursor)
          conditions.push(
            sql`(${auditEvent.createdAt}, ${auditEvent.id}) < (${cursor.createdAt}, ${cursor.id})`,
          );
        const records = await transaction
          .select({
            id: auditEvent.id,
            actorUserId: auditEvent.actorUserId,
            eventType: auditEvent.eventType,
            target: auditEvent.target,
            outcome: auditEvent.outcome,
            createdAt: auditEvent.createdAt,
          })
          .from(auditEvent)
          .where(and(...conditions))
          .orderBy(
            sql`${auditEvent.createdAt} desc nulls last`,
            sql`${auditEvent.id} desc nulls last`,
          )
          .limit(filter.limit + 1);
        const events = records.slice(0, filter.limit);
        const last = events.at(-1);
        const nextCursor =
          records.length > filter.limit && last
            ? Buffer.from(
                JSON.stringify({ createdAt: last.createdAt, id: last.id }),
              ).toString('base64url')
            : null;
        return {
          status: 'listed',
          data: { events, limit: filter.limit, nextCursor },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}
