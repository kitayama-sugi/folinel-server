// 仅在带标记的隔离目录生成测试身份，不走注册／邮件，不读取正式库。
import { createRequire } from 'node:module';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSqliteAuth } from '../../apps/api/src/auth/sqlite';
import { openSqliteDatabase } from '../../apps/api/src/db/sqlite/client';
import { user } from '../../apps/api/src/db/sqlite/schema';
import { syncDatabaseName } from '../../apps/api/src/routes/library/database-name';

async function main() {
  const root = process.env.FOLINEL_LOADTEST_ROOT ?? '';
  const databasePath = process.env.SQLITE_DATABASE_PATH;
  const secret = process.env.BETTER_AUTH_SECRET;
  const userCount = Number(process.env.FOLINEL_LOADTEST_USERS ?? '1000');
  if (!Number.isInteger(userCount) || userCount < 1 || userCount > 4000) {
    throw new Error('隔离账号数必须为 1–4000。');
  }
  if (!/^\/var\/tmp\/folinel-loadtest-[0-9a-f]{12}$/.test(root)
      || lstatSync(root).isSymbolicLink()
      || readFileSync(join(root, '.loadtest-owner'), 'utf8').trim() !== 'folinel-loadtest-v1'
      || databasePath !== join(root, 'data/accounts.sqlite')
      || !secret || secret.length < 32) {
    throw new Error('测试身份生成必须使用显式隔离目录与独立配置。');
  }
  const require = createRequire(join(root, 'source/apps/api/package.json'));
  const authModule = require.resolve('better-auth');
  const { serializeSignedCookie } = await import(createRequire(authModule).resolve('better-call'));
  const sign = async (token: string): Promise<string> =>
    (await serializeSignedCookie('', token, secret)).slice(1);
  if (process.argv.includes('--resign')) {
    const path = join(root, 'accounts.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(saved) || saved.length !== userCount) throw new Error('测试凭据结构不符。');
    for (const account of saved) {
      account.bearers = await Promise.all(account.bearers.map((token: string) => sign(token.split('.')[0])));
    }
    writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
    console.info(JSON.stringify({ resignedSessions: saved.length * 2 }));
    return;
  }
  const opened = await openSqliteDatabase(databasePath);
  const accounts: Array<{ userId: string; libraryId: string; bearers: [string, string] }> = [];
  try {
    if ((await opened.db.select({ id: user.id }).from(user).limit(1)).length) {
      throw new Error('隔离账号库不为空，拒绝追加身份。');
    }
    for (let batch = 0; batch < Math.ceil(userCount / 100); batch++) {
      await opened.db.transaction(async (tx) => {
        const context = await createSqliteAuth(tx).$context;
        for (let offset = 0; offset < Math.min(100, userCount - batch * 100); offset++) {
          const index = batch * 100 + offset;
          const created = await context.internalAdapter.createUser({
            name: `Loadtest ${index}`, email: `loadtest-${index}@example.test`,
            emailVerified: true, role: 'user',
          });
          const a = await context.internalAdapter.createSession(created.id, false);
          const b = await context.internalAdapter.createSession(created.id, false);
          if (!a || !b) throw new Error('测试会话创建失败。');
          // 复用官方 cookie 签名，真实会话仍由官方 adapter 创建和校验。
          accounts.push({ userId: created.id, libraryId: syncDatabaseName(created.id),
            bearers: [await sign(a.token), await sign(b.token)] });
        }
      });
    }
    writeFileSync(join(root, 'accounts.json'), JSON.stringify(accounts), { flag: 'wx', mode: 0o600 });
    console.info(JSON.stringify({ seededUsers: accounts.length, seededSessions: accounts.length * 2 }));
  } finally {
    opened.close();
  }
}

main().catch(() => {
  console.error('隔离身份生成失败；未输出凭据或 SQL 参数。');
  process.exitCode = 1;
});
