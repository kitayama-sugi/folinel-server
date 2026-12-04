import { afterEach, describe, expect, it, vi } from 'vitest';
import { enforceSessionDevicePolicy } from '../src/auth/config';
import { checkDeviceRequest } from '../src/plugins/device-access';

vi.mock('../src/auth/config', () => ({ enforceSessionDevicePolicy: vi.fn() }));

describe('公开业务的设备认证前置边界', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });
  it.each([
    '/api/v1/account/sessions',
    '/api/admin/v1/users',
    '/api/%61dmin/v1/me',
    '/api/v1/account/library-other',
    '/api/v1/account/sync-notifications',
  ])(
    '本人及管理前缀 %s 只使用原 Bearer，不透传 Cookie 或客户端设备声明',
    async (path) => {
      vi.mocked(enforceSessionDevicePolicy).mockResolvedValue({
        checked: true,
        valid: true,
      });
      const response = await checkDeviceRequest(
        new Request(`http://localhost${path}`, {
          headers: {
            authorization: 'Bearer test-device-current',
            cookie: 'other-account=test-cookie',
            'x-device-token': 'other-device-secret',
          },
        }),
      );
      expect(response).toBeUndefined();
      const headers = vi.mocked(enforceSessionDevicePolicy).mock.calls[0]?.[0];
      expect(
        headers?.get('authorization') === 'Bearer test-device-current',
      ).toBe(true);
      expect([...(headers?.keys() ?? [])]).toEqual(['authorization']);
    },
  );
  it.each([
    '/health',
    '/api/v1/auth/register',
    '/api/auth/get-session',
    '/api/admin/v10/users',
    '/api/v1/account/library/changes',
    '/api/v1/account/library/folders',
    '/api/v1/account/sync-notifications/stream',
  ])('非业务前缀 %s 不擅自增加设备认证查询', async (path) => {
    expect(
      await checkDeviceRequest(
        new Request(`http://localhost${path}`, {
          headers: { authorization: 'Bearer test-device-current' },
        }),
      ),
    ).toBeUndefined();
    expect(enforceSessionDevicePolicy).not.toHaveBeenCalled();
  });
  it('没有合法 Bearer 时继续由原路由处理匿名或参数错误，不采用 Cookie', async () => {
    expect(
      await checkDeviceRequest(
        new Request('http://localhost/api/v1/account/sessions', {
          headers: { cookie: 'other=test-cookie' },
        }),
      ),
    ).toBeUndefined();
    expect(enforceSessionDevicePolicy).not.toHaveBeenCalled();
  });
  it('检查已撤销当前旧会话时返回脱敏 401，没有任何凭据', async () => {
    vi.mocked(enforceSessionDevicePolicy).mockResolvedValue({
      checked: true,
      valid: false,
    });
    const response = await checkDeviceRequest(
      new Request('http://localhost/api/v1/account/sessions', {
        headers: { authorization: 'Bearer test-device-current' },
      }),
    );
    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: '当前会话已失效，请重新登录。' },
    });
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(
      response?.headers.has('set-auth-token') ||
        response?.headers.has('set-device-token'),
    ).toBe(false);
  });
  it('本来就无效的会话继续交给原路由资格边界', async () => {
    vi.mocked(enforceSessionDevicePolicy).mockResolvedValue({
      checked: false,
      valid: false,
    });
    expect(
      await checkDeviceRequest(
        new Request('http://localhost/api/admin/v1/me', {
          headers: { authorization: 'Bearer test-device-current' },
        }),
      ),
    ).toBeUndefined();
  });
});
