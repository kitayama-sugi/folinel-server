import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APIError } from 'better-auth/api';
import { verifyPassword } from 'better-auth/crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteAuth } from '../src/auth/sqlite';
import {
  openSqliteDatabase,
  type SqliteExecutor,
} from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { account, session, user, verification } from '../src/db/sqlite/schema';

vi.mock('../src/email/smtp', () => ({ sendRegistrationCode: vi.fn() }));

const email = 'sqlite@example.test';
const password = 'sqlite-test-password';
let directory: string;
let database: Awaited<ReturnType<typeof openSqliteDatabase>>;

// 本步只验证库的存储能力；公开登录的设备规则尚未迁移，不能放开 HTTP 会话创建。
const scopedAuth = (db: SqliteExecutor = database.db) =>
  createSqliteAuth(db, async (_record, context) => {
    if (context?.request)
      throw new APIError('FORBIDDEN', {
        code: 'DEVICE_BINDING_REQUIRED',
        message: '请使用项目的设备绑定登录入口。',
      });
  });

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-auth-test-'));
  const path = join(directory, 'auth.sqlite');
  await initializeSqliteDatabase(path);
  database = await openSqliteDatabase(path);
});
afterEach(() => {
  database?.close();
  rmSync(directory, { recursive: true, force: true });
});

async function issueCode() {
  return database.db.transaction(async (tx) =>
    scopedAuth(tx).api.createVerificationOTP({
      body: { email, type: 'sign-in' },
    }),
  );
}
async function confirmCode(
  db: SqliteExecutor,
  otp: string,
  setPassword = true,
) {
  const auth = scopedAuth(db);
  const signed = await auth.api.signInEmailOTP({
    body: { email, otp, name: 'SQLite 测试账号' },
    returnHeaders: true,
  });
  const token = signed.headers.get('set-auth-token');
  expect(token).toBeTruthy();
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (setPassword)
    await auth.api.setPassword({ headers, body: { newPassword: password } });
  return { headers, userId: signed.response.user.id };
}
async function register() {
  const otp = await issueCode();
  return database.db.transaction((tx) => confirmCode(tx, otp));
}

