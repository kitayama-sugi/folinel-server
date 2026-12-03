import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 开发演示和浏览器测试共享数据准备；只能新建临时库，不能接受外部数据库路径。
export async function startDevelopmentServer(options: {
  port: 8787 | 8891;
  credentialDirectory?: string;
}) {
  if (process.env.NODE_ENV === 'production')
    throw new Error('生产环境禁止启动开发演示服务。');
  const directory = mkdtempSync(join(tmpdir(), 'folinel-admin-demo-'));
  const credentialsFile = join(
    options.credentialDirectory ?? directory,
    'credentials.json',
  );
  // 本地拒绝连接的 SMTP 替身：所有发信立即失败，不接触真实邮件服务。
  const smtp = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    smtp.once('error', reject);
    smtp.listen(0, '127.0.0.1', resolve);
  });
  const address = smtp.address();
  if (!address || typeof address === 'string')
    throw new Error('测试邮件替身启动失败。');
  Object.assign(process.env, {
    SQLITE_DATABASE_PATH: join(directory, 'api.sqlite'),
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    BETTER_AUTH_URL: `http://127.0.0.1:${options.port}`,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(address.port),
    SMTP_SECURE: 'true',
    SMTP_USER: 'isolated',
    SMTP_PASSWORD: randomBytes(16).toString('hex'),
    SMTP_FROM: 'noreply@whispera.ink',
  });
  let closeDatabase: (() => Promise<void>) | undefined;
  let app: { stop: (force?: boolean) => unknown } | undefined;
  let stopping = false;
  let wroteCredentials = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await app?.stop(true);
    } finally {
      try {
        await closeDatabase?.();
      } finally {
        await new Promise<void>((resolve) => smtp.close(() => resolve()));
        if (wroteCredentials) rmSync(credentialsFile, { force: true });
        rmSync(directory, { recursive: true, force: true });
      }
    }
  };
  try {
    const { initializeSqliteDatabase } = await import(
      '../../src/db/sqlite/migrate'
    );
    await initializeSqliteDatabase(join(directory, 'api.sqlite'));
    const runtime = await import('../../src/db/sqlite/runtime');
    closeDatabase = runtime.closeDatabase;
    await runtime.openDatabase();
    const { createTransactionAuth, authHandler } = await import(
      '../../src/auth/config'
    );
    const { createApp } = await import('../../src/app');
    const { membership, user } = await import('../../src/db/sqlite/schema');
    const { eq } = await import('drizzle-orm');
    const password = randomBytes(24).toString('hex');
    const credentials: Record<
      string,
      { email: string; password: string; id: string }
    > = {};
    const accounts: Array<{
      key: string;
      name: string;
      role: 'super_admin' | 'admin' | 'user';
      proDays?: number;
      banned?: boolean;
    }> = [
      { key: 'owner', name: 'Folinel 管理员', role: 'super_admin' },
      { key: 'manager', name: '日常管理员', role: 'admin' },
      { key: 'reader', name: '林间读者', role: 'user' },
      ...Array.from({ length: 22 }, (_, index) => ({
        key: `member${String(index + 1).padStart(2, '0')}`,
        name: `阅读者 ${index + 1}`,
        role: 'user' as const,
        ...(index < 6
          ? { proDays: 30 + index }
          : index < 10
            ? { proDays: -1 - index }
            : {}),
        banned: index === 21,
      })),
    ];
    for (const entry of accounts) {
      const email = `${entry.key}@example.test`;
      const result = await runtime.db.transaction(async (tx) => {
        const created = await createTransactionAuth(tx).api.createUser({
          body: {
            email,
            password,
            name: entry.name,
            role: entry.role,
            data: { emailVerified: true },
          },
        });
        if (entry.proDays !== undefined)
          await tx.insert(membership).values({
            userId: created.user.id,
            plan: 'pro',
            expiresAt: new Date(Date.now() + entry.proDays * 86_400_000),
          });
        if (entry.banned)
          await tx
            .update(user)
            .set({ banned: true, banReason: '开发演示：已停用账号' })
            .where(eq(user.id, created.user.id));
        return created;
      });
      credentials[entry.key] = { email, password, id: result.user.id };
    }
    writeFileSync(credentialsFile, JSON.stringify(credentials, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
    wroteCredentials = true;
    app = createApp(authHandler, { docsEnabled: false }).listen({
      hostname: '127.0.0.1',
      port: options.port,
    });
    const shutdown = () =>
      void stop().catch(() => {
        process.stderr.write('开发演示服务关闭失败。\n');
        process.exitCode = 1;
      });
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    return { credentialsFile, stop };
  } catch {
    await stop();
    throw new Error('开发演示服务启动失败，请检查端口是否已被占用。');
  }
}
