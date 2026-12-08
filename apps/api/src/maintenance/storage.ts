import { and, desc, eq, gt, inArray, lte } from 'drizzle-orm';
import type { Database } from '../db/sqlite/runtime';
import {
  deviceCode,
  libraryChange,
  libraryReceipt,
  libraryRetention,
  session,
  user,
  verification,
} from '../db/sqlite/schema';

import { ensureLibraryRetention } from '../routes/library/retention';

export const retainedChanges = 10_000;

const batchSize = 500;
const ownersPerPass = 50;

// 每个批次复用业务事务队列，删除记录与推进可用游标下界原子提交。
export async function cleanLibraryOwner(
  database: Database,
  owner: string,
  keep = retainedChanges,
) {
  if (!Number.isSafeInteger(keep) || keep < 1)
    throw new Error('Invalid retention count');
  return database.transaction(async (tx) => {
    if (
      !(await tx.select({ id: user.id }).from(user).where(eq(user.id, owner)))
        .length
    )
      return { changes: 0, receipts: 0 };
    const state = await ensureLibraryRetention(tx, owner);
    // 降序 offset 沿现有主键扫描；每轮删除量有上限，不长时间持有写事务。
    const [boundary] = await tx
      .select({ cursor: libraryChange.cursor })
      .from(libraryChange)
      .where(eq(libraryChange.userId, owner))
      .orderBy(desc(libraryChange.cursor))
      .limit(1)
      .offset(keep);
    let changes = 0;
    if (boundary) {
      const rows = await tx
        .select({ cursor: libraryChange.cursor })
        .from(libraryChange)
        .where(
          and(
            eq(libraryChange.userId, owner),
            lte(libraryChange.cursor, boundary.cursor),
          ),
        )
        .orderBy(libraryChange.cursor)
        .limit(batchSize);
      const last = rows.at(-1);
      if (last) {
        await tx
          .delete(libraryChange)
          .where(
            and(
              eq(libraryChange.userId, owner),
              lte(libraryChange.cursor, last.cursor),
            ),
          );
        const floor = BigInt(last.cursor);
        await tx
          .update(libraryRetention)
          .set({
            changeFloor: floor > state.changeFloor ? floor : state.changeFloor,
          })
          .where(eq(libraryRetention.userId, owner));
        changes = rows.length;
      }
    }
    const rows = await tx
      .select({ id: libraryReceipt.operationId })
      .from(libraryReceipt)
      .where(eq(libraryReceipt.userId, owner))
      .orderBy(libraryReceipt.operationId)
      .limit(batchSize);
    if (rows.length)
      await tx.delete(libraryReceipt).where(
        and(
          eq(libraryReceipt.userId, owner),
          inArray(
            libraryReceipt.operationId,
            rows.map((r) => r.id),
          ),
        ),
      );
    const receipts = rows.length;
    return { changes, receipts };
  });
}

export async function cleanExpiredAuthentication(
  database: Database,
  now = new Date(),
) {
  const removed = { verification: 0, deviceCode: 0, session: 0 };
  for (const [key, table] of [
    ['verification', verification],
    ['deviceCode', deviceCode],
    ['session', session],
  ] as const) {
    removed[key] = await database.transaction(async (tx) => {
      const rows = await tx
        .select({ id: table.id })
        .from(table)
        .where(lte(table.expiresAt, now))
        .orderBy(table.expiresAt, table.id)
        .limit(batchSize);
      if (rows.length)
        await tx.delete(table).where(
          inArray(
            table.id,
            rows.map((r) => r.id),
          ),
        );
      return rows.length;
    });
  }
  return removed;
}

export class StorageMaintenance {
  constructor(private readonly database: Database) {}
  private afterOwner = '';
  private timer?: ReturnType<typeof setTimeout>;
  private running: Promise<void> | undefined;
  private stopped = false;

  async runOnce(now = new Date()) {
    await cleanExpiredAuthentication(this.database, now);
    const owners = await this.database.transaction((tx) =>
      tx
        .select({ id: user.id })
        .from(user)
        .where(gt(user.id, this.afterOwner))
        .orderBy(user.id)
        .limit(ownersPerPass),
    );
    for (const owner of owners) {
      if (this.stopped) break;
      await cleanLibraryOwner(this.database, owner.id);
      this.afterOwner = owner.id;
    }
    if (owners.length < ownersPerPass) this.afterOwner = '';
  }

  start() {
    const schedule = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.running = this.runOnce()
          .catch(() => {
            process.stderr.write('存储维护未完成，将在下一轮重试。\n');
          })
          .finally(() => {
            this.running = undefined;
            schedule();
          });
      }, 60_000);
      this.timer.unref();
    };
    schedule();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