describe('SQLite 与 Better Auth（逐测试隔离文件，不挂载业务路由）', () => {
  it('发码只存哈希和次数，不创建账号、密码或会话', async () => {
    const otp = await issueCode();
    expect(otp).toMatch(/^\d{6}$/);
    const rows = await database.db.select().from(verification);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toMatch(/^[A-Za-z0-9_-]{43}:0$/);
    expect(rows[0]?.value).not.toContain(otp);
    expect(rows[0]?.expiresAt).toBeInstanceOf(Date);
    expect(await database.db.select().from(user)).toEqual([]);
    expect(await database.db.select().from(account)).toEqual([]);
    expect(await database.db.select().from(session)).toEqual([]);
  });
  it('OTP、账号、密码和会话可以在同一个异步事务提交，Bearer 可用', async () => {
    const { headers, userId } = await register();
    const stored = await scopedAuth().api.getSession({ headers });
    expect(stored?.user).toMatchObject({
      id: userId,
      email,
      emailVerified: true,
      role: 'user',
    });
    const accounts = await database.db.select().from(account);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.providerId).toBe('credential');
    expect(accounts[0]?.password).not.toBe(password);
    expect(
      await verifyPassword({ hash: accounts[0]?.password ?? '', password }),
    ).toBe(true);
    expect(await database.db.select().from(verification)).toEqual([]);
    expect(await database.db.select().from(session)).toHaveLength(1);
    const logged = await scopedAuth().api.signInEmail({
      body: { email, password },
    });
    expect(logged.user.id).toBe(userId);
  });
  it.each([false, true])(
    '创建会话后抛错完整回滚，是否已写密码=%s；同码可重试',
    async (setPassword) => {
      const otp = await issueCode();
      const before = await database.db.select().from(verification);
      await expect(
        database.db.transaction(async (tx) => {
          await confirmCode(tx, otp, setPassword);
          await Promise.resolve();
          throw new Error('模拟后续业务失败');
        }),
      ).rejects.toThrow('模拟后续业务失败');
      expect(await database.db.select().from(user)).toEqual([]);
      expect(await database.db.select().from(account)).toEqual([]);
      expect(await database.db.select().from(session)).toEqual([]);
      expect(await database.db.select().from(verification)).toEqual(before);
      const { headers } = await database.db.transaction((tx) =>
        confirmCode(tx, otp),
      );
      expect((await scopedAuth().api.getSession({ headers }))?.user.email).toBe(
        email,
      );
    },
  );
  it('await 投递替身失败时新验证码回滚，旧验证码可继续确认', async () => {
    const otp = await issueCode();
    const before = await database.db.select().from(verification);
    await expect(
      database.db.transaction(async (tx) => {
        await scopedAuth(tx).api.createVerificationOTP({
          body: { email, type: 'sign-in' },
        });
        await Promise.resolve();
        throw new Error('模拟邮件投递失败');
      }),
    ).rejects.toThrow('模拟邮件投递失败');
    expect(await database.db.select().from(verification)).toEqual(before);
    await database.db.transaction((tx) => confirmCode(tx, otp));
  });
  it('错误验证码的次数写入在提交后持久存在，不获得会话', async () => {
    const otp = await issueCode();
    const wrong = otp === '000000' ? '111111' : '000000';
    for (let attempts = 1; attempts <= 5; attempts++) {
      // 预期错误在事务内处理，保留官方 adapter 写入的计数。
      await database.db.transaction(async (tx) => {
        await expect(
          scopedAuth(tx).api.signInEmailOTP({ body: { email, otp: wrong } }),
        ).rejects.toMatchObject({ body: { code: 'INVALID_OTP' } });
      });
      expect((await database.db.select().from(verification))[0]?.value).toMatch(
        new RegExp(`:${attempts}$`),
      );
    }
    expect(await database.db.select().from(user)).toEqual([]);
    expect(await database.db.select().from(session)).toEqual([]);
  });
  it('已过期验证码不能创建账号或会话', async () => {
    const otp = await issueCode();
    await database.db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    await expect(
      scopedAuth().api.signInEmailOTP({ body: { email, otp } }),
    ).rejects.toBeInstanceOf(APIError);
    expect(await database.db.select().from(user)).toEqual([]);
    expect(await database.db.select().from(session)).toEqual([]);
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '会话从数据库读取当前角色 %s',
    async (role) => {
      const { headers, userId } = await register();
      await database.db.update(user).set({ role }).where(eq(user.id, userId));
      expect((await scopedAuth().api.getSession({ headers }))?.user.role).toBe(
        role,
      );
    },
  );
  it('停用账号拒绝密码登录，过期停用也不能被插件自动恢复', async () => {
    const { userId } = await register();
    await database.db
      .update(user)
      .set({ banned: true, banExpires: new Date(Date.now() - 1000) })
      .where(eq(user.id, userId));
    await expect(
      scopedAuth().api.signInEmail({ body: { email, password } }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await database.db.select().from(user))[0]?.banned).toBe(true);
  });
  it('未验证邮箱不能通过密码登录', async () => {
    const { userId } = await register();
    await database.db
      .update(user)
      .set({ emailVerified: false })
      .where(eq(user.id, userId));
    await expect(
      scopedAuth().api.signInEmail({ body: { email, password } }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
  it('错误密码不创建额外会话，撤销或过期会话不再有效', async () => {
    const { headers } = await register();
    await expect(
      scopedAuth().api.signInEmail({
        body: { email, password: 'wrong-password' },
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await database.db.select().from(session)).toHaveLength(1);
    await database.db
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await scopedAuth().api.getSession({ headers })).toBeNull();
    const logged = await scopedAuth().api.signInEmail({
      body: { email, password },
    });
    const nextHeaders = new Headers({
      authorization: `Bearer ${logged.token}`,
    });
    await scopedAuth().api.signOut({ headers: nextHeaders });
    expect(
      await scopedAuth().api.getSession({ headers: nextHeaders }),
    ).toBeNull();
  });
  it('原生密码注册保持关闭，HTTP 密码登录不能跳过显式会话 hook', async () => {
    const { userId } = await register();
    await expect(
      scopedAuth().api.signUpEmail({
        body: { email: 'other@example.test', password, name: '其他账号' },
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    const response = await scopedAuth().handler(
      new Request('http://127.0.0.1:8787/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('set-auth-token')).toBeNull();
    expect((await database.db.select().from(user))[0]?.id).toBe(userId);
    expect(await database.db.select().from(session)).toHaveLength(1);
  });
  it('拒绝孤立账户／会话，删除账号会级联清理认证关联', async () => {
    const { userId } = await register();
    await expect(
      database.db.insert(account).values({
        id: 'orphan',
        accountId: 'missing',
        providerId: 'credential',
        userId: 'missing',
      }),
    ).rejects.toThrow();
    await expect(
      database.db.insert(session).values({
        id: 'orphan',
        token: 'orphan-token',
        userId: 'missing',
        expiresAt: new Date(Date.now() + 60000),
      }),
    ).rejects.toThrow();
    await database.db.delete(user).where(eq(user.id, userId));
    expect(await database.db.select().from(account)).toEqual([]);
    expect(await database.db.select().from(session)).toEqual([]);
  });
});
