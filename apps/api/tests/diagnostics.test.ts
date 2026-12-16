import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { configure, settings } from '../src/diagnostics/state';
import { adminSessionAuth } from '../src/plugins/admin-access';

const app = createApp(undefined, { docsEnabled: false });
const base = 'http://localhost/api/v1/diagnostics/';
const probe = (path: string, options?: RequestInit) =>
  app.handle(new Request(base + path, options));
const open = { page: true, enabled: true, sse: true, durationMinutes: 30 };
const post = (body: unknown) => ({
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});
afterEach(() => {
  configure({ ...open, enabled: false });
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it('未开启时拒绝主动探测，关闭页面后拒绝直接访问', async () => {
  expect((await probe('config')).headers.get('cache-control')).toBe('no-store');
  for (const path of ['allow', 'events', 'download/1', 'api'])
    expect((await probe(path)).status).toBe(503);
  configure({ ...open, page: false });
  expect((await probe('page')).status).toBe(404);
});
it('仅超管开启限时窗口，到期自动关闭', async () => {
  vi.useFakeTimers();
  const change = () =>
    app.handle(
      new Request('http://localhost/api/admin/v1/diagnostics/settings', {
        ...post(open),
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer example',
        },
      }),
    );
  const auth = vi
    .spyOn(adminSessionAuth.api, 'getSession')
    .mockResolvedValue(null);
  expect((await change()).status).toBe(401);
  for (const role of ['admin', 'super_admin']) {
    auth.mockResolvedValue({
      user: { role, id: 'test' },
      session: {},
    } as Awaited<ReturnType<typeof adminSessionAuth.api.getSession>>);
    expect((await change()).status).toBe(role === 'admin' ? 403 : 200);
  }
  expect(settings().enabled).toBe(true);
  vi.advanceTimersByTime(1800000);
  expect(settings().enabled).toBe(false);
});
it('固定传输大小，拒绝任意负载', async () => {
  configure(open);
  expect((await (await probe('download/64')).arrayBuffer()).byteLength).toBe(
    65536,
  );
  expect((await probe('download/2')).status).toBe(404);
  expect(
    (await probe('upload', post({ payload: 'x'.repeat(65536) }))).status,
  ).toBe(200);
  expect((await probe('upload', post({ payload: 'invalid' }))).status).toBe(
    422,
  );
});
it('诊断流独立收通知，限额、取消与关停释放名额', async () => {
  configure(open);
  const body = (await probe('events')).body;
  if (!body) throw new Error('缺少响应流');
  const reader = body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  const key = first.split('data: ')[1]?.trim();
  const id = crypto.randomUUID();
  expect((await probe('notify', post({ key, id }))).status).toBe(204);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(id);
  const second = await probe('events');
  expect((await probe('events')).status).toBe(429);
  await second.body?.cancel();
  expect(settings().activeStreams).toBe(1);
  configure({ ...open, sse: false });
  expect((await reader.read()).done).toBe(true);
  expect(settings().activeStreams).toBe(0);
});
