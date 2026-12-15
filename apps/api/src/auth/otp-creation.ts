import { eq, inArray, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../db/sqlite/client';
import { verification } from '../db/sqlite/schema';
import type { createTransactionAuth } from './config';
import { EMAIL_OTP_EXPIRES_IN_SECONDS } from './options';
import { readStoredOtpState } from './otp-attempts';

type Scoped = ReturnType<typeof createTransactionAuth>;
type RecordRow = typeof verification.$inferSelect;
const sending = new Set<string>();

// 单实例内仅互斥相同用途和收件人（换邮按账号），不让 SMTP 占用数据库队列。
export async function withDeliverySlot<T>(
  work: (reserve: (key: string) => boolean) => Promise<T>,
): Promise<T> {
  let reserved: string | undefined;
  try {
    return await work((key) => {
      if (reserved || sending.has(key)) return false;
      sending.add(key);
      reserved = key;
      return true;
    });
  } finally {
    if (reserved) sending.delete(reserved);
  }
}

// 在保存点内执行官方生成、哈希和轮换 hook。仅带出数据，不能复用已结束的事务。
export async function prepareEmailOtp(
  tx: SqliteTransaction,
  scoped: Scoped,
  identifier: string,
  generate: () => Promise<string>,
) {
  const { internalAdapter: adapter } = await scoped.$context;
  const expiresAt = new Date(Date.now() + EMAIL_OTP_EXPIRES_IN_SECONDS * 1000);
  await tx.run(sql`savepoint prepare_otp`);
  const rows: RecordRow[] = [];
  const create = adapter.createVerificationValue;
  adapter.createVerificationValue = async (...args) => {
    const row = await create(...args);
    if (!row || row.identifier !== args[0].identifier)
      throw new Error('验证码保存失败。');
    rows.push(row);
    return row;
  };
  let code: string;
  try {
    code = await generate();
    await adapter.deleteVerificationByIdentifier(identifier);
    await adapter.createVerificationValue({
      identifier,
      value: 'cooldown',
      expiresAt,
    });
  } finally {
    adapter.createVerificationValue = create;
  }
  const [otp, interval] = rows;
  if (
    !otp ||
    !interval ||
    rows.length !== 2 ||
    !/^\d{6}$/.test(code) ||
    otp.identifier === identifier ||
    readStoredOtpState(otp.value).attempts !== 0 ||
    !(otp.expiresAt.getTime() >= expiresAt.getTime()) ||
    interval.identifier !== identifier ||
    interval.value !== 'cooldown' ||
    interval.expiresAt.getTime() !== expiresAt.getTime() ||
    !(
      interval.createdAt.getTime() >=
        expiresAt.getTime() - EMAIL_OTP_EXPIRES_IN_SECONDS * 1000 &&
      interval.createdAt.getTime() <= Date.now()
    )
  )
    throw new Error('库未生成符合配置的验证码或发送间隔。');
  await verifyRows(tx, rows);
  await tx.run(sql`rollback to prepare_otp`);
  await tx.run(sql`release prepare_otp`);
  return {
    code,
    rows,
    expiresAt,
    identifier,
    previous: await intervalId(tx, identifier),
  };
}

async function intervalId(tx: SqliteTransaction, identifier: string) {
  const [row] = await tx
    .select({ id: verification.id, expiresAt: verification.expiresAt })
    .from(verification)
    .where(eq(verification.identifier, identifier))
    .limit(1);
  return row && row.expiresAt.getTime() > Date.now() ? row.id : null;
}

async function verifyRows(tx: SqliteTransaction, rows: RecordRow[]) {
  const saved = await tx
    .select()
    .from(verification)
    .where(
      inArray(
        verification.identifier,
        rows.map((row) => row.identifier),
      ),
    );
  if (
    saved.length !== rows.length ||
    !rows.every((row) =>
      saved.some(
        (actual) =>
          actual.id === row.id &&
          actual.identifier === row.identifier &&
          actual.value === row.value &&
          actual.expiresAt.getTime() === row.expiresAt.getTime() &&
          actual.createdAt.getTime() === row.createdAt.getTime(),
      ),
    )
  )
    throw new Error('验证码或发送间隔保存失败。');
}

export async function publishEmailOtp(
  tx: SqliteTransaction,
  prepared: Awaited<ReturnType<typeof prepareEmailOtp>>,
) {
  if (prepared.expiresAt.getTime() <= Date.now())
    throw new Error('本轮发码已经过期。');
  const current = await intervalId(tx, prepared.identifier);
  if (current && current !== prepared.previous)
    throw new Error('发送间隔已变化。');
  for (const row of prepared.rows) {
    await tx
      .delete(verification)
      .where(eq(verification.identifier, row.identifier));
  }
  await tx.insert(verification).values(prepared.rows);
  await verifyRows(tx, prepared.rows);
}
