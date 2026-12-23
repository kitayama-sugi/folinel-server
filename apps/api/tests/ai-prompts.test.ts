import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as schema from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { AI_PROMPT_TASKS } from '../src/routes/ai-prompts';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const path = '/api/v1/admin/ai-prompts';
const special = '秘 密模板 do-not-log';
const makeDraft = (revision = 0) => ({
  revision,
  templates: AI_PROMPT_TASKS.map((task) => ({
    task,
    template: `${special}-${task}`,
  })),
});
const call = (method = 'GET', body?: unknown, who = 'root') =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        authorization: `Bearer ${who}-test`,
        'content-type': 'application/json',
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    }),
  );
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ai-prompts-'));
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['manager', 'admin'],
      ['member', 'user'],
    ] as const) {
      await tx.insert(schema.user).values({
        id,
        name: id,
        role,
        emailVerified: true,
        email: `${id}@example.test`,
      });
      await tx.insert(schema.session).values({
        id,
        userId: id,
        token: `${id}-test`,
        expiresAt: new Date(Date.now() + 60000),
      });
    }
  });
  app = createApp(undefined, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

it('仅超管可读取和整体替换，模板审计不含模板文本', async () => {
  expect((await call()).status).toBe(200);
  for (const [who, status] of [
    ['unknown', 401],
    ['manager', 403],
    ['member', 403],
  ] as const) {
    expect((await call('GET', undefined, who)).status).toBe(status);
    expect((await call('PUT', makeDraft(), who)).status).toBe(status);
  }
  const saved = await call('PUT', makeDraft());
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ data: { ...makeDraft(), revision: 1 } });
  expect(await (await call()).json()).toMatchObject({
    data: {
      revision: 1,
      templates: expect.arrayContaining([
        { task: 'custom_question', template: `${special}-custom_question` },
      ]),
    },
  });
  const audits = await store.transaction((tx) =>
    tx.select().from(schema.auditEvent),
  );
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({
    eventType: 'ai_prompt.updated',
    target: 'revision:1;tasks:7',
  });
  expect(JSON.stringify(audits)).not.toContain(special);
});

it('严格校验完整固定任务集合，拒绝未知／重复任务和额外字段', async () => {
  const draft = makeDraft();
  for (const invalid of [
    { ...draft, extra: true },
    { ...draft, templates: draft.templates.slice(1) },
    {
      ...draft,
      templates: [
        ...draft.templates.slice(1),
        { task: 'summary', template: 'dup' },
      ],
    },
    {
      ...draft,
      templates: [
        ...draft.templates.slice(1),
        { task: 'freeform', template: 'x' },
      ],
    },
    {
      ...draft,
      templates: draft.templates.map((item, index) =>
        index ? item : { ...item, template: '' },
      ),
    },
  ])
    expect((await call('PUT', invalid)).status).toBe(422);
  expect(
    await store.transaction((tx) => tx.select().from(schema.auditEvent)),
  ).toEqual([]);
});

it('旧修订冲突且不改写保存内容或审计', async () => {
  expect((await call('PUT', makeDraft())).status).toBe(200);
  expect(
    (
      await call('PUT', {
        ...makeDraft(),
        templates: makeDraft().templates.map((item) => ({
          ...item,
          template: 'replacement',
        })),
      })
    ).status,
  ).toBe(409);
  const rows = await store.transaction((tx) =>
    tx.select().from(schema.aiPromptTemplate),
  );
  expect(rows[0]?.template).toBe(`${special}-translation`);
  expect(
    await store.transaction((tx) => tx.select().from(schema.auditEvent)),
  ).toHaveLength(1);
});
