import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import * as schema from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import {
  finishWalletRequestInTransaction,
  giftCycle,
  grantPurchaseInTransaction,
  readWallet,
  reserveWalletInTransaction,
  WalletServiceError,
} from '../src/routes/ai-wallet/service';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const now = new Date('2026-12-20T04:00:00Z');
const config = { monthlyGiftUnits: 1000 };
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-ai-wallet-'));
  const path = join(directory, 'wallet.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  await store.transaction(async (tx) => {
    await tx
      .insert(schema.user)
      .values({ id: 'owner', name: '测试', email: 'wallet@example.test' });
    await tx.insert(schema.membership).values({
      userId: 'owner',
      plan: 'pro_plus',
      expiresAt: new Date('2027-01-01T00:00:00Z'),
      createdAt: new Date('2026-11-30T04:00:00Z'),
    });
  });
});
afterEach(async () => {
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('AI 钱包隔离 SQLite', () => {
  it('按上海会员日锚点计算周期', () => {
    const cycle = giftCycle(new Date('2026-11-30T04:00:00Z'), now);
    expect(cycle.startsAt.toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(cycle.endsAt.toISOString()).toBe('2026-12-30T04:00:00.000Z');
  });
  it('幂等购买点入账，赠点优先预留/结算/释放且流水不含正文', async () => {
    await store.transaction(async (tx) => {
      await grantPurchaseInTransaction(tx, 'owner', 500, 'purchase-1', now);
      await grantPurchaseInTransaction(tx, 'owner', 500, 'purchase-1', now);
    });
    const input = {
      userId: 'owner',
      idempotencyKey: 'req-1',
      inputUnits: 200,
      outputLimitUnits: 300,
      category: 'generation' as const,
    };
    const reserved = await store.transaction((tx) =>
      reserveWalletInTransaction(tx, input, now, config),
    );
    expect(reserved.request.reservedGiftUnits).toBe(500);
    expect(reserved.request.reservedPurchasedUnits).toBe(0);
    expect(
      (
        await store.transaction((tx) =>
          reserveWalletInTransaction(tx, input, now, config),
        )
      ).replayed,
    ).toBe(true);
    await store.transaction((tx) =>
      finishWalletRequestInTransaction(
        tx,
        'owner',
        'req-1',
        'settle',
        100,
        now,
      ),
    );
    const balance = await store.transaction((tx) =>
      readWallet(tx, 'owner', now, config),
    );
    expect(balance.period?.remainingUnits).toBe(700);
    expect(balance.purchasedUnits).toBe(500);
    const ledger = await store.transaction((tx) =>
      tx.select().from(schema.aiWalletLedger),
    );
    expect(JSON.stringify(ledger)).not.toContain('正文');
    const second = await store.transaction((tx) =>
      reserveWalletInTransaction(
        tx,
        {
          userId: 'owner',
          idempotencyKey: 'req-2',
          inputUnits: 100,
          outputLimitUnits: 100,
          category: 'embedding_query',
        },
        now,
        config,
      ),
    );
    await store.transaction((tx) =>
      finishWalletRequestInTransaction(tx, 'owner', 'req-2', 'release', 0, now),
    );
    expect(second.request.state).toBe('reserved');
    expect(
      (await store.transaction((tx) => readWallet(tx, 'owner', now, config)))
        .period?.remainingUnits,
    ).toBe(700);
  });
  it('跨月结算不返还过期赠点，购买点保留', async () => {
    const next = new Date('2026-12-30T04:00:00Z');
    await store.transaction(async (tx) => {
      await grantPurchaseInTransaction(tx, 'owner', 500, 'purchase-cross', now);
      await reserveWalletInTransaction(
        tx,
        {
          userId: 'owner',
          idempotencyKey: 'cross',
          inputUnits: 250,
          outputLimitUnits: 1000,
          category: 'generation',
        },
        now,
        config,
      );
    });
    const balance = await store.transaction(async (tx) => {
      await readWallet(tx, 'owner', next, config);
      const finished = await finishWalletRequestInTransaction(
        tx,
        'owner',
        'cross',
        'settle',
        251,
        next,
      );
      expect(finished.chargedGiftUnits).toBe(501);
      expect(finished.chargedPurchasedUnits).toBe(0);
      return readWallet(tx, 'owner', next, config);
    });
    expect(balance).toMatchObject({
      giftUnits: 1000,
      purchasedUnits: 500,
      reservedGiftUnits: 0,
      reservedPurchasedUnits: 0,
    });
  });
  it('流水汇总精确等于可用余额，余额不足抛出类型化 WalletServiceError', async () => {
    await store.transaction(async (tx) => {
      await grantPurchaseInTransaction(
        tx,
        'owner',
        400,
        'purchase-reconcile',
        now,
      );
      await reserveWalletInTransaction(
        tx,
        {
          userId: 'owner',
          idempotencyKey: 'settle-partial',
          inputUnits: 200,
          outputLimitUnits: 1000,
          category: 'generation',
        },
        now,
        config,
      );
      await finishWalletRequestInTransaction(
        tx,
        'owner',
        'settle-partial',
        'settle',
        100,
        now,
      );
      await reserveWalletInTransaction(
        tx,
        {
          userId: 'owner',
          idempotencyKey: 'release-all',
          inputUnits: 100,
          outputLimitUnits: 800,
          category: 'generation',
        },
        now,
        config,
      );
      await finishWalletRequestInTransaction(
        tx,
        'owner',
        'release-all',
        'release',
        0,
        now,
      );
    });
    const balance = await store.transaction((tx) =>
      readWallet(tx, 'owner', now, config),
    );
    const ledger = await store.transaction((tx) =>
      tx.select().from(schema.aiWalletLedger),
    );
    const giftSum = ledger.reduce((sum, row) => sum + row.giftDelta, 0);
    const purchasedSum = ledger.reduce(
      (sum, row) => sum + row.purchasedDelta,
      0,
    );
    expect(giftSum).toBe(balance.giftUnits);
    expect(purchasedSum).toBe(balance.purchasedUnits);
    await expect(
      store.transaction((tx) =>
        reserveWalletInTransaction(
          tx,
          {
            userId: 'owner',
            idempotencyKey: 'too-much',
            inputUnits: 2000,
            outputLimitUnits: 0,
            category: 'generation',
          },
          now,
          config,
        ),
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WalletServiceError &&
        error.code === 'INSUFFICIENT_BALANCE',
    );
  });
});
