import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import * as transport from '../src/libs/provider-http';
import { StorageMaintenance } from '../src/maintenance/storage';
import { reserveAiPoints } from '../src/routes/ai-points/service';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const path = '/api/admin/v1/ai-providers';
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
  vi.stubEnv('AI_MONTHLY_POINTS', '100');
  vi.stubEnv('AI_INPUT_POINTS_PER_1000_CHARS', '2');
  vi.stubEnv('AI_OUTPUT_POINTS_PER_1000_CHARS', '3');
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
    await store.transaction((tx) => tx.select().from(t.aiRequest)),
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

const chatPath = '/api/v1/account/ai/chat';
const message = () => ({
  requestId: randomUUID(),
  messages: [{ role: 'user', content: '测 试🙂' }],
});
const chat = (body: unknown = message(), owner = 'member') =>
  call('POST', body, owner, chatPath);
const billing = () => store.transaction((tx) => tx.select().from(t.aiRequest));
const usagePath = '/api/admin/v1/ai-usage';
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
      daily: [],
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
it('上海自然月按预留时间分组，月初包含、下月初排除，跨月结算不改变请求归属', async () => {
  await enable();
  await (await chat()).text();
  const [row] = await billing();
  if (!row) throw new Error('缺少结算请求');
  for (const [instant, expected] of [
    ['2024-01-31T15:59:59.999Z', null],
    ['2024-01-31T16:00:00Z', '2024-02-01'],
    ['2024-02-29T15:59:59.999Z', '2024-02-29'],
    ['2024-02-29T16:00:00Z', null],
  ] as const) {
    await store.transaction((tx) =>
      tx
        .update(t.aiRequest)
        .set({ createdAt: new Date(instant) })
        .where(eq(t.aiRequest.id, row.id)),
    );
    expect(await (await usage('root', '2024-02')).json()).toMatchObject({
      data: {
        users: expected ? 1 : 0,
        daily: expected ? [{ day: expected, chargedUnits: 9 }] : [],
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
      users: 1,
      daily: [
        {
          requests: 1,
          completed: 1,
          failed: 0,
          inputCharacters: 3,
          outputCharacters: 1,
          chargedUnits: 9,
        },
      ],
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
    data: { users: 0, daily: [], providers: [] },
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
it('阅读任务只允许固定模板，平台指令不计入会员输入', async () => {
  await enable();
  expect((await chat({ ...message(), task: 'arbitrary' })).status).toBe(422);
  const result = await (
    await chat({ ...message(), task: 'summaryPart' })
  ).text();
  expect(result).toContain('"chargedUnits":9');
  expect(
    vi.mocked(transport.postProviderJson).mock.calls[0]?.[2].messages,
  ).toEqual([
    { role: 'system', content: expect.stringContaining('700') },
    ...message().messages,
  ]);
});
it('生成仅限有效 Pro+，拒绝客户端指定模型、价格、系统消息、过长输入和余额不足', async () => {
  expect((await chat()).status).toBe(503);
  await enable({ maxInput: 3 });
  expect((await chat(message(), 'manager')).status).toBe(403);
  expect((await chat(message(), 'unknown')).status).toBe(401);
  for (const change of [
    { model: 'other' },
    { inputRate: 1 },
    { messages: [{ role: 'system', content: 'a' }] },
    { messages: [{ role: 'user', content: '1234' }] },
  ])
    expect((await chat({ ...message(), ...change })).status).toBe(422);
  vi.stubEnv('AI_MONTHLY_POINTS', '1');
  vi.stubEnv('AI_INPUT_POINTS_PER_1000_CHARS', '1000');
  expect((await chat()).status).toBe(402);
  expect(transport.postProviderJson).not.toHaveBeenCalled();
  expect(await billing()).toEqual([]);
});
it('首字前切换一次，按后台价格和实际字数结算，重复编号不再调用，跳过冷却站点', async () => {
  await enable({ inputRate: 5, outputRate: 9 });
  const body = message();
  const send = vi
    .mocked(transport.postProviderJson)
    .mockResolvedValueOnce(stream(secret, 429));
  const result = await chat(body);
  expect(result.headers.get('content-type')).toContain('text/event-stream');
  const content = await result.text();
  expect(content).toContain('event: delta\ndata: {"text":"好"}');
  expect(content).toContain('event: done');
  expect(content).toContain('"chargedUnits":24');
  expect(content).toContain('"remainingUnits":99976');
  expect(content).not.toContain(secret);
  expect((await chat(body)).status).toBe(409);
  expect(await billing()).toMatchObject([
    {
      state: 'settled',
      chargedUnits: 24,
      inputCharacters: 3,
      outputCharacters: 1,
    },
  ]);
  expect(
    await (
      await call('GET', undefined, 'member', '/api/v1/account/ai-points')
    ).json(),
  ).toMatchObject({
    data: {
      pricing: { inputUnitsPerCharacter: 5, outputUnitsPerCharacter: 9 },
      period: { spentUnits: 24, reservedUnits: 0 },
    },
  });
  await (await chat()).text();
  expect(send.mock.calls.map((c) => c[2].model)).toEqual([
    first.model,
    second.model,
    second.model,
  ]);
});
it('无效输入不切换不冷却，密钥失效暂停，全部失败退还，单站测试成功恢复', async () => {
  await enable();
  const send = vi
    .mocked(transport.postProviderJson)
    .mockResolvedValueOnce(stream(secret, 400))
    .mockResolvedValueOnce(stream(secret, 401))
    .mockRejectedValueOnce(new Error(secret));
  expect((await chat()).status).toBe(422);
  const result = await chat();
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain(secret);
  expect(await (await call()).json()).toMatchObject({
    data: {
      providers: [{ paused: true }, { cooldownUntil: expect.any(String) }],
    },
  });
  expect(await billing()).toMatchObject([
    { state: 'released' },
    { state: 'released' },
  ]);
  expect((await chat()).status).toBe(503);
  expect(send).toHaveBeenCalledTimes(3);
  expect((await probe()).status).toBe(200);
  expect(await (await call()).json()).toMatchObject({
    data: { providers: [{ paused: false }, {}] },
  });
});
it('429 明确返回余额耗尽时暂停，临时限流只冷却', async () => {
  await enable();
  vi.mocked(transport.postProviderJson).mockResolvedValueOnce(
    stream(
      JSON.stringify({
        error: { code: 'insufficient_quota', message: secret },
      }),
      429,
      'application/json',
    ),
  );
  const result = await (await chat()).text();
  expect(result).toContain('event: done');
  expect(result).not.toContain(secret);
  expect(await (await call()).json()).toMatchObject({
    data: {
      providers: [{ paused: true, cooldownUntil: null }, { paused: false }],
    },
  });
});
it('已经输出后断流不切站、不发送完成事件、释放预留', async () => {
  await enable();
  vi.mocked(transport.postProviderJson).mockResolvedValueOnce(stream(text));
  const content = await (await chat()).text();
  expect(content).toContain('event: delta');
  expect(content).toContain('event: error');
  expect(content).not.toContain('event: done');
  expect(transport.postProviderJson).toHaveBeenCalledOnce();
  expect(await billing()).toMatchObject([
    { outcome: 'failed', chargedUnits: 0, state: 'released' },
  ]);
});
it('截断超限回答按 Unicode 码点计费，空格不占字数', async () => {
  await enable({ maxOutput: 2 });
  vi.mocked(transport.postProviderJson).mockResolvedValueOnce(
    stream(text.replace('好', '🙂 好呀') + done),
  );
  const content = await (await chat()).text();
  expect(content).toContain('🙂 好');
  expect(content).not.toContain('呀');
  expect(content).toContain('"chargedUnits":12');
  expect(content).toContain('"truncated":true');
});
it('首字实时可读，并发受限，取消时关闭上游并按已输出结算一次', async () => {
  await enable({ concurrency: 1 });
  const response = new IncomingMessage(new Socket());
  response.statusCode = 200;
  response.headers['content-type'] = 'text/event-stream';
  response.push(Buffer.from(text));
  vi.mocked(transport.postProviderJson).mockResolvedValueOnce(response);
  const body = message();
  const reader = (await chat(body)).body?.getReader();
  if (!reader) throw new Error('缺少流式响应。');
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('好');
  expect((await chat(body)).status).toBe(409);
  expect((await chat()).status).toBe(429);
  await reader.cancel();
  await vi.waitFor(async () =>
    expect(await billing()).toMatchObject([
      { chargedUnits: 9, outcome: 'cancelled' },
    ]),
  );
  expect(response.destroyed).toBe(true);
  expect(await (await usage()).json()).toMatchObject({
    data: {
      daily: [{ requests: 1, cancelled: 1, chargedUnits: 9 }],
      providers: [{ calls: 1, cancelled: 1, failed: 0 }],
    },
  });
  expect(
    await store.transaction((tx) => tx.select().from(t.aiLedger)),
  ).toHaveLength(2);
});
it('首字前请求取消不切换、不扣点，重试原编号也不能再次发出', async () => {
  await enable();
  const abort = new AbortController();
  const body = message();
  const send = vi
    .mocked(transport.postProviderJson)
    .mockImplementationOnce(async (_url, _key, _body, signal) => {
      abort.abort();
      signal.throwIfAborted();
      return stream(text + done);
    });
  const response = await app.handle(
    new Request(`http://localhost${chatPath}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer member-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    }),
  );
  // Elysia 对已断开连接返回空占位响应，业务结果以原周期流水为准。
  expect(await response.text()).toBe('');
  expect(await billing()).toMatchObject([
    { outcome: 'cancelled', state: 'released', chargedUnits: 0 },
  ]);
  expect((await chat(body)).status).toBe(409);
  expect(send).toHaveBeenCalledOnce();
});
it('按实际历史消息计费，余额自动限制回答，忽略推理和用量块', async () => {
  vi.stubEnv('AI_MONTHLY_POINTS', '1');
  await enable({ inputRate: 100, outputRate: 200 });
  const messages = [
    { role: 'user', content: '甲' },
    { role: 'assistant', content: '乙' },
    { role: 'user', content: '丙 丁' },
  ];
  const send = vi
    .mocked(transport.postProviderJson)
    .mockResolvedValueOnce(
      stream(
        `data: {"choices":[{"delta":{"reasoning_content":"${secret}"}}]}\n\n${text}data: {"choices":[],"usage":{"completion_tokens":222}}\n\n${done}`,
      ),
    );
  const content = await (await chat({ ...message(), messages })).text();
  expect(content).not.toContain(secret);
  expect(content).toContain('"chargedUnits":600');
  expect(send.mock.calls[0]?.[2]).toMatchObject({ messages, max_tokens: 3 });
  expect(await billing()).toMatchObject([
    { inputCharacters: 4, outputCharacters: 1, outputLimit: 3 },
  ]);
});
it('维护任务幂等回收异常退出遗留的预留', async () => {
  await reserveAiPoints(
    'Bearer member-test',
    { requestId: randomUUID(), inputText: '示例', maxOutputCharacters: 10 },
    { now: new Date(Date.now() - 600000) },
  );
  const maintenance = new StorageMaintenance(store);
  await maintenance.runOnce();
  await maintenance.runOnce();
  expect(await billing()).toMatchObject([
    { state: 'released', chargedUnits: 0 },
  ]);
  expect(
    await store.transaction((tx) => tx.select().from(t.aiLedger)),
  ).toHaveLength(2);
});
