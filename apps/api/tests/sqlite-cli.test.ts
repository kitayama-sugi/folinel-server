import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-cli-test-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function run(script: string, path?: string) {
  // 子进程不继承数据库／SMTP／真实认证配置，也不让 Bun 加载 .env。
  return new Promise<{ code: number | string; output: string }>((resolve) => {
    execFile(
      'bun',
      ['--no-env-file', script],
      {
        cwd: root,
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          BETTER_AUTH_SECRET: 'sqlite-isolated-bun-test-secret-at-least-32',
          BETTER_AUTH_URL: 'http://127.0.0.1:8787',
          ...(path ? { SQLITE_DATABASE_PATH: path } : {}),
        },
      },
      (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, output: stdout + stderr }),
    );
  });
}

describe('SQLite 显式初始化命令与 Bun 运行时', () => {
  it('Bun 完整 HTTP 入口在 SQLite 上注册、登录、选库并退出', async () => {
    const result = await run('tests/fixtures/sqlite-api-http.ts');
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('Bun SQLite 完整入口');
  }, 30000);
  it('服务启动缺少路径或文件时拒绝，不自动创建数据库', async () => {
    for (const path of [undefined, join(directory, 'missing.sqlite')]) {
      const result = await run('src/index.ts', path);
      expect(result.code).toBe(1);
      expect(result.output).toContain('SQLite 服务启动失败');
      if (path) expect(result.output).not.toContain(path);
    }
    expect(readdirSync(directory)).toEqual([]);
  }, 30000);
  it('缺少路径明确失败，不能从环境默认创建数据库', async () => {
    const result = await run('scripts/init-sqlite.ts');
    expect(result.code).toBe(1);
    expect(result.output).toContain('请显式设置 SQLITE_DATABASE_PATH');
    expect(readdirSync(directory)).toEqual([]);
  });
  it('部署预检拒绝缺失文件且不建库，现有库只读检查通过', async () => {
    const path = join(directory, 'check.sqlite');
    expect((await run('scripts/check-sqlite.ts', path)).code).toBe(1);
    expect(readdirSync(directory)).toEqual([]);
    expect((await run('scripts/init-sqlite.ts', path)).code).toBe(0);
    const before = readFileSync(path);
    expect(await run('scripts/check-sqlite.ts', path)).toEqual({
      code: 0,
      output: 'current\n',
    });
    expect(readFileSync(path)).toEqual(before);
  }, 30000);
  it('显式新文件初始化成功，重复运行拒绝且文件保持原样', async () => {
    const path = join(directory, 'auth.sqlite');
    const created = await run('scripts/init-sqlite.ts', path);
    expect(created.code).toBe(0);
    expect(created.output).toContain('初始化完成');
    const before = readFileSync(path);
    const again = await run('scripts/init-sqlite.ts', path);
    expect(again.code).toBe(1);
    expect(again.output).toContain('SQLite 初始化失败');
    expect(again.output).not.toContain(directory);
    expect(readFileSync(path)).toEqual(before);
  });
  it('无效路径失败输出不包含路径、SQL 或连接串', async () => {
    const path = join(directory, 'missing', 'secret.sqlite');
    const result = await run('scripts/init-sqlite.ts', path);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain(path);
    expect(readdirSync(directory)).toEqual([]);
  });
  it('Bun 实际运行中认证事务失败完整回滚，重试后 Bearer 有效', async () => {
    const result = await run('tests/fixtures/sqlite-auth-smoke.ts');
    expect(result).toEqual({
      code: 0,
      output: 'Bun SQLite 认证提交与回滚通过。\n',
    });
  }, 15000);
  it('Bun 实际运行中队列取消、写锁恢复及认证回滚后重试成功', async () => {
    const result = await run('tests/fixtures/sqlite-queue-smoke.ts');
    expect(result).toEqual({
      code: 0,
      output: 'Bun SQLite 队列、取消、写锁恢复与认证事务通过。\n',
    });
  }, 15000);
  it('Bun 实际运行中业务约束生效且认证及业务写入共同回滚', async () => {
    const result = await run('tests/fixtures/sqlite-schema-smoke.ts');
    expect(result).toEqual({
      code: 0,
      output: 'Bun SQLite 业务约束、微秒保存与认证整体回滚通过。\n',
    });
  }, 15000);
  it('Bun 真实 HTTP 完成 SQLite 注册并验证失败与并发边界', async () => {
    const result = await run('tests/fixtures/sqlite-registration-http.ts');
    expect(result).toEqual({
      code: 0,
      output: 'Bun SQLite 注册 HTTP、SMTP 失败、并发确认与基础会话通过。\n',
    });
  }, 15000);
  it('Bun 真实 HTTP 先推送 AI 文本再交付已结算回执', async () => {
    const result = await run('tests/fixtures/ai-task-http.js');
    expect(result).toEqual({
      code: 0,
      output: 'Bun AI SSE 首帧与结算通过。\n',
    });
  }, 15000);
});
