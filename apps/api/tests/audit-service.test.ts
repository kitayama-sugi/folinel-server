import { afterEach, describe, expect, it, vi } from 'vitest';
import * as authConfig from '../src/auth/config';
import { listAuditEvents } from '../src/routes/audit/service';
import { sqliteDriver } from './helpers/sqlite-driver';

const input = {
  actorUserId: 'actor',
  authorization: 'Bearer test-token',
  filters: { limit: 20 },
};
type Session = NonNullable<
  Awaited<ReturnType<typeof authConfig.auth.api.getSession>>
>;
const identity = {
  user: { id: 'actor', role: 'super_admin', banned: false },
  session: { impersonatedBy: null },
} as Session;
function mockTransaction(fail?: 'select' | 'commit' | 'auth') {
  const query = vi.fn(async (statement: unknown) => {
    const text =
      typeof statement === 'string'
        ? statement
        : String((statement as { text: string }).text);
    if ((fail === 'select' && text.startsWith('select')) || text === fail)
      throw new Error('隔离服务测试失败。');
    if (/^(insert|update|delete)/.test(text))
      throw new Error('审计读取不应写数据库。');
    return { rows: [] };
  });
  const release = vi.fn();
  vi.spyOn(sqliteDriver, 'connect').mockImplementation((async () => ({
    query,
    release,
  })) as never);
  const getSession = vi.fn(async () => {
    if (fail === 'auth') throw new Error('隔离鉴权测试失败。');
    return identity;
  });
  const factory = vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockReturnValue({ api: { getSession } } as unknown as ReturnType<
      typeof authConfig.createTransactionAuth
    >);
  return { query, release, getSession, factory };
}
describe('审计查询事务与输入边界', () => {
  afterEach(() => vi.restoreAllMocks());
  it('只读快照、仅原 Bearer、无计数和写入，成功后释放连接', async () => {
    const mock = mockTransaction();
    expect(await listAuditEvents(input)).toEqual({
      status: 'listed',
      data: { events: [], limit: 20, nextCursor: null },
    });
    expect(mock.factory).toHaveBeenCalledWith(expect.anything(), {
      readOnlySession: true,
      disableVerificationCleanup: true,
    });
    expect(mock.getSession).toHaveBeenCalledWith({
      headers: new Headers({ authorization: input.authorization }),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    const statements = mock.query.mock.calls.map(([s]) =>
      typeof s === 'string' ? s : String((s as { text: string }).text),
    );
    expect(statements[0]).toBe('begin');
    expect(statements.at(-1)).toBe('commit');
    expect(statements.filter((x) => x.startsWith('select'))).toHaveLength(1);
    expect(statements.join(' ')).not.toMatch(
      /count\(\*\)|password|token|email|ban_reason/,
    );
    expect(mock.release).toHaveBeenCalledOnce();
  });
  it.each(['select', 'commit', 'auth'] as const)(
    '%s 失败不返回成功页并回滚释放连接',
    async (fail) => {
      const mock = mockTransaction(fail);
      await expect(listAuditEvents(input)).rejects.toThrow();
      expect(mock.query).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'rollback' }),
        [],
      );
      expect(mock.release).toHaveBeenCalledOnce();
    },
  );
  it('事务鉴权已撤销会话回滚并返回 unauthorized', async () => {
    const mock = mockTransaction();
    mock.getSession.mockResolvedValue(null as never);
    expect(await listAuditEvents(input)).toEqual({ status: 'unauthorized' });
    expect(mock.query).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'rollback' }),
      [],
    );
    expect(mock.release).toHaveBeenCalledOnce();
  });
  it('官方权限拒绝时即使角色为超管也不可读取', async () => {
    const mock = mockTransaction();
    vi.spyOn(authConfig.auth.api, 'userHasPermission').mockResolvedValue({
      success: false,
      error: '测试拒绝',
    } as never);
    expect(await listAuditEvents(input)).toEqual({ status: 'forbidden' });
    expect(mock.query).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'rollback' }),
      [],
    );
  });
  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.2 },
    { limit: 20, cursor: 'abc=' },
    { limit: 20, createdFrom: '2026-02-30T00:00:00Z' },
    {
      limit: 20,
      createdFrom: '2026-12-02T00:00:00Z',
      createdTo: '2026-12-01T00:00:00Z',
    },
    { limit: 20, createdFrom: '2026-12-01T00:00:00.1234Z' },
    {
      limit: 20,
      cursor: Buffer.from(
        JSON.stringify({
          createdAt: '2026-12-01T00:00:00.123456Z',
          id: '00000000-0000-4000-8000-000000000001',
          extra: true,
        }),
      ).toString('base64url'),
    },
  ])('无效输入不获取数据库连接 %#', async (filters) => {
    const mock = mockTransaction();
    expect(await listAuditEvents({ ...input, filters })).toEqual({
      status: 'invalid',
    });
    expect(sqliteDriver.connect).not.toHaveBeenCalled();
    expect(mock.factory).not.toHaveBeenCalled();
  });
});

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
