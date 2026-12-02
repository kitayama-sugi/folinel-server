import * as prompts from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSuperAdminInit } from '../scripts/init-super-admin';
import * as bootstrap from '../src/auth/bootstrap-super-admin';
import * as runtime from '../src/db/sqlite/runtime';

const { db } = runtime;
vi.mock('../src/db/sqlite/runtime', () => ({
  db: {
    transaction: vi.fn((work: (tx: never) => Promise<unknown>) =>
      work(undefined as never),
    ),
  },
  sqlitePath: () => '/isolated/test.sqlite',
  openDatabase: vi.fn(),
  closeDatabase: vi.fn(),
}));

vi.mock('@clack/prompts', () => ({
  CANCEL_SYMBOL: Symbol('cancel'),
  intro: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  cancel: vi.fn(),
  text: vi.fn(),
  password: vi.fn(),
  confirm: vi.fn(),
  isCancel: (value: unknown) => typeof value === 'symbol',
  log: { error: vi.fn() },
}));

const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
const outputTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');

describe('超级管理员初始化终端交互', () => {
  beforeEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    vi.mocked(runtime.closeDatabase).mockResolvedValue();
    vi.spyOn(bootstrap, 'hasSuperAdmin').mockResolvedValue(false);
    vi.spyOn(bootstrap, 'initializeSuperAdmin').mockResolvedValue({
      id: 'test-admin',
      email: 'admin@example.com',
      role: 'super_admin',
    });
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    vi.mocked(prompts.text).mockResolvedValue('admin@example.com');
    vi.mocked(prompts.password).mockResolvedValue('TestBootstrapPassword123!');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    if (inputTTY) Object.defineProperty(process.stdin, 'isTTY', inputTTY);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (outputTTY) Object.defineProperty(process.stdout, 'isTTY', outputTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });

  it('拒绝非交互式执行及命令行参数，不连接数据库', async () => {
    const errorOutput = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    Object.defineProperty(process.stdin, 'isTTY', { value: false });
    expect(await runSuperAdminInit([])).toBe(1);
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    expect(await runSuperAdminInit(['--password', 'must-not-be-printed'])).toBe(
      1,
    );
    expect(bootstrap.hasSuperAdmin).not.toHaveBeenCalled();
    expect(bootstrap.initializeSuperAdmin).not.toHaveBeenCalled();
    expect(JSON.stringify(errorOutput.mock.calls)).not.toContain(
      'must-not-be-printed',
    );
  });

  it('任一确认取消时不创建账号', async () => {
    vi.mocked(prompts.confirm).mockResolvedValueOnce(false);
    expect(await runSuperAdminInit([])).toBe(0);
    expect(bootstrap.hasSuperAdmin).not.toHaveBeenCalled();
    vi.mocked(prompts.confirm)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    expect(await runSuperAdminInit([])).toBe(0);
    expect(bootstrap.initializeSuperAdmin).not.toHaveBeenCalled();
  });

  it('Ctrl+C 取消输入时不创建账号', async () => {
    vi.mocked(prompts.password).mockResolvedValueOnce(prompts.CANCEL_SYMBOL);
    expect(await runSuperAdminInit([])).toBe(130);
    expect(bootstrap.initializeSuperAdmin).not.toHaveBeenCalled();
  });

  it('已有超级管理员时不再收集密码', async () => {
    vi.mocked(bootstrap.hasSuperAdmin).mockResolvedValue(true);
    expect(await runSuperAdminInit([])).toBe(1);
    expect(prompts.password).not.toHaveBeenCalled();
    expect(bootstrap.initializeSuperAdmin).not.toHaveBeenCalled();
  });

  it('两次掩码输入并确认后才创建账号，不打印密码', async () => {
    expect(await runSuperAdminInit([])).toBe(0);
    expect(prompts.password).toHaveBeenCalledTimes(2);
    for (const [options] of vi.mocked(prompts.password).mock.calls) {
      expect(options.mask).toBe('*');
    }
    expect(bootstrap.initializeSuperAdmin).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(prompts.outro).mock.calls)).not.toContain(
      'TestBootstrapPassword123!',
    );
  });

  it('确认密码校验器拒绝不匹配输入', async () => {
    await runSuperAdminInit([]);
    const validation = vi.mocked(prompts.password).mock.calls[1]?.[0].validate;
    expect(typeof validation).toBe('function');
    if (typeof validation !== 'function') throw new Error('缺少确认密码校验。');
    expect(await validation('DifferentTestPassword')).toBe(
      '两次密码不一致，请重新输入。',
    );
    expect(await validation('TestBootstrapPassword123!')).toBeUndefined();
  });

  it('未知失败只显示固定提示，不打印底层错误', async () => {
    vi.mocked(bootstrap.initializeSuperAdmin).mockRejectedValue(
      new Error('must-not-be-printed'),
    );
    expect(await runSuperAdminInit([])).toBe(1);
    expect(prompts.log.error).toHaveBeenCalledOnce();
    expect(
      JSON.stringify(vi.mocked(prompts.log.error).mock.calls),
    ).not.toContain('must-not-be-printed');
    expect(runtime.closeDatabase).toHaveBeenCalled();
  });
});

describe('超级管理员初始化输入校验', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    {
      label: '无效邮箱',
      email: 'invalid-email',
      password: 'TestBootstrapPassword123!',
    },
    { label: '密码太短', email: 'admin@example.com', password: 'short' },
    {
      label: '密码太长',
      email: 'admin@example.com',
      password: 'a'.repeat(129),
    },
  ])('$label 在开始事务前被拒绝', async ({ email, password }) => {
    const transaction = vi.spyOn(db, 'transaction');
    await expect(
      bootstrap.initializeSuperAdmin(db, { email, password }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(transaction).not.toHaveBeenCalled();
  });
});
