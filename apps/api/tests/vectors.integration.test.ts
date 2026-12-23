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
import {
  indexLibraryArticle,
  retrieveLibraryEvidence,
} from '../src/routes/vectors/service';
import * as transport from '../src/routes/vectors/transport';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const config = '/api/v1/admin/vector-providers';
const path = '/api/v1/account/vectors';
const secret = randomUUID();
const draft = {
  revision: 0,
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
type Article = { id: string; title: string; bodyKey: string; body: string };
const libraries = new Map<string, { version: string; articles: Article[] }>();
function article(id: string, body: string, bodyKey = `${id}-key`): Article {
  return { id, body, bodyKey, title: `标题 ${id}` };
}
function library(user: string, version: string, ...articles: Article[]) {
  libraries.set(user, { version, articles });
}
const index = (id: string, owner = 'root') =>
  call(`${path}/documents/${id}`, 'PUT', undefined, owner);
const search = (query: string, fields = {}, owner = 'root') =>
  call(
    `${path}/search`,
    'POST',
    { requestId: randomUUID(), query, ...fields },
    owner,
  );
const walletRequests = () =>
  store.transaction((tx) => tx.select().from(t.aiWalletRequest));
const storedIndex = () =>
  store.transaction((tx) => tx.select().from(t.aiVectorIndex));
const storedChunks = () =>
  store.transaction((tx) => tx.select().from(t.vectorDocument));
const embeddings = (input: string[]) => ({
  data: input.map((_, index) => ({ index, embedding: vector() })),
});
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'vector-test-'));
  const file = join(directory, 'test.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '100000');
  libraries.clear();
  library('root', 'v1');
  library('other', 'v1');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const bearer = new Headers(init?.headers).get('authorization');
    const owner = bearer?.match(/^Bearer (.+)-test$/)?.[1];
    const snapshot = libraries.get(owner ?? '');
    expect(url.origin).toBe('http://127.0.0.1:8790');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('x-folinel-sync-version')).toBe('1');
    if (!snapshot) return new Response(null, { status: 401 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (url.pathname.endsWith('/extension'))
      return Response.json({
        version: snapshot.version,
        ...(body.version === snapshot.version
          ? {}
          : {
              articles: snapshot.articles.map(({ id, title, bodyKey }) => ({
                entry: { id, title },
                content: { body_key: bodyKey },
              })),
            }),
      });
    const row = snapshot.articles.find(({ bodyKey }) => bodyKey === body.key);
    return row
      ? Response.json({ key: row.bodyKey, markdown: row.body })
      : new Response(null, { status: 404 });
  });
  vi.spyOn(transport, 'postEmbeddings').mockImplementation(
    async (_url, _key, _model, input) => embeddings(input),
  );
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
it('只索引本人 CRDT 正文，主站失败切换，增量重试不重复收费', async () => {
  await configure();
  const sample = article('doc', '甲 乙 😀');
  library('root', 'v1', sample);
  const send = vi
    .mocked(transport.postEmbeddings)
    .mockRejectedValueOnce(new Error(secret));
  expect((await call(path, 'POST', { input: '客户端文本' })).status).toBe(404);
  expect(
    (
      await call(`${path}/documents/doc`, 'PUT', {
        chunks: [{ text: '客户端文本' }],
      })
    ).status,
  ).toBe(422);
  expect((await index('doc', 'other')).status).toBe(404);
  expect(await (await index('doc')).json()).toMatchObject({
    data: { indexed: 1, chargedUnits: 3 },
  });
  expect(send.mock.calls.map(([url, , , input]) => [url, input])).toEqual([
    [
      'https://a.example.com/v1/embeddings',
      [`${sample.title}\n\n${sample.body}`],
    ],
    [
      'https://b.example.com/v1/embeddings',
      [`${sample.title}\n\n${sample.body}`],
    ],
  ]);
  const fingerprint = (await storedIndex())[0]?.sourceVersion;
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
  library('root', 'v2', sample, article('another', '另一篇'));
  expect(await (await index('doc')).json()).toMatchObject({
    data: { indexed: 1, chargedUnits: 0 },
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect((await storedIndex())[0]?.sourceVersion).toBe(fingerprint);
  expect(await walletRequests()).toMatchObject([
    { category: 'embedding_index', state: 'settled', inputUnits: 3 },
  ]);
  expect(JSON.stringify(await storedIndex())).not.toContain(sample.body);
});

it('跨账号同 ID 隔离，检索与生成不重复扣 query，删除及正文更新立即不再返回旧索引', async () => {
  await configure();
  library(
    'root',
    'v1',
    article('doc', '本人的证据'),
    article('unindexed', '不读取'),
  );
  library('other', 'v1', article('doc', '其他人的证据'));
  await index('doc');
  await index('doc', 'other');
  const response = await search('证 据', { articleId: 'doc' });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({
    data: {
      chargedUnits: 2,
      evidence: [
        { articleId: 'doc', chunkId: 'chunk-1', text: '本人的证据', score: 1 },
      ],
    },
  });
  expect(
    await (await search('查询', { articleId: 'unindexed' })).json(),
  ).toMatchObject({ data: { chargedUnits: 0, evidence: [] } });
  expect(await (await search('查询', {}, 'other')).json()).toMatchObject({
    data: { evidence: [{ text: '其他人的证据' }] },
  });
  const before = await walletRequests();
  expect(
    await retrieveLibraryEvidence('Bearer root-test', {
      query: '证据',
      billing: 'generation',
    }),
  ).toMatchObject({ chargedUnits: 0, evidence: [{ text: '本人的证据' }] });
  expect(await walletRequests()).toEqual(before);
  expect((await search('查询', { billing: 'generation' })).status).toBe(422);
  library('root', 'v2', article('doc', '修改后的正文', 'new-key'));
  expect(await (await search('查询')).json()).toMatchObject({
    data: { chargedUnits: 0, evidence: [] },
  });
  expect(await storedChunks()).toHaveLength(2);
  library('root', 'v3');
  expect(await (await search('查询')).json()).toMatchObject({
    data: { evidence: [] },
  });
  expect(await storedChunks()).toMatchObject([
    { userId: 'other', documentId: 'doc' },
  ]);
  expect(await storedIndex()).toMatchObject([
    { userId: 'other', documentId: 'doc' },
  ]);
  await store.transaction((tx) =>
    tx.delete(t.membership).where(eq(t.membership.userId, 'other')),
  );
  expect(
    (await call(`${path}/documents/doc`, 'DELETE', undefined, 'other')).status,
  ).toBe(200);
  expect(await storedIndex()).toHaveLength(0);
});

it('拒绝无权限、超余额、缺失正文和上游异常；失败释放共享钱包预留', async () => {
  await configure();
  library('root', 'v1', article('doc', '测试'));
  expect((await index('doc', 'manager')).status).toBe(403);
  expect((await index('doc', 'missing')).status).toBe(401);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '1');
  expect((await index('doc')).status).toBe(402);
  expect(transport.postEmbeddings).not.toHaveBeenCalled();
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '100000');
  const missing = article('doc', '测试');
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(
    Response.json({
      version: 'v1',
      articles: [{ entry: missing, content: { body_key: 'missing-key' } }],
    }),
  );
  expect((await index('doc')).status).toBe(503);
  expect(await walletRequests()).toHaveLength(0);
  vi.mocked(transport.postEmbeddings)
    .mockResolvedValueOnce({ data: [{ index: 0, embedding: vector(0, 512) }] })
    .mockRejectedValueOnce(new Error(secret));
  const result = await index('doc');
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain(secret);
  expect(await walletRequests()).toMatchObject([
    { state: 'released', chargedGiftUnits: 0, chargedPurchasedUnits: 0 },
  ]);
  expect(await storedIndex()).toHaveLength(0);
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
  expect(await walletRequests()).toHaveLength(0);
});

