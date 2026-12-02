import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as devices from '../src/auth/device-management';

// 路由契约测试只隔离设备前置认证，真实策略在独立数据库测试中验证。
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

const app = createApp(undefined, { docsEnabled: false });
const endpoint = '/api/v1/account/devices';
const deviceId = '9c4d8b31-64e1-4c03-bd2c-5a0a9615e824';
const bearer = { authorization: 'Bearer route-test' };
const deviceItem = {
  id: deviceId,
  createdAt: '2026-11-27T00:00:00.000Z',
  lastLoggedInAt: '2026-11-27T00:00:00.000Z',
  isCurrent: true,
};
function call(
  path = endpoint,
  method = 'GET',
  headers: Record<string, string> = bearer,
  body?: unknown,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

describe('本人设备列表／退出接口契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('没有 Bearer 时设备列表拒绝，不提供匿名设备记录', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/v1/account/devices'),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    });
  });
  it('设备退出的路径必须是 UUID，不能用设备秘密替代', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/v1/account/devices/not-a-device-uuid', {
        method: 'DELETE',
        headers: { authorization: 'Bearer route-test' },
      }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
  });
  it('OpenAPI 公开本人列表和按设备退出，不创建后台设备入口', async () => {
    const response = await createApp(undefined, { docsEnabled: true }).handle(
      new Request('http://localhost/docs/json'),
    );
    const document = (await response.json()) as {
      paths: Record<string, unknown>;
    };
    expect(document.paths['/api/v1/account/devices']).toMatchObject({
      get: { security: [{ bearerAuth: [] }] },
    });
    expect(document.paths['/api/v1/account/devices/{deviceId}']).toMatchObject({
      delete: { security: [{ bearerAuth: [] }] },
    });
    expect(document.paths).not.toHaveProperty(
      '/api/admin/v1/users/{userId}/devices',
    );
    const list = document.paths[endpoint] as {
      get: {
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  properties: {
                    data: {
                      properties: {
                        devices: {
                          items: { properties: Record<string, unknown> };
                        };
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
    };
    expect(
      Object.keys(
        list.get.responses[200].content['application/json'].schema.properties
          .data.properties.devices.items.properties,
      ).toSorted(),
    ).toEqual(['createdAt', 'id', 'isCurrent', 'lastLoggedInAt']);
    expect(document.paths[`${endpoint}/{deviceId}`]).toMatchObject({
      delete: {
        parameters: expect.arrayContaining([
          expect.objectContaining({
            in: 'path',
            name: 'deviceId',
            required: true,
            schema: expect.objectContaining({ format: 'uuid' }),
          }),
        ]),
        responses: {
          404: expect.any(Object),
          401: expect.any(Object),
          403: expect.any(Object),
          422: expect.any(Object),
          500: expect.any(Object),
        },
      },
    });
    expect(document.paths[`${endpoint}/{deviceId}`]).not.toHaveProperty(
      'delete.requestBody',
    );
  });
  it('列表只转发当前 Bearer，四字段响应剔除设备秘密／哈希和 token', async () => {
    const extra = {
      ...deviceItem,
      credentialHash: 'private-field',
      deviceToken: 'private-field',
      token: 'private-field',
      userId: 'forged',
    };
    const list = vi
      .spyOn(devices, 'listOwnDevices')
      .mockResolvedValue({ status: 'listed', data: { devices: [extra] } });
    expect(
      await read(
        await call(`${endpoint}?userId=forged&isCurrent=false`, 'GET', {
          ...bearer,
          cookie: 'ignored=session',
          'x-device-token': 'ignored',
        }),
      ),
    ).toEqual({ data: { devices: [deviceItem] } });
    expect(list).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
    });
  });
  it('退出只转发路径 UUID 和当前 Bearer，正文／查询不能代退出或扩大范围', async () => {
    const revoke = vi
      .spyOn(devices, 'revokeOwnDevice')
      .mockResolvedValue({ status: 'revoked', data: { revokedCount: 111 } });
    expect(
      await read(
        await call(
          `${endpoint}/${deviceId}?userId=forged&revokeAll=true`,
          'DELETE',
          { ...bearer, cookie: 'ignored=session' },
          {
            userId: 'forged',
            role: 'super_admin',
            deviceId: 'forged',
            revokeAll: true,
          },
        ),
      ),
    ).toEqual({ data: { revokedCount: 111 } });
    expect(revoke).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
      deviceId,
    });
  });
  it.each([
    {},
    { cookie: 'ignored=session' },
    { authorization: 'Basic ignored' },
  ])('两个设备接口拒绝缺少 Bearer，不调用业务服务 %j', async (headers) => {
    const list = vi.spyOn(devices, 'listOwnDevices');
    const revoke = vi.spyOn(devices, 'revokeOwnDevice');
    for (const response of [
      await call(endpoint, 'GET', headers),
      await call(`${endpoint}/${deviceId}`, 'DELETE', headers),
    ])
      expect(await read(response, 401)).toMatchObject({
        error: { code: 'UNAUTHORIZED' },
      });
    expect(list).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
  ] as const)(
    '列表 $outcome 使用固定项目错误',
    async ({ outcome, status, code }) => {
      vi.spyOn(devices, 'listOwnDevices').mockResolvedValue({
        status: outcome,
      });
      expect(await read(await call(), status)).toMatchObject({
        error: { code },
      });
    },
  );
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
    { outcome: 'device_missing', status: 404, code: 'DEVICE_NOT_FOUND' },
  ] as const)(
    '退出 $outcome 使用固定项目错误',
    async ({ outcome, status, code }) => {
      vi.spyOn(devices, 'revokeOwnDevice').mockResolvedValue({
        status: outcome,
      });
      expect(
        await read(await call(`${endpoint}/${deviceId}`, 'DELETE'), status),
      ).toMatchObject({ error: { code } });
    },
  );
  it.each(['GET', 'DELETE'])(
    '设备 %s 未知异常脱敏为 500，不发布凭据',
    async (method) => {
      vi.spyOn(devices, 'listOwnDevices').mockRejectedValue(
        new Error('不应回显的设备／会话数据'),
      );
      vi.spyOn(devices, 'revokeOwnDevice').mockRejectedValue(
        new Error('不应回显的设备／会话数据'),
      );
      expect(
        await read(
          await call(
            method === 'GET' ? endpoint : `${endpoint}/${deviceId}`,
            method,
          ),
          500,
        ),
      ).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
    },
  );
  it.each([`DEV-${'0'.repeat(64)}`, 'x'.repeat(129)])(
    '非法设备标识 %s 在路由校验拒绝，不调用退出',
    async (id) => {
      const revoke = vi.spyOn(devices, 'revokeOwnDevice');
      expect(
        await read(await call(`${endpoint}/${id}`, 'DELETE'), 422),
      ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      expect(revoke).not.toHaveBeenCalled();
    },
  );
  it.each(['POST', 'DELETE', 'PATCH'])(
    '设备集合不开放 %s，不提供造设备／批量退出或编辑',
    async (method) => {
      const list = vi.spyOn(devices, 'listOwnDevices');
      const revoke = vi.spyOn(devices, 'revokeOwnDevice');
      expect((await call(endpoint, method)).status).toBe(404);
      expect(list).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
    },
  );
});
