import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import * as transport from '../src/libs/provider-http';
import { AI_PROMPT_TASKS } from '../src/routes/ai-prompts';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const path = '/api/v1/admin/ai-providers';
const secret = randomUUID();
const first = {
  id: randomUUID(),
  name: '主站',
  baseUrl: 'https://one.example.test/v1',
  model: 'vendor/Example-1',
  apiKey: secret,
  priority: 1,
  timeoutMs: 1000,
  enabled: true,
};
const second = {
  ...first,
  id: randomUUID(),
  name: '备站',
  baseUrl: 'https://two.example.test/v1',
  model: 'example-1',
  priority: 2,
  enabled: false,
};
const draft = {
  revision: 0,
  enabled: true,
  model: 'example-1',
  providers: [second, first],
};
const testPath = `${path}/${first.id}/test`;
const text = 'data: {"choices":[{"delta":{"content":"好"}}]}\r\n\r\n';
const done = 'data: [DONE]\n\n';
function stream(
  body: string,
  status = 200,
  type = 'text/event-stream; charset=utf-8',
) {
  const response = new IncomingMessage(new Socket());
  response.statusCode = status;
  response.headers['content-type'] = type;
  const bytes = Buffer.from(body);
  const split = bytes.indexOf('好') + 1;
  if (split) response.push(bytes.subarray(0, split));
  response.push(bytes.subarray(split));
  response.push(null);
  return response;
}
function call(method = 'GET', body?: unknown, owner = 'root', url = path) {
  return app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers: {
        authorization: `Bearer ${owner}-test`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}
const probe = (owner = 'root', url = testPath) =>
  call('POST', undefined, owner, url);
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ai-providers-'));
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '100000');
  vi.spyOn(transport, 'postProviderJson').mockImplementation(async () =>
    stream(text + done),
  );
  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['manager', 'admin'],
      ['member', 'user'],
    ] as const) {
      await tx.insert(t.user).values({
        id,
        name: id,
        role,
        emailVerified: true,
        email: `${id}@example.test`,
      });
      await tx.insert(t.session).values({
        id,
        userId: id,
        token: `${id}-test`,
        expiresAt: new Date(Date.now() + 60000),
      });
    }
  });
  await store.transaction(async (tx) => {
    await tx.insert(t.membership).values({
      userId: 'member',
      plan: 'pro_plus',
      expiresAt: new Date(Date.now() + 86400000),
    });
    await tx
      .insert(t.aiSubscription)
      .values({ userId: 'member', anchorAt: new Date(Date.now() - 86400000) });
    await tx.insert(t.aiPromptSettings).values({ id: 1, revision: 1 });
    await tx.insert(t.aiPromptTemplate).values(
      AI_PROMPT_TASKS.map((task) => ({
        task,
        revision: 1,
        template: `fixture ${task}`,
      })),
    );
  });
  app = createApp(undefined, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('初始关闭，仅超管可读取、发布或发起付费测试', async () => {
  expect(await (await call()).json()).toMatchObject({
    data: { revision: 0, enabled: false, model: null, providers: [] },
  });
  expect((await call('PUT', draft)).status).toBe(200);
  for (const [user, status] of [
    ['unknown', 401],
    ['manager', 403],
    ['member', 403],
  ] as const) {
    expect((await call('GET', undefined, user)).status).toBe(status);
    expect((await call('PUT', draft, user)).status).toBe(status);
    expect((await probe(user)).status).toBe(status);
  }
  expect((await probe('root', `${path}/${randomUUID()}/test`)).status).toBe(
    404,
  );
  expect(transport.postProviderJson).not.toHaveBeenCalled();
});

it('统一模型允许命名空间，拒绝混用模型、重复站点、无效地址和无可用站点的发布', async () => {
  for (const change of [
    { model: 'another' },
    { model: 'example-1:other' },
    { id: second.id },
    { priority: 2 },
    { baseUrl: 'https://TWO.example.test:443/v1/' },
    { baseUrl: 'https://127.0.0.1' },
    { baseUrl: 'http://one.example.test' },
    { baseUrl: 'invalid' },
    { baseUrl: 'https://one.example.test/v1/chat/completions' },
    { enabled: false },
    { timeoutMs: 999 },
    { apiKey: undefined },
  ]) {
    const result = await call('PUT', {
      ...draft,
      providers: [second, { ...first, ...change }],
    });
    expect(result.status).toBe(422);
    expect(await result.text()).not.toContain(secret);
  }
  expect(
    await store.transaction((tx) => tx.select().from(t.auditEvent)),
  ).toEqual([]);
});

it('整体更新按优先级读取，密钥不回传，原址保留，换址重填，拒绝旧修订且失败不改配置', async () => {
  const saved = await call('PUT', draft);
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toContain(secret);
  const read = await call();
  expect(read.headers.get('cache-control')).toBe('no-store');
  const data = await read.json();
  expect(JSON.stringify(data)).not.toContain(secret);
  expect(data).toMatchObject({
    data: {
      revision: 1,
      providers: [{ id: first.id, apiKeyConfigured: true }, { id: second.id }],
    },
  });
  expect(
    JSON.stringify(
      await store.transaction((tx) => tx.select().from(t.aiProvider)),
    ),
  ).not.toContain(secret);
  expect((await call('PUT', draft)).status).toBe(409);
  const edit = { ...first, apiKey: undefined };
  const update = { ...draft, revision: 1, providers: [edit] };
  expect(
    (
      await call('PUT', {
        ...update,
        providers: [{ ...edit, baseUrl: second.baseUrl }],
      })
    ).status,
  ).toBe(422);
  expect((await call('PUT', update)).status).toBe(200);
  expect((await probe()).status).toBe(200);
  expect(transport.postProviderJson).toHaveBeenCalledWith(
    `${first.baseUrl}/chat/completions`,
    secret,
    expect.objectContaining({
      model: first.model,
      stream: true,
      messages: [{ role: 'user', content: '请只回复 OK。' }],
    }),
    expect.any(AbortSignal),
  );
  expect((await probe('root', `${path}/${second.id}/test`)).status).toBe(404);
  const events = await store.transaction((tx) =>
    tx.select().from(t.auditEvent),
  );
  expect(
    events.filter((e) => e.eventType === 'ai_provider.updated'),
  ).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain(secret);
});

it('可在关闭状态单独测试已存站点；不向上游转发自定义消息，不返回原文，不扣点', async () => {
  expect((await call('PUT', { ...draft, enabled: false })).status).toBe(200);
  const result = await call(
    'POST',
    { messages: [{ role: 'user', content: secret }] },
    'root',
    `${path}/${second.id}/test`,
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({
    data: { latencyMs: expect.any(Number), firstTextMs: expect.any(Number) },
  });
  expect(transport.postProviderJson).toHaveBeenCalledExactlyOnceWith(
    `${second.baseUrl}/chat/completions`,
    secret,
    expect.objectContaining({
      model: second.model,
      messages: [{ role: 'user', content: '请只回复 OK。' }],
    }),
    expect.any(AbortSignal),
  );
  expect(
    await store.transaction((tx) => tx.select().from(t.aiWalletRequest)),
  ).toEqual([]);
});

it('非流式、站点异常、空输出、中途断流和超大响应均脱敏失败且不切换站点', async () => {
  await call('PUT', draft);
  const send = vi.mocked(transport.postProviderJson);
  const cases = [
    stream(secret, 401),
    stream(text + done, 200, 'application/json'),
    stream(done),
    stream(text),
    stream(`data: {"error":"${secret}"}\n\n${done}`),
    stream(`:${'x'.repeat(300000)}\n\n${text}${done}`),
  ];
  for (const response of cases) {
    send.mockResolvedValueOnce(response);
    const result = await probe();
    expect(result.status).toBe(503);
    expect(await result.text()).not.toContain(secret);
    expect(response.destroyed).toBe(true);
  }
  expect(send).toHaveBeenCalledTimes(cases.length);
});

it('只有角色和心跳时按首字时限结束并关闭上游，等待期间可读取配置', async () => {
  await call('PUT', draft);
  const response = new IncomingMessage(new Socket());
  response.statusCode = 200;
  response.headers['content-type'] = 'text/event-stream';
  response.push(
    Buffer.from(
      ': ping\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
    ),
  );
  const send = vi
    .mocked(transport.postProviderJson)
    .mockResolvedValueOnce(response);
  const pending = probe();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect((await call()).status).toBe(200);
  expect(response.destroyed).toBe(false);
  expect((await pending).status).toBe(503);
  expect(response.destroyed).toBe(true);
});

const chatPath = '/api/v1/account/ai/tasks';
const chat = () =>
  call(
    'POST',
    { requestId: randomUUID(), task: 'summary', text: '测 试🙂' },
    'member',
    chatPath,
  );
const usagePath = '/api/v1/admin/ai-usage';
const month = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
const usage = (owner = 'root', when = month) =>
  call('GET', undefined, owner, `${usagePath}?month=${when}`);
const cost = (revision = 0, costFen: number | null = 125, owner = 'root') =>
  call(
    'PUT',
    { month, providerId: first.id, revision, costFen },
    owner,
    `${usagePath}/cost`,
  );
it('用量与成本仅限超管，校验月份、分值、历史站点和修订号', async () => {
  for (const [owner, status] of [
    ['unknown', 401],
    ['manager', 403],
    ['member', 403],
  ] as const) {
    expect((await usage(owner)).status).toBe(status);
    expect((await cost(0, 125, owner)).status).toBe(status);
  }
  expect((await usage('root', '2026-13')).status).toBe(422);
  expect((await cost(0, 1.5)).status).toBe(422);
  expect((await cost()).status).toBe(404);
  await enable();
  await probe();
  expect((await cost()).status).toBe(200);
  await probe();
  expect((await cost()).status).toBe(409);
  expect(await (await usage()).json()).toMatchObject({
    data: {
      providers: [{ costFen: 125, revision: 1, tests: 2, calls: 2 }],
    },
  });
  expect((await cost(1, 0)).status).toBe(200);
  expect((await cost(2, null)).status).toBe(200);
  expect(await (await usage()).json()).toMatchObject({
    data: { providers: [{ costFen: null, revision: 3 }] },
  });
  expect(
    (await store.transaction((tx) => tx.select().from(t.auditEvent))).filter(
      (x) => x.eventType === 'ai_provider.cost_updated',
    ),
  ).toHaveLength(3);
});
it('钱包统计按上海自然月及预留时间归属', async () => {
  await enable();
  expect(await (await chat()).text()).toContain('"chargedUnits":4');
  const path = '/api/v1/admin/ai-wallet-usage?month=2024-02';
  expect((await call('GET', undefined, 'manager', path)).status).toBe(403);
  for (const [instant, included] of [
    ['2024-01-31T15:59:59.999Z', false],
    ['2024-01-31T16:00:00Z', true],
    ['2024-02-29T15:59:59.999Z', true],
    ['2024-02-29T16:00:00Z', false],
  ] as const) {
    await store.transaction((tx) =>
      tx.update(t.aiWalletRequest).set({ createdAt: new Date(instant) }),
    );
    expect(await (await call('GET', undefined, 'root', path)).json()).toEqual({
      data: {
        month: '2024-02',
        unitScale: 500,
        categories: included
          ? [
              {
                category: 'generation',
                requests: 1,
                settled: 1,
                released: 0,
                reserved: 0,
                chargedUnits: 4,
              },
            ]
          : [],
      },
    });
  }
});
it('生成按会员请求统计，站点重试逐次计数；站点删除后保留账单，结果不含身份、密钥和内容', async () => {
  await enable();
  vi.mocked(transport.postProviderJson).mockResolvedValueOnce(stream('', 503));
  await (await chat()).text();
  await cost();
  expect(
    (
      await call('PUT', {
        ...draft,
        revision: 1,
        enabled: false,
        providers: [],
      })
    ).status,
  ).toBe(200);
  const report = await (await usage()).json();
  expect(report).toMatchObject({
    data: {
      month,
    },
  });
  expect(report).toHaveProperty(
    'data.providers',
    expect.arrayContaining([
      expect.objectContaining({
        name: first.name,
        calls: 1,
        failed: 1,
        costFen: 125,
      }),
      expect.objectContaining({
        name: second.name,
        calls: 1,
        failed: 0,
        firstTextCount: 1,
        costFen: null,
      }),
    ]),
  );
  for (const sensitive of [secret, first.baseUrl, 'member', '测 试', '好'])
    expect(JSON.stringify(report)).not.toContain(sensitive);
  expect(await (await usage('root', '2000-01')).json()).toMatchObject({
    data: { providers: [] },
  });
});
async function enable(options = {}) {
  expect(
    (
      await call('PUT', {
        ...draft,
        providers: [first, { ...second, enabled: true }],
        ...options,
      })
    ).status,
  ).toBe(200);
}