it('上游等待不占数据库事务；版本变化或会话撤销不覆盖之前的索引', async () => {
  await configure();
  library('root', 'v1', article('doc', '原文'));
  expect((await index('doc')).status).toBe(200);
  const old = await storedIndex();
  const update = article('doc', '新文章', 'next-key');
  library('root', 'v2', update);
  const enter = Promise.withResolvers<void>();
  const stall = Promise.withResolvers<unknown>();
  vi.mocked(transport.postEmbeddings).mockImplementationOnce(() => {
    enter.resolve();
    return stall.promise;
  });
  const pending = index('doc');
  await enter.promise;
  try {
    expect((await index('doc')).status).toBe(409);
    expect((await walletRequests()).map(({ state }) => state)).toEqual([
      'settled',
      'reserved',
    ]);
    library('root', 'v3');
  } finally {
    stall.resolve(response);
  }
  expect(await (await pending).json()).toMatchObject({
    error: { code: 'VECTOR_SOURCE_CHANGED' },
  });
  expect(await storedIndex()).toEqual(old);
  library('root', 'v4', update);
  vi.mocked(transport.postEmbeddings).mockImplementationOnce(async () => {
    await store.transaction((tx) =>
      tx.delete(t.session).where(eq(t.session.userId, 'root')),
    );
    return response;
  });
  expect((await index('doc')).status).toBe(401);
  expect(await storedIndex()).toEqual(old);
  expect((await walletRequests()).map(({ state }) => state)).toEqual([
    'settled',
    'released',
    'released',
  ]);
});

