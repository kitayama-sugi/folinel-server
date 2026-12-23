import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { readCrdtArticles } from '../src/routes/library/crdt-read';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const requests: { url: URL; init?: RequestInit }[] = [];
const projection = {
  version: 'dmF1bHQ=',
  articles: [
    {
      entry: { id: 'article-1', title: '标题', leaked: 'no' },
      content: { body_key: 'body-1', extra: true },
      extra: true,
    },
  ],
};
const fetcher = vi.fn(async (input: URL, init?: RequestInit) => {
  const url = input;
  requests.push(init ? { url, init } : { url });
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  if (url.pathname.endsWith('/extension')) return Response.json(projection);
  return Response.json({ key: body.key, markdown: '正文' });
});

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'crdt-read-'));
  const file = join(directory, 'test.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  requests.length = 0;
  fetcher.mockClear();
  await store.transaction(async (tx) => {
    for (const id of ['owner', 'other']) {
      await tx.insert(t.user).values({
        id,
        email: `${id}@example.test`,
        emailVerified: true,
        name: id,
        role: 'user',
      });
      await tx.insert(t.session).values({
        id,
        userId: id,
        token: `${id}-token`,
        expiresAt: new Date(Date.now() + 60_000),
      });
    }
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('验证本人 Bearer，发送官方协议并只返回白名单投影和正文', async () => {
  const result = await readCrdtArticles('Bearer owner-token', { fetcher });
  expect(result).toEqual({
    version: 'dmF1bHQ=',
    articles: [
      {
        id: 'article-1',
        title: '标题',
        sourceVersion: 'dmF1bHQ=',
        bodyKey: 'body-1',
        body: '正文',
      },
    ],
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(requests.map(({ url }) => `${url.origin}${url.pathname}`)).toEqual([
    'http://127.0.0.1:8790/api/v1/account/library/crdt/extension',
    'http://127.0.0.1:8790/api/v1/account/library/crdt/body/get',
  ]);
  for (const request of requests) {
    expect(
      new Headers(request.init?.headers).get('x-folinel-sync-version'),
    ).toBe('1');
    expect(new Headers(request.init?.headers).get('authorization')).toBe(
      'Bearer owner-token',
    );
    expect(request.init?.redirect).toBe('error');
  }
});

it('无效／跨账号 Bearer 不触达 CRDT，且不允许配置远程目标', async () => {
  await expect(
    readCrdtArticles('Bearer missing-token', { fetcher }),
  ).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(
    readCrdtArticles('Bearer other-token', { fetcher }),
  ).resolves.toMatchObject({ version: 'dmF1bHQ=' });
  vi.stubEnv('CRDT_LOOPBACK_URL', 'http://attacker.example');
  await expect(
    readCrdtArticles('Bearer owner-token', { fetcher }),
  ).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('拒绝缺失正文与畸形投影，并规范化上游异常', async () => {
  const missingBody = vi.fn(async () =>
    Response.json({ error: 'missing' }, { status: 404 }),
  );
  await expect(
    readCrdtArticles('Bearer owner-token', { fetcher: missingBody }),
  ).rejects.toThrow('CRDT bridge read failed');
  const malformed = vi.fn(async () =>
    Response.json({
      version: 'v',
      articles: [{ entry: { id: 'x' }, content: {} }],
    }),
  );
  await expect(
    readCrdtArticles('Bearer owner-token', { fetcher: malformed }),
  ).rejects.toThrow('CRDT bridge read failed');
});

it('拒绝超量文章和请求超时', async () => {
  const many = vi.fn(async () =>
    Response.json({
      version: 'v',
      articles: Array.from({ length: 501 }, () => ({})),
    }),
  );
  await expect(
    readCrdtArticles('Bearer owner-token', { fetcher: many }),
  ).rejects.toThrow('CRDT bridge read failed');
  const stalled = vi.fn(
    (_input: URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      }),
  );
  await expect(
    readCrdtArticles('Bearer owner-token', { fetcher: stalled }),
  ).rejects.toThrow('CRDT bridge read failed');
});
