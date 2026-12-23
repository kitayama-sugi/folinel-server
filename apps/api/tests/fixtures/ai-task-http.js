import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import { closeDatabase, db } from '../../src/db/sqlite/runtime';
import * as t from '../../src/db/sqlite/schema';

// 真实 Bun HTTP 与临时业务库；只替换供应商传输，不发网络请求或录入真实密钥。
const directory = mkdtempSync(join(tmpdir(), 'folinel-ai-bun-'));
const path = join(directory, 'isolated.sqlite');
process.env.SQLITE_DATABASE_PATH = path;
process.env.AI_MONTHLY_GIFT_UNITS = '1000';
function upstream() {
  const response = new IncomingMessage(new Socket());
  response.statusCode = 200;
  response.headers['content-type'] = 'text/event-stream';
  response.push('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
  return response;
}
let stub = upstream();
mock.module('../../src/libs/provider-http', () => ({
  postProviderJson: async () => stub,
}));
const { aiTaskRoutes } = await import('../../src/routes/ai-chat/task-route');
const { keys } = await import('../../src/routes/ai-providers/service');
const app = new Elysia().use(aiTaskRoutes);
try {
  await initializeSqliteDatabase(path);
  await db.transaction(async (tx) => {
    const userId = 'isolated';
    const expiresAt = new Date(Date.now() + 60_000);
    const provider = {
      id: randomUUID(),
      name: '测试',
      baseUrl: 'https://example.test/v1',
      model: 'chosen',
      priority: 1,
      enabled: true,
      timeoutMs: 1000,
    };
    await tx.insert(t.user).values({
      id: userId,
      name: '测试',
      email: 'stub@example.test',
      emailVerified: true,
    });
    await tx
      .insert(t.session)
      .values({ id: userId, userId, token: 'isolated-token', expiresAt });
    await tx
      .insert(t.membership)
      .values({ userId, plan: 'pro_plus', expiresAt });
    await tx.insert(t.aiSettings).values({
      id: 1,
      revision: 1,
      enabled: true,
      maxOutput: 32,
      model: 'chosen',
    });
    await tx.insert(t.aiProvider).values({
      ...provider,
      encryptedApiKey: keys.seal(provider, 'isolated-provider-key'),
    });
    await tx.insert(t.aiPromptSettings).values({ id: 1, revision: 1 });
    await tx
      .insert(t.aiPromptTemplate)
      .values({ task: 'summary', template: '测试摘要', revision: 1 });
  });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  assert.ok(app.server);
  const readWallet = () =>
    db.transaction((tx) => tx.select().from(t.aiWalletRequest));
  const execute = (requestId, signal) =>
    fetch(new URL('/api/v1/account/ai/tasks', app.server.url), {
      method: 'POST',
      headers: {
        authorization: 'Bearer isolated-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ task: 'summary', requestId, text: '甲 🐈\n乙' }),
      signal,
    });
  const requestId = randomUUID();
  const response = await execute(requestId, AbortSignal.timeout(4000));
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get('content-type') ?? '',
    /^text\/event-stream/,
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /event: delta/);
  assert.equal((await readWallet())[0]?.state, 'reserved');
  stub.push('data: [DONE]\n\n');
  stub.push(null);
  let tail = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    tail += decoder.decode(value, { stream: true });
  }
  assert.match(tail, /event: done/);
  assert.match(tail, /"chargedUnits":4/);
  assert.equal((await readWallet())[0]?.state, 'settled');

  stub = upstream();
  const client = new AbortController();
  const interrupted = randomUUID();
  const interruptedResponse = await execute(interrupted, client.signal);
  assert.match(
    decoder.decode((await interruptedResponse.body.getReader().read()).value),
    /event: delta/,
  );
  client.abort();
  const deadline = Date.now() + 3000;
  for (;;) {
    const row = (await readWallet()).find(
      (item) => item.idempotencyKey === `task:${interrupted}`,
    );
    if (row?.state === 'settled') {
      assert.equal(row.chargedGiftUnits, 4);
      break;
    }
    assert.ok(Date.now() < deadline, '真实 HTTP 断开后应清理预留');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(stub.destroyed);
  console.log('Bun AI SSE 首帧与结算通过。');
} finally {
  stub.destroy();
  if (app.server) await app.stop(true);
  await closeDatabase();
  rmSync(directory, { recursive: true, force: true });
}