it('检索按相似度排序且 Unicode 证据预算有界；失败或取消释放检索预留', async () => {
  await configure();
  const body =
    '甲'.repeat(1500) +
    '乙'.repeat(1500) +
    '😀'.repeat(1500) +
    '丁'.repeat(1500) +
    '戊'.repeat(1500);
  library('root', 'v1', article('doc', body));
  const send = vi.mocked(transport.postEmbeddings).mockResolvedValueOnce({
    data: [1, 0, 0, 0, 0].map((axis, index) => ({
      index,
      embedding: vector(axis, 1024),
    })),
  });
  expect((await index('doc')).status).toBe(200);
  const result = (await (await search('查询')).json()) as {
    data: {
      evidence: {
        chunkId: string;
        score: number;
        text: string;
        title: string;
      }[];
    };
  };
  expect(
    result.data.evidence.map(({ chunkId, score }) => ({ chunkId, score })),
  ).toEqual([
    { chunkId: 'chunk-2', score: 1 },
    { chunkId: 'chunk-3', score: 1 },
    { chunkId: 'chunk-4', score: 1 },
    { chunkId: 'chunk-5', score: 1 },
  ]);
  expect(
    result.data.evidence.reduce(
      (n, item) => n + Array.from(item.title + item.text).length,
      0,
    ),
  ).toBe(6000);
  const controller = new AbortController();
  send.mockImplementationOnce(async () => {
    controller.abort();
    return response;
  });
  await expect(
    retrieveLibraryEvidence(
      'Bearer root-test',
      { query: '取消' },
      controller.signal,
    ),
  ).rejects.toMatchObject({ code: 'VECTOR_UNAVAILABLE' });
  expect((await walletRequests()).map(({ state }) => state)).toEqual([
    'settled',
    'settled',
    'released',
  ]);
});

it('检索去重、同请求不重复收费，检索中删除的文章不返回证据', async () => {
  await configure();
  const sample = article('doc', '相'.repeat(3000));
  library('root', 'v1', sample);
  expect((await index('doc')).status).toBe(200);
  const requestId = randomUUID();
  const query = (text: string) => search(text, { requestId, limit: 2 });
  expect(await (await query('查找')).json()).toMatchObject({
    data: { chargedUnits: 2, evidence: [{ chunkId: 'chunk-1' }] },
  });
  expect((await query('查找')).status).toBe(409);
  expect((await query('另外查找')).status).toBe(409);
  const send = vi.mocked(transport.postEmbeddings);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockImplementationOnce(async () => {
    library('root', 'v2');
    return response;
  });
  const changed = await search('又一次');
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({
    error: { code: 'VECTOR_SOURCE_CHANGED' },
  });
  expect((await walletRequests()).map(({ state }) => state)).toEqual([
    'settled',
    'settled',
    'released',
  ]);
  expect(await (await search('已删除')).json()).toMatchObject({
    data: { chargedUnits: 0, evidence: [] },
  });
  expect(await storedChunks()).toHaveLength(0);
});

