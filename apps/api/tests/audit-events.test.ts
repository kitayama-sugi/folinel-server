import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';
import * as audits from '../src/routes/audit/service';

const endpoint = 'http://localhost/api/admin/v1/audit-events';
const app = createApp(authConfig.authHandler, { docsEnabled: false });
type Session = NonNullable<
  Awaited<ReturnType<typeof adminSessionAuth.api.getSession>>
>;
const identity = (role = 'super_admin') =>
  ({
    user: { id: 'current-super', role, banned: false },
    session: { impersonatedBy: null },
  }) as Session;
const sample = {
  id: '00000000-0000-4000-8000-000000000001',
  actorUserId: 'target-actor',
  eventType: 'user.banned',
  target: 'target-user',
  outcome: 'success',
  createdAt: '2026-12-01T10:00:00.123456Z',
};
function call(
  search = '',
  headers: Record<string, string> = { authorization: 'Bearer test-token' },
  method = 'GET',
) {
  return app.handle(
    new Request(`${endpoint}${search ? `?${search}` : ''}`, {
      headers,
      method,
    }),
  );
}

describe('超管审计查询 HTTP 契约', () => {
  beforeEach(() => {
    vi.spyOn(authConfig, 'enforceSessionDevicePolicy').mockResolvedValue({
      checked: true,
      valid: true,
    });
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(identity());
    vi.spyOn(audits, 'listAuditEvents').mockResolvedValue({
      status: 'listed',
      data: { events: [sample], limit: 20, nextCursor: null },
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('默认分页只传原 Bearer，筛选操作者不能替换认证主体', async () => {
    const response = await call('actorUserId=target-actor', {
      authorization: 'Bearer test-token',
      cookie: 'ignored=value',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: { events: [sample], limit: 20, nextCursor: null },
    });
    expect(audits.listAuditEvents).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'current-super',
      authorization: 'Bearer test-token',
      filters: { limit: 20, actorUserId: 'target-actor' },
    });
  });
  it('完整筛选和游标按明确参数交给服务', async () => {
    const filters = {
      limit: '7',
      actorUserId: 'other',
      eventType: 'user.banned',
      createdFrom: '2026-12-01T00:00:00Z',
      createdTo: '2026-12-02T00:00:00+08:00',
      cursor: 'test-cursor',
    };
    expect((await call(new URLSearchParams(filters).toString())).status).toBe(
      200,
    );
    expect(audits.listAuditEvents).toHaveBeenCalledWith({
      actorUserId: 'current-super',
      authorization: 'Bearer test-token',
      filters: { ...filters, limit: 7 },
    });
  });
  it.each([
    {},
    { cookie: 'test=value' },
    { authorization: 'Basic value' },
    { authorization: 'Bearer a b' },
  ])('无有效 Bearer 格式拒绝查询 %#', async (headers) => {
    expect((await call('', headers)).status).toBe(401);
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it.each(['user', 'admin'])('%s 不获得审计读取权限', async (role) => {
    vi.mocked(adminSessionAuth.api.getSession).mockResolvedValue(
      identity(role),
    );
    expect((await call()).status).toBe(403);
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it('已撤销会话不能查询', async () => {
    vi.mocked(adminSessionAuth.api.getSession).mockResolvedValue(null);
    expect((await call()).status).toBe(401);
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it.each(['banned', 'impersonated'] as const)(
    '%s 超管也拒绝',
    async (state) => {
      const current = identity();
      if (state === 'banned') current.user.banned = true;
      else current.session.impersonatedBy = 'other';
      vi.mocked(adminSessionAuth.api.getSession).mockResolvedValue(current);
      expect((await call()).status).toBe(403);
      expect(audits.listAuditEvents).not.toHaveBeenCalled();
    },
  );
  it('设备策略拒绝时不进入审计查询', async () => {
    vi.mocked(authConfig.enforceSessionDevicePolicy).mockResolvedValue({
      checked: true,
      valid: false,
    });
    expect((await call()).status).toBe(401);
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it.each([
    'limit=0',
    'limit=101',
    'limit=1.5',
    'limit=abc',
    'limit=1&limit=2',
    'eventType=',
    `eventType=${'a'.repeat(101)}`,
    'eventType=a&eventType=b',
    'actorUserId=',
    `actorUserId=${'a'.repeat(129)}`,
    'actorUserId=a&actorUserId=b',
    'cursor=',
    `cursor=${'a'.repeat(257)}`,
    'cursor=a&cursor=b',
    'createdFrom=bad',
    'createdTo=2026-02-30T00:00:00Z',
    'createdFrom=2026-12-01T00:00:00',
    'createdFrom=2026-12-01T00:00:00Z&createdFrom=2026-12-02T00:00:00Z',
  ])('拒绝无效或重复参数 %s', async (query) => {
    const response = await call(query);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it.each([
    ['unauthorized', 401, 'UNAUTHORIZED'],
    ['forbidden', 403, 'FORBIDDEN'],
    ['invalid', 422, 'INVALID_REQUEST'],
  ] as const)('服务复核 %s 原样映射', async (status, httpStatus, code) => {
    vi.mocked(audits.listAuditEvents).mockResolvedValue({ status });
    const response = await call();
    expect(response.status).toBe(httpStatus);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('未知错误只返回固定脱敏 500', async () => {
    vi.mocked(audits.listAuditEvents).mockRejectedValue(
      new Error('SENSITIVE_TEST_INPUT'),
    );
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
  it('审计响应缺失字段由服务端校验拒绝', async () => {
    vi.mocked(audits.listAuditEvents).mockResolvedValue({
      status: 'listed',
      data: { events: [{ id: 'wrong' }], limit: 20, nextCursor: null },
    } as never);
    expect((await call()).status).toBe(500);
  });
  it.each(['POST', 'PATCH', 'DELETE'])('不提供 %s 写接口', async (method) => {
    expect((await call('', undefined, method)).status).toBe(404);
    expect(audits.listAuditEvents).not.toHaveBeenCalled();
  });
  it('OpenAPI 仅公开超管 GET、六字段及游标协议', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<
        string,
        {
          get: {
            security: unknown;
            description: string;
            parameters: { name: string }[];
            responses: Record<
              string,
              {
                content: {
                  'application/json': {
                    schema: {
                      properties: {
                        data: {
                          properties: {
                            events: {
                              items: { properties: Record<string, unknown> };
                            };
                          };
                        };
                      };
                    };
                  };
                };
              }
            >;
          };
        }
      >;
    };
    const path = document.paths['/api/admin/v1/audit-events'];
    if (!path) throw new Error('缺少审计查询契约。');
    expect(Object.keys(path)).toEqual(['get']);
    expect(path.get.security).toEqual([{ bearerAuth: [] }]);
    expect(path.get.description).toContain('超级管理员');
    expect(
      path.get.parameters.map((x: { name: string }) => x.name).sort(),
    ).toEqual([
      'actorUserId',
      'createdFrom',
      'createdTo',
      'cursor',
      'eventType',
      'limit',
    ]);
    const success = path.get.responses['200'];
    if (!success) throw new Error('缺少审计查询成功响应。');
    const data = success.content['application/json'].schema.properties.data;
    expect(Object.keys(data.properties.events.items.properties).sort()).toEqual(
      ['actorUserId', 'createdAt', 'eventType', 'id', 'outcome', 'target'],
    );
    expect(Object.keys(path.get.responses).sort()).toEqual([
      '200',
      '401',
      '403',
      '422',
      '500',
    ]);
  });
});
