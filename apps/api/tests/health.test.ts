import { t } from 'elysia';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';

describe('API 存活检查与错误边界', () => {
  it('GET /health 返回约定的 JSON', async () => {
    const response = await createApp().handle(
      new Request('http://localhost/health'),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ data: { status: 'ok' } });
  });

  it('未知路径返回固定 404，不回显请求信息', async () => {
    const response = await createApp().handle(
      new Request('http://localhost/missing?token=SENSITIVE_TEST_INPUT'),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: '接口不存在。' },
    });
  });

  it('未注册的方法返回 404', async () => {
    const response = await createApp().handle(
      new Request('http://localhost/health', { method: 'POST' }),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: '接口不存在。' },
    });
  });

  it.each([
    ['GET', '/api/v1/admin/diagnostics/settings'],
    ['PUT', '/api/v1/admin/diagnostics/settings'],
    ['GET', '/api/v1/diagnostics/config'],
    ['GET', '/api/v1/diagnostics/page'],
    ['GET', '/api/v1/diagnostics/status'],
    ['GET', '/api/v1/diagnostics/allow'],
    ['GET', '/api/v1/diagnostics/ping'],
    ['GET', '/api/v1/diagnostics/api'],
    ['GET', '/api/v1/diagnostics/sync'],
    ['GET', '/api/v1/diagnostics/download/64'],
    ['POST', '/api/v1/diagnostics/upload'],
    ['GET', '/api/v1/diagnostics/events'],
    ['POST', '/api/v1/diagnostics/notify'],
  ])('不提供网络诊断入口：%s %s', async (method, path) => {
    const response = await createApp().handle(
      new Request(`http://localhost${path}`, { method }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
  });

  it.each([
    ['GET', '/api/v1/account/backups'],
    [
      'PUT',
      '/api/v1/account/backups/Folinel-1796688000000-00000000-0000-4000-8000-000000000001.zip',
    ],
    [
      'GET',
      '/api/v1/account/backups/Folinel-1796688000000-00000000-0000-4000-8000-000000000001.zip',
    ],
    [
      'DELETE',
      '/api/v1/account/backups/Folinel-1796688000000-00000000-0000-4000-8000-000000000001.zip',
    ],
  ])('不提供服务器备份入口：%s %s', async (method, path) => {
    const response = await createApp().handle(
      new Request(`http://localhost${path}`, { method }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: '接口不存在。' },
    });
  });

  it('响应校验失败仍返回脱敏的 500，不误报为请求参数错误', async () => {
    const app = createApp().get(
      '/invalid-response',
      { response: { 200: t.Object({ data: t.Number() }) } },
      // 故意返回违反 schema 的响应，验证服务端错误不会泄露原值。
      () => ({ data: 'SENSITIVE_TEST_INPUT' }) as never,
    );

    const response = await app.handle(
      new Request('http://localhost/invalid-response'),
    );

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
});