it('索引取消只结算已确认的批次，不发布不完整索引', async () => {
  await configure();
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '50000');
  library('root', 'v1', article('doc', '字'.repeat(25000)));
  const firstBatch = {
    data: Array.from({ length: 12 }, (_, index) => ({
      index,
      embedding: vector(0, 1024),
    })),
  };
  const firstFinished = Promise.withResolvers<void>();
  const controller = new AbortController();
  vi.mocked(transport.postEmbeddings)
    .mockImplementationOnce(async () => {
      setTimeout(() => firstFinished.resolve(), 10);
      return firstBatch;
    })
    .mockImplementationOnce(async () => {
      await firstFinished.promise;
      controller.abort();
      return response;
    });
  await expect(
    indexLibraryArticle('Bearer root-test', 'doc', controller.signal),
  ).rejects.toMatchObject({ code: 'VECTOR_UNAVAILABLE' });
  expect(await storedIndex()).toEqual([]);
  expect(await walletRequests()).toMatchObject([
    { state: 'settled', inputUnits: 18000, chargedGiftUnits: 18000 },
  ]);
});

it('鉴权失败自动暂停向量站点，记录用量并支持超管月度核账与文档级并发索引', async () => {
  await configure();
  library(
    'root',
    'v1',
    article('doc-a', '文档甲正文'),
    article('doc-b', '文档乙正文'),
  );
  // 1) 主站 401 鉴权错误应自动 paused 并切到备站，后续不再尝试已暂停主站
  const send = vi
    .mocked(transport.postEmbeddings)
    .mockRejectedValueOnce(new transport.VectorUpstreamError(true, 'HTTP 401'));
  expect((await index('doc-a')).status).toBe(200);
  const configAfter = (await (await call(config)).json()) as {
    data: {
      revision: number;
      providers: { id: string; paused: boolean }[];
    };
  };
  expect(configAfter.data.providers[0]?.paused).toBe(true);
  expect(configAfter.data.providers[1]?.paused).toBe(false);

  // 2) 文档级锁允许同账号并行索引两篇不同文档，同文档并发返回 409
  const enterA = Promise.withResolvers<void>();
  const enterB = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  library(
    'root',
    'v2',
    article('doc-a', '文档甲更新', 'doc-a-v2'),
    article('doc-b', '文档乙更新', 'doc-b-v2'),
  );
  let inFlight = 0;
  send.mockImplementation(async (_url, _key, _model, input) => {
    inFlight++;
    if (inFlight === 1) enterA.resolve();
    if (inFlight === 2) enterB.resolve();
    await release.promise;
    return embeddings(input);
  });
  const pA = index('doc-a');
  await enterA.promise;
  const pB = index('doc-b');
  await enterB.promise;
  expect((await index('doc-a')).status).toBe(409);
  release.resolve();
  expect((await pA).status).toBe(200);
  expect((await pB).status).toBe(200);

  // 3) 向量月度用量报表与账单录入（含权限与乐观锁）
  const month = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
  expect(
    (
      await call(
        `/api/v1/admin/vector-usage?month=${month}`,
        'GET',
        undefined,
        'manager',
      )
    ).status,
  ).toBe(403);
  const usageRes = await call(`/api/v1/admin/vector-usage?month=${month}`);
  expect(usageRes.status).toBe(200);
  const usage = (await usageRes.json()) as {
    data: {
      month: string;
      providers: {
        providerId: string;
        calls: number;
        failed: number;
        revision: number;
      }[];
    };
  };
  expect(usage.data.month).toBe(month);
  const activeProvider = usage.data.providers.find(
    (row) => row.providerId === draft.providers[1]?.id,
  );
  expect(activeProvider?.calls).toBeGreaterThanOrEqual(3);
  const costRes = await call('/api/v1/admin/vector-usage/cost', 'PUT', {
    month,
    providerId: activeProvider?.providerId,
    costFen: 1234,
    revision: activeProvider?.revision ?? 0,
  });
  expect(costRes.status).toBe(200);
  expect(await costRes.json()).toMatchObject({
    data: { costFen: 1234, revision: (activeProvider?.revision ?? 0) + 1 },
  });
  expect(
    (
      await call('/api/v1/admin/vector-usage/cost', 'PUT', {
        month,
        providerId: activeProvider?.providerId,
        costFen: 2000,
        revision: activeProvider?.revision ?? 0,
      })
    ).status,
  ).toBe(409);
});
