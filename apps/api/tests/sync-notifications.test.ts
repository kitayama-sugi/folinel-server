import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { db } from '../src/db/sqlite/runtime';
import * as notifications from '../src/routes/sync-notifications/service';

// 本文件只验证路由契约；完整设备授权与数据库行为另用显式隔离库验证。
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
const app = createApp(undefined, { docsEnabled: false });
const endpoint = '/api/v1/account/sync-notifications';
const bearer = { authorization: 'Bearer route-test' };
const latest = {
  version: '9007199254740993',
  changedAt: '2026-11-27T00:00:00.000Z',
};

function call(
  method = 'GET',
  path = endpoint,
  headers: Record<string, string> = bearer,
  body?: string,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    }),
  );
}
async function read(response: Response, expectedStatus = 200) {
  expect(response.status).toBe(expectedStatus);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  return response.json();
}

describe('同步通知持久版本接口契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each([
    {},
    { cookie: 'ignored=session' },
    { authorization: 'Basic ignored' },
  ])(
    '无有效 Bearer 时两个通知接口均拒绝，不调用业务服务 %j',
    async (headers) => {
      const publish = vi.spyOn(notifications, 'publishOwnSyncNotification');
      const query = vi.spyOn(notifications, 'queryOwnSyncNotifications');
      for (const method of ['GET', 'POST'])
        expect(
          await read(await call(method, endpoint, headers), 401),
        ).toMatchObject({
          error: { code: 'UNAUTHORIZED' },
        });
      expect(publish).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    },
  );
  it.each([
    '',
    '-1',
    '+1',
    '01',
    '00',
    '1.0',
    '1e3',
    ' 1',
    '1 ',
    '１',
    '9223372036854775808',
    '18446744073709551615',
    '9'.repeat(100),
  ])('通知位置 %j 非规范或越界，在数据库操作前拒绝', async (value) => {
    const transaction = vi.spyOn(db, 'transaction');
    const params = new URLSearchParams({ afterVersion: value });
    expect(
      await read(await call('GET', `${endpoint}?${params}`), 422),
    ).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(transaction).not.toHaveBeenCalled();
  });
  it('同一个通知位置不能重复提交为歧义数组', async () => {
    const query = vi.spyOn(notifications, 'queryOwnSyncNotifications');
    expect(
      await read(
        await call('GET', `${endpoint}?afterVersion=0&afterVersion=1`),
        422,
      ),
    ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(query).not.toHaveBeenCalled();
  });
  it.each([
    ['application/json', '{}'],
    ['application/json', 'null'],
    ['application/json', '[]'],
    ['application/json', 'false'],
    ['application/json', '0'],
    ['application/json', '{invalid'],
    ['text/plain', '不应解析的测试正文'],
    ['application/octet-stream', 'not-an-upload'],
    ['application/x-www-form-urlencoded', 'userId=forged'],
    ['application/unknown', 'not-a-sync-object'],
  ])('发布有正文 %s 时不读取／解析／存储，也不调用发布', async (type, body) => {
    const publish = vi.spyOn(notifications, 'publishOwnSyncNotification');
    const request = new Request(`http://localhost${endpoint}`, {
      method: 'POST',
      headers: { ...bearer, 'content-type': type },
      body,
    });
    const text = vi.spyOn(request, 'text');
    const json = vi.spyOn(request, 'json');
    expect(await read(await app.handle(request), 422)).toEqual({
      error: { code: 'INVALID_REQUEST', message: '此接口不接受请求正文。' },
    });
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
  it('构造请求伪造 Content-Length:0 不能覆盖实际存在的正文流', async () => {
    const publish = vi.spyOn(notifications, 'publishOwnSyncNotification');
    expect(
      await read(
        await call(
          'POST',
          endpoint,
          { ...bearer, 'content-length': '0' },
          '{}',
        ),
        422,
      ),
    ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(publish).not.toHaveBeenCalled();
  });
  it('发布只转发原 Bearer，查询／Cookie／设备头不能提供主体或写入版本', async () => {
    const publish = vi
      .spyOn(notifications, 'publishOwnSyncNotification')
      .mockResolvedValue({
        status: 'published',
        data: {
          ...latest,
          userId: 'private-field',
          token: 'private-field',
        } as typeof latest,
      });
    expect(
      await read(
        await call(
          'POST',
          `${endpoint}?userId=forged&deviceId=forged&version=99`,
          {
            ...bearer,
            cookie: 'ignored=session',
            'x-device-token': 'ignored',
          },
        ),
      ),
    ).toEqual({ data: latest });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
    });
  });
  it('查询保留超过安全整数的十进制字符串，只转发原 Bearer 和通知位置', async () => {
    const query = vi
      .spyOn(notifications, 'queryOwnSyncNotifications')
      .mockResolvedValue({
        status: 'queried',
        data: {
          ...latest,
          hasChanges: true,
          deviceToken: 'private-field',
        } as typeof latest & { hasChanges: boolean },
      });
    expect(
      await read(
        await call(
          'GET',
          `${endpoint}?afterVersion=9007199254740992&userId=forged`,
          {
            ...bearer,
            cookie: 'ignored=session',
            'x-device-token': 'ignored',
          },
        ),
      ),
    ).toEqual({ data: { ...latest, hasChanges: true } });
    expect(query).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
      afterVersion: '9007199254740992',
    });
  });
  it.each(['0', '9223372036854775807'])(
    '合法通知位置 %s 按原字符串传入服务',
    async (version) => {
      const query = vi
        .spyOn(notifications, 'queryOwnSyncNotifications')
        .mockResolvedValue({
          status: 'queried',
          data: {
            version,
            changedAt: version === '0' ? null : latest.changedAt,
            hasChanges: false,
          },
        });
      await read(await call('GET', `${endpoint}?afterVersion=${version}`));
      expect(query).toHaveBeenCalledExactlyOnceWith({
        authorization: bearer.authorization,
        afterVersion: version,
      });
    },
  );
  it('省略位置默认为 0，无历史时返回零／空时间／false', async () => {
    const query = vi
      .spyOn(notifications, 'queryOwnSyncNotifications')
      .mockResolvedValue({
        status: 'queried',
        data: { version: '0', changedAt: null, hasChanges: false },
      });
    expect(await read(await call())).toEqual({
      data: { version: '0', changedAt: null, hasChanges: false },
    });
    expect(query).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
      afterVersion: '0',
    });
  });
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
  ] as const)(
    '两个通知接口将 $outcome 转为固定项目错误',
    async ({ outcome, status, code }) => {
      vi.spyOn(notifications, 'publishOwnSyncNotification').mockResolvedValue({
        status: outcome,
      });
      vi.spyOn(notifications, 'queryOwnSyncNotifications').mockResolvedValue({
        status: outcome,
      });
      for (const method of ['GET', 'POST'])
        expect(await read(await call(method), status)).toMatchObject({
          error: { code },
        });
    },
  );
  it.each([
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
    { outcome: 'ahead', status: 409, code: 'SYNC_NOTIFICATION_VERSION_AHEAD' },
  ] as const)(
    '查询 $outcome 不冒充无变化或静默推进位置',
    async ({ outcome, status, code }) => {
      vi.spyOn(notifications, 'queryOwnSyncNotifications').mockResolvedValue({
        status: outcome,
      });
      expect(await read(await call(), status)).toMatchObject({
        error: { code },
      });
    },
  );
  it.each(['GET', 'POST'])(
    '%s 限流返回固定错误及 Retry-After 整数秒',
    async (method) => {
      vi.spyOn(notifications, 'publishOwnSyncNotification').mockResolvedValue({
        status: 'limited',
        retryAfter: 17,
      });
      vi.spyOn(notifications, 'queryOwnSyncNotifications').mockResolvedValue({
        status: 'limited',
        retryAfter: 17,
      });
      const response = await call(method);
      expect(await read(response, 429)).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect(response.headers.get('retry-after')).toBe('17');
    },
  );
  it.each(['GET', 'POST'])(
    '%s 未知异常脱敏，不回显内容／SQL 或打印日志',
    async (method) => {
      vi.spyOn(notifications, 'publishOwnSyncNotification').mockRejectedValue(
        new Error('不应回显的库异常和 SQL 参数'),
      );
      vi.spyOn(notifications, 'queryOwnSyncNotifications').mockRejectedValue(
        new Error('不应回显的库异常和 SQL 参数'),
      );
      const logs = [
        vi.spyOn(console, 'error').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
        vi.spyOn(console, 'log').mockImplementation(() => {}),
        vi.spyOn(console, 'info').mockImplementation(() => {}),
      ];
      expect(await read(await call(method), 500)).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
    },
  );
  it.each(['GET', 'POST'])(
    '%s 不把错误类型的通知版本序列化成丢失精度的数字',
    async (method) => {
      vi.spyOn(notifications, 'publishOwnSyncNotification').mockResolvedValue({
        status: 'published',
        data: { ...latest, version: 1 } as never,
      });
      vi.spyOn(notifications, 'queryOwnSyncNotifications').mockResolvedValue({
        status: 'queried',
        data: { ...latest, version: 1, hasChanges: true } as never,
      });
      expect(await read(await call(method), 500)).toMatchObject({
        error: { code: 'INTERNAL_SERVER_ERROR' },
      });
    },
  );
  it('OpenAPI 保留本人版本发布／查询，新 SSE 独立鉴权，不开放对象变更', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    expect(document.paths[endpoint]).toMatchObject({
      get: {
        security: [{ bearerAuth: [] }],
        parameters: expect.arrayContaining([
          expect.objectContaining({
            in: 'query',
            name: 'afterVersion',
            required: false,
            schema: expect.objectContaining({ type: 'string', maxLength: 19 }),
          }),
        ]),
        responses: {
          200: expect.any(Object),
          401: expect.any(Object),
          403: expect.any(Object),
          409: expect.any(Object),
          422: expect.any(Object),
          429: expect.any(Object),
          500: expect.any(Object),
        },
      },
      post: {
        security: [{ bearerAuth: [] }],
        responses: {
          200: expect.any(Object),
          401: expect.any(Object),
          403: expect.any(Object),
          422: expect.any(Object),
          429: expect.any(Object),
          500: expect.any(Object),
        },
      },
    });
    const operations = document.paths[endpoint] as Record<
      string,
      {
        responses: Record<
          string,
          {
            content: {
              'application/json': {
                schema: {
                  properties: { data: { properties: Record<string, unknown> } };
                };
              };
            };
            headers?: unknown;
          }
        >;
        requestBody?: unknown;
      }
    >;
    expect(operations.post?.requestBody).toBeUndefined();
    for (const method of ['get', 'post']) {
      const result = operations[method]?.responses['200'];
      expect(
        Object.keys(
          result?.content['application/json'].schema.properties.data
            .properties ?? {},
        ).toSorted(),
      ).toEqual(
        method === 'get'
          ? ['changedAt', 'hasChanges', 'version']
          : ['changedAt', 'version'],
      );
      expect(operations[method]?.responses['429']?.headers).toMatchObject({
        'Retry-After': expect.any(Object),
      });
    }
    expect(document.paths[`${endpoint}/stream`]).toMatchObject({
      get: { security: [{ bearerAuth: [] }] },
    });
    expect(
      document.paths['/api/admin/v1/users/{userId}/sync-notifications'],
    ).toBeUndefined();
  });
  it.each([
    { path: endpoint, method: 'DELETE' },
    { path: endpoint, method: 'PATCH' },
    { path: endpoint, method: 'PUT' },
    { path: `${endpoint}/stream`, method: 'POST' },
    { path: `${endpoint}/confirm`, method: 'POST' },
    { path: '/api/admin/v1/users/ignored/sync-notifications', method: 'GET' },
    { path: '/api/v1/users/ignored/sync-notifications', method: 'POST' },
  ])(
    '未授权 $method $path 不开放通知删除／确认／实时或跨账号接口',
    async ({ path, method }) => {
      expect((await call(method, path)).status).toBe(404);
    },
  );
});
