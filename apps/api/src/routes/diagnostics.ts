import { randomBytes } from 'node:crypto';
import { Elysia, t } from 'elysia';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import {
  configuration,
  configure,
  notify,
  openStream,
  settings,
} from '../diagnostics/state';
import {
  adminAccess,
  forbidden,
  forbiddenModel,
  unauthorizedModel,
} from '../plugins/admin-access';

const payload = randomBytes(512 * 1024);
const sizes = new Map(
  ['1', '16', '64', '512'].map((size) => [size, Number(size) * 1024]),
);
const requests = new RateLimiterMemory({ points: 120, duration: 60 });
const bandwidth = new RateLimiterMemory({ points: 8192, duration: 1 });
const hidden = { detail: { hide: true } };
const clientIp = (request: Request) =>
  request.headers.get('x-folinel-probe-ip') ?? 'local';
const unavailable = () =>
  new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
async function limited(limiter: RateLimiterMemory, key: string, points = 1) {
  try {
    await limiter.consume(key, points);
    return false;
  } catch (error) {
    if (error instanceof RateLimiterRes) return true;
    throw error;
  }
}
export const diagnosticsRoutes = new Elysia({ prefix: '/api/v1/diagnostics' })
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get('/config', hidden, () => ({ data: configuration() }))
  .get(
    '/page',
    hidden,
    () => new Response(null, { status: configuration().page ? 204 : 404 }),
  )
  .get('/status', hidden, async () => {
    if (!configuration().page) return unavailable();
    return { data: { api: true, sync: await syncHealthy() } };
  })
  .onBeforeHandle(async ({ request }) => {
    if (!configuration().enabled) return unavailable();
    if (await limited(requests, clientIp(request)))
      return new Response(null, { status: 429 });
  })
  .get('/allow', hidden, () => new Response(null, { status: 204 }))
  .get('/api', hidden, () => ({
    data: { status: 'ok', service: 'account-api' },
  }))
  .get('/download/:size', hidden, async ({ params }) => {
    const bytes = sizes.get(params.size);
    if (!bytes) return new Response(null, { status: 404 });
    if (await limited(bandwidth, 'transfer', bytes / 1024))
      return new Response(null, { status: 429 });
    return new Response(payload.subarray(0, bytes), {
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store, no-transform',
      },
    });
  })
  .post(
    '/upload',
    {
      ...hidden,
      body: t.Object({ payload: t.String({ pattern: '^x{65536}$' }) }),
    },
    () => ({ data: { bytes: 65536 } }),
  )
  .get('/events', hidden, ({ request, server }) => {
    if (!configuration().sse) return unavailable();
    // 仅诊断连接需要跨过 25 秒的心跳间隔。
    server?.timeout(request, 60);
    return openStream(request, clientIp(request));
  })
  .post(
    '/notify',
    {
      ...hidden,
      body: t.Object({
        key: t.String({ format: 'uuid' }),
        id: t.String({ format: 'uuid' }),
      }),
    },
    ({ body }) =>
      new Response(null, { status: notify(body.key, body.id) ? 204 : 404 }),
  );

// 固定回环地址，状态页共用短期结果，避免为每个访客创建上游连接。
let health: Promise<boolean> | undefined;
let nextCheck = 0;
function syncHealthy() {
  if (!health || Date.now() >= nextCheck) {
    nextCheck = Date.now() + 10000;
    health = fetch('http://127.0.0.1:8790/health', {
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    })
      .then(
        async (response) =>
          response.ok &&
          ((await response.json()) as { data?: { status?: string } }).data
            ?.status === 'ok',
      )
      .catch(() => false);
  }
  return health;
}
const access = { 401: unauthorizedModel, 403: forbiddenModel };
export const adminDiagnosticsRoutes = new Elysia({
  prefix: '/api/admin/v1/diagnostics',
})
  .use(adminAccess)
  .get('/settings', { ...hidden, response: access }, ({ adminUser, status }) =>
    adminUser.role === 'super_admin'
      ? { data: settings() }
      : status(403, forbidden),
  )
  .put(
    '/settings',
    {
      ...hidden,
      body: t.Object({
        page: t.Boolean(),
        enabled: t.Boolean(),
        sse: t.Boolean(),
        durationMinutes: t.Union([
          t.Literal(30),
          t.Literal(60),
          t.Literal(120),
          t.Literal(240),
        ]),
      }),
      response: access,
    },
    ({ adminUser, body, status }) => {
      if (adminUser.role !== 'super_admin') return status(403, forbidden);
      const data = configure(body);
      console.info(
        JSON.stringify({
          event: 'diagnostics_changed',
          actor: adminUser.id,
          ...data,
        }),
      );
      return { data };
    },
  );
