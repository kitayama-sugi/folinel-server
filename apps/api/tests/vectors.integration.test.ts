import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { releaseExpiredVectors } from '../src/routes/vectors/billing';
import * as transport from '../src/routes/vectors/transport';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const config = '/api/admin/v1/vector-providers';
const path = '/api/v1/account/vectors';
const secret = randomUUID();
const draft = {
  revision: 0,
  inputRate: 2,
  providers: ['a', 'b'].map((name, i) => ({
    id: randomUUID(),
    name,
    baseUrl: `https://${name}.example.com/v1`,
    model: 'Qwen/Qwen3-Embedding-8B',
    apiKey: secret,
    priority: i + 1,
    enabled: true,
    timeoutMs: 8000,
  })),
};
function call(url: string, method = 'GET', body?: unknown, owner = 'root') {
  return app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${owner}-test`,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
function vector(index = 0, size = 4096) {
  return Array.from({ length: size }, (_, i) => (i === index ? 2 : 0));
}
const response = { data: [{ index: 0, embedding: vector() }] };
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'vector-test-'));
  const file = join(directory, 'test.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('AI_MONTHLY_POINTS', '100');
  vi.stubEnv('AI_INPUT_POINTS_PER_1000_CHARS', '10');
  vi.stubEnv('AI_OUTPUT_POINTS_PER_1000_CHARS', '20');
  vi.spyOn(transport, 'postEmbeddings').mockResolvedValue(response);
  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['other', 'user'],
      ['manager', 'admin'],
    ] as const) {
      await tx.insert(t.user).values({
        id,
        email: `${id}@example.test`,
        emailVerified: true,
        name: id,
        role,
      });
      const expiresAt = new Date(Date.now() + 86400000);
      await tx
        .insert(t.session)
        .values({ id, userId: id, token: `${id}-test`, expiresAt });
      if (role === 'admin') continue;
      await tx
        .insert(t.membership)
        .values({ userId: id, plan: 'pro_plus', expiresAt });
      await tx
        .insert(t.aiSubscription)
        .values({ userId: id, anchorAt: new Date(Date.now() - 60000) });
    }
  });
  app = createApp(undefined, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});
async function configure() {
  const r = await call(config, 'PUT', draft);
  expect(r.status).toBe(200);
  expect(await r.text()).not.toContain(secret);
}
it('仅超管可编辑，密钥加密、原址留空复用、换址须重填，旧修订不能覆盖', async () => {
  for (const owner of ['other', 'manager']) {
    expect((await call(config, 'GET', undefined, owner)).status).toBe(403);
    expect((await call(config, 'PUT', draft, owner)).status).toBe(403);
  }
  await configure();
  expect(await (await call(config)).text()).not.toContain(secret);
  const read = () =>
    store.transaction((tx) => tx.select().from(t.vectorProvider));
  const saved = await read();
  expect(JSON.stringify(saved)).not.toContain(secret);
  expect((await call(config, 'PUT', draft)).status).toBe(409);
  const edit = {
    ...draft,
    revision: 1,
    providers: draft.providers.map((p) => ({ ...p, apiKey: undefined })),
  };
  expect((await call(config, 'PUT', edit)).status).toBe(200);
  expect((await read())[0]?.encryptedApiKey).toEqual(saved[0]?.encryptedApiKey);
  edit.revision = 2;
  for (const url of [
    'https://new.example.com/v1',
    'https://127.0.0.1',
    'http://invalid.test',
  ]) {
    const first = edit.providers[0];
    if (!first) throw new Error('缺少首个站点');
    first.baseUrl = url;
    expect((await call(config, 'PUT', edit)).status).toBe(422);
  }
});
it('主站故障切换、按索引恢复顺序、截取并归一化，重试不重复收费', async () => {
  await configure();
  const send = vi
    .mocked(transport.postEmbeddings)
    .mockRejectedValueOnce(new Error(secret))
    .mockResolvedValueOnce({
      data: [
        { index: 1, embedding: vector(1) },
        { index: 0, embedding: vector() },
      ],
    });
  const body = {
    requestId: randomUUID(),
    input: ['甲 乙', '丙'],
    purpose: 'document',
  };
  const result = await call(path, 'POST', body);
  expect(result.status).toBe(200);
  const { data } = (await result.json()) as {
    data: { chargedUnits: number; vectors: number[][] };
  };
  expect(data.chargedUnits).toBe(6);
  expect(data.vectors[0]).toHaveLength(1024);
  expect(data.vectors[0]?.[0]).toBe(1);
  expect(data.vectors[1]?.[1]).toBe(1);
  expect(send.mock.calls.map((c) => c[0])).toEqual([
    'https://a.example.com/v1/embeddings',
    'https://b.example.com/v1/embeddings',
  ]);
  expect((await call(path, 'POST', body)).status).toBe(409);
  expect(send).toHaveBeenCalledTimes(2);
  expect(
    (
      await call(path, 'POST', {
        ...body,
        requestId: randomUUID(),
        input: '查询',
        purpose: 'query',
      })
    ).status,
  ).toBe(200);
  expect(send.mock.calls[2]?.[0]).toContain('b.example.com');
  expect(
    await store.transaction((tx) => tx.select().from(t.aiPeriod)),
  ).toMatchObject([{ spentUnits: 10, reservedUnits: 0 }]);
});
it('索引整篇替换、相似度排序、跨账号隔离、删除免费', async () => {
  await configure();
  const index = (chunkId: string) =>
    call(`${path}/documents/doc`, 'PUT', {
      requestId: randomUUID(),
      chunks: [{ chunkId, text: '示例' }],
    });
  const search = (owner = 'root') =>
    call(
      `${path}/search`,
      'POST',
      { requestId: randomUUID(), query: '查询' },
      owner,
    );
  expect((await index('first')).status).toBe(200);
  expect((await index('next')).status).toBe(200);
  expect(await (await search()).json()).toMatchObject({
    data: { matches: [{ documentId: 'doc', chunkId: 'next', score: 1 }] },
  });
  expect(await (await search('other')).json()).toMatchObject({
    data: { matches: [] },
  });
  expect(
    (await call(`${path}/documents/doc`, 'DELETE', undefined, 'other')).status,
  ).toBe(200);
  expect(
    await store.transaction((tx) => tx.select().from(t.vectorDocument)),
  ).toHaveLength(1);
  await store.transaction((tx) =>
    tx.delete(t.membership).where(eq(t.membership.userId, 'root')),
  );
  expect((await call(`${path}/documents/doc`, 'DELETE')).status).toBe(200);
  expect(
    await store.transaction((tx) => tx.select().from(t.vectorDocument)),
  ).toHaveLength(0);
});
it('拒绝无权限或超余额请求，所有站点返回错误时释放预留', async () => {
  await configure();
  const generate = (owner: string, input = '测试') =>
    call(
      path,
      'POST',
      { requestId: randomUUID(), input, purpose: 'document' },
      owner,
    );
  expect((await generate('manager')).status).toBe(403);
  expect((await generate('missing')).status).toBe(401);
  vi.stubEnv('AI_MONTHLY_POINTS', '1');
  expect((await generate('root', '字'.repeat(501))).status).toBe(402);
  expect(transport.postEmbeddings).not.toHaveBeenCalled();
  vi.mocked(transport.postEmbeddings)
    .mockResolvedValueOnce({ data: [{ index: 0, embedding: vector(0, 512) }] })
    .mockRejectedValueOnce(new Error(secret));
  const result = await generate('root');
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain(secret);
  expect(
    await store.transaction((tx) => tx.select().from(t.aiPeriod)),
  ).toMatchObject([{ reservedUnits: 0, spentUnits: 0 }]);
});

it('测试只请求指定站点，使用固定文本，不占用会员额度', async () => {
  await configure();
  const url = `${config}/${draft.providers[1]?.id}/test`;
  expect((await call(url, 'POST', undefined, 'manager')).status).toBe(403);
  expect(await (await call(url, 'POST')).json()).toMatchObject({
    data: { dimensions: 1024 },
  });
  const send = vi.mocked(transport.postEmbeddings);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toBe('https://b.example.com/v1/embeddings');
  expect(send.mock.calls[0]?.[1] === secret).toBe(true);
  expect(send.mock.calls[0]?.[3]).toEqual(['Vector connection test']);
  expect(
    await store.transaction((tx) => tx.select().from(t.aiPeriod)),
  ).toHaveLength(0);
});

it('上游等待期间释放事务队列，重复请求不扣点，超时回收后拒绝迟到结果', async () => {
  await configure();
  const entered = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<unknown>();
  const send = vi
    .mocked(transport.postEmbeddings)
    .mockImplementationOnce(() => {
      entered.resolve();
      return stalled.promise;
    });
  const body = { requestId: randomUUID(), input: '测试', purpose: 'document' };
  const pending = call(path, 'POST', body);
  await entered.promise;
  try {
    expect((await call(path, 'POST', body)).status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      await store.transaction((tx) => tx.select().from(t.aiPeriod)),
    ).toMatchObject([{ reservedUnits: 4, spentUnits: 0 }]);
    await releaseExpiredVectors(store, new Date(Date.now() + 121000));
  } finally {
    stalled.resolve(response);
  }
  expect((await pending).status).toBe(409);
  expect(
    await store.transaction((tx) => tx.select().from(t.aiPeriod)),
  ).toMatchObject([{ reservedUnits: 0, spentUnits: 0 }]);
});

it('不同相似度的片段按得分排序，失败替换保留原索引', async () => {
  await configure();
  const send = vi.mocked(transport.postEmbeddings);
  send.mockResolvedValueOnce({
    data: [
      { index: 0, embedding: vector(1, 1024) },
      { index: 1, embedding: vector(0, 1024) },
    ],
  });
  const index = () =>
    call(`${path}/documents/abc`, 'PUT', {
      requestId: randomUUID(),
      chunks: [
        { chunkId: 'far', text: '第一段' },
        { chunkId: 'near', text: '第二段' },
      ],
    });
  expect((await index()).status).toBe(200);
  const result = await call(`${path}/search`, 'POST', {
    query: '查询',
    requestId: randomUUID(),
    limit: 2,
  });
  expect(await result.json()).toMatchObject({
    data: {
      matches: [
        { chunkId: 'near', score: 1 },
        { chunkId: 'far', score: 0 },
      ],
    },
  });
  send.mockResolvedValue({ data: [] });
  expect((await index()).status).toBe(503);
  expect(
    await store.transaction((tx) => tx.select().from(t.vectorDocument)),
  ).toHaveLength(2);
  expect(
    await store.transaction((tx) => tx.select().from(t.aiPeriod)),
  ).toMatchObject([{ reservedUnits: 0, spentUnits: 16 }]);
});
