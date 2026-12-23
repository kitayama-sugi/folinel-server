import { inArray, lte } from 'drizzle-orm';
import type { Database } from '../db/sqlite/runtime';
import { deviceCode, session, verification } from '../db/sqlite/schema';
import { releaseExpiredChats } from '../routes/ai-points/service';
import { releaseExpiredVectors } from '../routes/vectors/billing';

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
        .limit(500);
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
  private timer?: ReturnType<typeof setTimeout>;
  private running: Promise<void> | undefined;
  private stopped = false;

  async runOnce(now = new Date()) {
    await cleanExpiredAuthentication(this.database, now);
    await releaseExpiredVectors(this.database, now);
    await releaseExpiredChats(this.database, now);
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
