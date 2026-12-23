import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import {
  assertSqliteSchemaCurrent,
  upgradeSqliteDatabase,
} from '../src/db/sqlite/migrate';
import * as t from '../src/db/sqlite/schema';

it('从真实0008迁移保留旧Pro／Max／Lifetime、兑换码及关联赠点，不提前发放AI额度', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'folinel-ai-upgrade-'));
  const baseline = join(directory, 'baseline');
  mkdirSync(join(baseline, 'meta'), { recursive: true });
  const fixture = fileURLToPath(
    new URL('./fixtures/sqlite-pre-ai-journal.json.fixture', import.meta.url),
  );
  copyFileSync(fixture, join(baseline, 'meta/_journal.json'));
  const journal = JSON.parse(readFileSync(fixture, 'utf8')) as {
    entries: { tag: string }[];
  };
  for (const entry of journal.entries)
    copyFileSync(
      fileURLToPath(
        new URL(`../drizzle-sqlite/${entry.tag}.sql`, import.meta.url),
      ),
      join(baseline, `${entry.tag}.sql`),
    );
  const path = join(directory, 'previous.sqlite');
  writeFileSync(path, '');
  const connection = await openSqliteDatabase(path);
  try {
    await migrate(connection.db, { migrationsFolder: baseline });
    const codeId = randomUUID();
    const now = new Date();
    await connection.db
      .insert(t.user)
      .values({ id: 'old', name: '旧账号', email: 'old@example.test' });
    await connection.db.insert(t.membership).values(
      (['pro', 'max', 'lifetime'] as const).map((plan) => ({
        userId: 'old',
        plan,
        expiresAt:
          plan === 'lifetime' ? null : new Date(now.getTime() + 86400000),
      })),
    );
    await connection.db.insert(t.redemptionCode).values({
      id: codeId,
      batchId: randomUUID(),
      codeHash: 'a'.repeat(64),
      codeSuffix: 'AAAA',
      plan: 'lifetime',
      giftPoints: 100,
      createdByUserId: 'old',
      createdAt: now,
      redeemedByUserId: 'old',
      redeemedAt: now,
    });
    await connection.db
      .insert(t.membershipPointGrant)
      .values({ userId: 'old', codeId, points: 100 });
    const snapshot = async () =>
      Promise.all(
        ['user', 'membership', 'redemption_code', 'membership_point_grant'].map(
          async (table) =>
            (
              await connection.client.execute(
                `select * from ${table} order by rowid`,
              )
            ).rows,
        ),
      );
    const before = await snapshot();
    await expect(assertSqliteSchemaCurrent(connection.db)).rejects.toThrow();
    expect(await upgradeSqliteDatabase(path)).toBe(true);
    expect(await upgradeSqliteDatabase(path)).toBe(false);
    await assertSqliteSchemaCurrent(connection.db);
    expect(await snapshot()).toEqual(before);
    expect(await connection.db.select().from(t.aiGiftPeriod)).toEqual([]);
    expect(await connection.db.select().from(t.aiSubscription)).toEqual([]);
    expect(
      (await connection.client.execute('pragma foreign_key_check')).rows,
    ).toEqual([]);
    expect(
      (await connection.client.execute('pragma foreign_keys')).rows[0]?.[0],
    ).toBe(1);
  } finally {
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
