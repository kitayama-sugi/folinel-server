import { sse } from 'elysia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import {
  createSyncNotificationStreamHub,
  type SyncNotificationSsePayload,
  type SyncNotificationStreamHub,
} from '../src/routes/sync-notifications/stream-hub';

vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
const endpoint = '/api/v1/account/sync-notifications/stream';
let hub: SyncNotificationStreamHub;
let app: ReturnType<typeof createApp>;
function call(suffix = '', headers: Record<string, string> = {}) {
  return app.handle(
    new Request(`http://localhost${endpoint}${suffix}`, {
      headers: { authorization: 'Bearer route-test', ...headers },
    }),
  );
}
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) },
  });
}

describe('SSE 同账号实时通知接口契约', () => {
  beforeEach(() => {
    hub = createSyncNotificationStreamHub();
    vi.spyOn(hub, 'open').mockResolvedValue({ status: 'unavailable' });
    app = createApp(undefined, {
      docsEnabled: false,
      syncNotificationStreamHub: hub,
    });
  });
  afterEach(async () => {
    await hub.stop();
    vi.restoreAllMocks();
  });

  it.each(['', 'Basic ignored', 'Bearer', 'Bearer one two'])(
    '无原 Bearer／非法认证 %j 不调用实时资源',
    async (authorization) => {
      await error(
        await call('', { authorization, cookie: 'ignored=session' }),
        401,
        'UNAUTHORIZED',
      );
      expect(hub.open).not.toHaveBeenCalled();
    },
  );
  it.each([
    '',
    '01',
    '-1',
    '1.0',
    '1e2',
    '+1',
    ' 1',
    '1 ',
    '000',
    '1,2',
    '12345678901234567890',
  ])('重连位置格式 %j 在开流之前拒绝，不读取数据库', async (position) => {
    await error(
      await call(`?afterVersion=${encodeURIComponent(position)}`),
      422,
      'INVALID_REQUEST',
    );
    expect(hub.open).not.toHaveBeenCalled();
  });
  it.each(['?afterVersion=0&afterVersion=0', '?afterVersion=0&afterVersion=1'])(
    '重复位置 %s 不通过首值／末值覆盖',
    async (suffix) => {
      await error(await call(suffix), 422, 'INVALID_REQUEST');
      expect(hub.open).not.toHaveBeenCalled();
    },
  );
  it.each(['', '01', '-1', '0, 1', '1e2'])(
    'Last-Event-ID %j 即使有显式 query 也必须格式有效',
    async (position) => {
      await error(
        await call('?afterVersion=0', { 'last-event-id': position }),
        422,
        'INVALID_REQUEST',
      );
      expect(hub.open).not.toHaveBeenCalled();
    },
  );
  it('只转发原 Bearer、两份位置及原请求取消信号，不让 Cookie／设备秘密／目标查询选择主体', async () => {
    const request = new Request(
      `http://localhost${endpoint}?afterVersion=0&userId=other&deviceId=other&role=super_admin`,
      {
        headers: {
          authorization: 'Bearer original',
          cookie: 'ignored=session',
          'x-device-token': 'ignored',
          'last-event-id': '99',
        },
      },
    );
    await error(
      await app.handle(request),
      503,
      'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
    );
    expect(hub.open).toHaveBeenCalledExactlyOnceWith({
      authorization: 'Bearer original',
      afterVersion: '0',
      lastEventId: '99',
      signal: request.signal,
    });
  });
  it('框架提供非空正文流时拒绝且不读取，Content-Length:0 不能覆盖实际正文', async () => {
    const request = new Request(`http://localhost${endpoint}`, {
      headers: { authorization: 'Bearer route-test', 'content-length': '0' },
    });
    const body = new ReadableStream();
    vi.spyOn(request, 'body', 'get').mockReturnValue(body);
    const read = vi.spyOn(request, 'text');
    await error(await app.handle(request), 422, 'INVALID_REQUEST');
    expect(body.locked).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(hub.open).not.toHaveBeenCalled();
  });
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
    { outcome: 'ahead', status: 409, code: 'SYNC_NOTIFICATION_VERSION_AHEAD' },
    {
      outcome: 'unavailable',
      status: 503,
      code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
    },
    {
      outcome: 'aborted',
      status: 503,
      code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
    },
  ] as const)(
    '开流前 $outcome 仍用 $status 固定 JSON 错误',
    async ({ outcome, status, code }) => {
      vi.mocked(hub.open).mockResolvedValue({ status: outcome });
      await error(await call(), status, code);
    },
  );
  it('开流限流为 429 并带整数秒 Retry-After，不伪装为 200 错误流', async () => {
    vi.mocked(hub.open).mockResolvedValue({
      status: 'limited',
      retryAfter: 17,
    });
    const response = await call();
    expect(response.headers.get('retry-after')).toBe('17');
    await error(response, 429, 'RATE_LIMITED');
  });
  it('未知内部异常既不回显也不记录，只返回项目 500', async () => {
    const logs = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    ];
    vi.mocked(hub.open).mockRejectedValue(new Error('不应发布的内部测试信息'));
    await error(await call(), 500, 'INTERNAL_SERVER_ERROR');
    expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
  });
  it('成功直接复用原生 SSE 字节格式，状态和心跳不加 Cookie／token 或已完成字段', async () => {
    const stream = new ReadableStream<SyncNotificationSsePayload>({
      start(controller) {
        controller.enqueue(
          sse({
            event: 'sync-notification',
            id: '12',
            data: {
              data: { version: '12', changedAt: '2026-11-27T00:00:00.000Z' },
            },
          }),
        );
        controller.enqueue(sse({ event: 'heartbeat', data: { data: {} } }));
        controller.close();
      },
    });
    vi.mocked(hub.open).mockResolvedValue({ status: 'opened', stream });
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/event-stream; charset=utf-8',
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(
      ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
        response.headers.has(name),
      ),
    ).toBe(false);
    const text = await response.text();
    expect(text).toContain('event: sync-notification\n');
    expect(text).toContain('id: 12\n');
    expect(text).toContain(
      'data: {"data":{"version":"12","changedAt":"2026-11-27T00:00:00.000Z"}}\n',
    );
    expect(text).toContain('event: heartbeat\ndata: {"data":{}}\n');
  });
  it('OpenAPI 必须声明实时 MIME 与 Bearer，不能把 SSE 当普通 JSON／text/plain', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const doc = (await response.json()) as {
      paths: Record<
        string,
        {
          get: {
            responses: Record<string, { content: Record<string, unknown> }>;
            requestBody?: unknown;
          };
        }
      >;
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.paths[endpoint]).toMatchObject({
      get: {
        security: [{ bearerAuth: [] }],
        operationId: 'streamOwnSyncNotifications',
        parameters: expect.arrayContaining([
          expect.objectContaining({
            in: 'query',
            name: 'afterVersion',
            required: false,
            schema: expect.objectContaining({ type: 'string', maxLength: 19 }),
          }),
          expect.objectContaining({
            in: 'header',
            name: 'last-event-id',
            required: false,
            schema: expect.objectContaining({ type: 'string', maxLength: 19 }),
          }),
        ]),
        responses: {
          200: {
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          401: expect.any(Object),
          403: expect.any(Object),
          409: expect.any(Object),
          422: expect.any(Object),
          429: expect.objectContaining({
            headers: { 'Retry-After': expect.any(Object) },
          }),
          500: expect.any(Object),
          503: expect.any(Object),
        },
      },
    });
    const operation = doc.paths[endpoint]?.get;
    expect(operation?.requestBody).toBeUndefined();
    expect(Object.keys(operation?.responses['200']?.content ?? {})).toEqual([
      'text/event-stream',
    ]);
    expect(doc.components.schemas).toMatchObject({
      SyncNotificationSignal: {
        properties: {
          data: {
            properties: {
              version: { type: 'string' },
              changedAt: expect.any(Object),
            },
            required: ['version', 'changedAt'],
          },
        },
        required: ['data'],
      },
      SyncNotificationHeartbeat: {
        properties: { data: { type: 'object', properties: {} } },
      },
      SyncNotificationStreamError: {
        properties: {
          error: {
            properties: {
              code: {
                enum: [
                  'UNAUTHORIZED',
                  'FORBIDDEN',
                  'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
                  'SYNC_NOTIFICATION_STREAM_CLOSED',
                ],
              },
            },
          },
        },
      },
    });
  });
});
