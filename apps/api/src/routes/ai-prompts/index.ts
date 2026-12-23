import { eq } from 'drizzle-orm';
import { Elysia, t } from 'elysia';
import { z } from 'zod';
import {
  AccessRejected,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import {
  aiPromptSettings,
  aiPromptTemplate,
  auditEvent,
} from '../../db/sqlite/schema';
import {
  adminAccess,
  forbiddenModel,
  unauthorizedModel,
} from '../../plugins/admin-access';

export const AI_PROMPT_TASKS = [
  'translation',
  'summary',
  'article_qa',
  'article_summary',
  'library_qa',
  'library_summary',
  'custom_question',
] as const;
const task = z.enum(AI_PROMPT_TASKS);
const template = z.string().min(1).max(20000);
const replacement = z
  .object({
    revision: z.number().int().min(0).max(2147483646),
    templates: z
      .array(z.object({ task, template }).strict())
      .length(AI_PROMPT_TASKS.length),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.templates.map((item) => item.task)).size !==
      AI_PROMPT_TASKS.length
    ) {
      context.addIssue({ code: 'custom', message: '任务必须各出现一次。' });
    }
  });
const output = z.object({
  data: z.object({
    revision: z.number().int(),
    templates: z.array(z.object({ task, template: template.nullable() })),
  }),
});
const actor = (request: Request, actorUserId: string) => ({
  actorUserId,
  authorization: request.headers.get('authorization') ?? '',
});

async function readPrompts(input: ReturnType<typeof actor>) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, input, { aiPrompt: ['read'] });
    const [settings] = await tx
      .select()
      .from(aiPromptSettings)
      .where(eq(aiPromptSettings.id, 1));
    const rows = await tx.select().from(aiPromptTemplate);
    return {
      revision: settings?.revision ?? 0,
      templates: AI_PROMPT_TASKS.map((name) => ({
        task: name,
        template: rows.find((row) => row.task === name)?.template ?? null,
      })),
    };
  });
}

async function replacePrompts(
  input: ReturnType<typeof actor>,
  value: z.infer<typeof replacement>,
) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, input, { aiPrompt: ['publish'] });
    const [settings] = await tx.select().from(aiPromptSettings);
    const revision = settings?.revision ?? 0;
    if (revision !== value.revision) throw new Error('AI_PROMPT_CONFLICT');
    const nextRevision = revision + 1;
    const now = new Date();
    await tx.delete(aiPromptTemplate);
    await tx.insert(aiPromptTemplate).values(
      value.templates.map(({ task: taskName, template: text }) => ({
        task: taskName,
        template: text,
        revision: nextRevision,
        updatedAt: now,
      })),
    );
    await tx
      .insert(aiPromptSettings)
      .values({ id: 1, revision: nextRevision, updatedAt: now })
      .onConflictDoUpdate({
        target: aiPromptSettings.id,
        set: { revision: nextRevision, updatedAt: now },
      });
    await tx.insert(auditEvent).values({
      actorUserId: input.actorUserId,
      eventType: 'ai_prompt.updated',
      target: `revision:${nextRevision};tasks:${value.templates.length}`,
    });
    return { revision: nextRevision, templates: value.templates };
  });
}

export const aiPromptRoutes = new Elysia({ name: 'ai-prompts' })
  .use(adminAccess)
  .get(
    '/api/v1/admin/ai-prompts',
    {
      response: {
        200: output,
        401: unauthorizedModel,
        403: forbiddenModel,
      },
      detail: {
        operationId: 'getAiPrompts',
        summary: 'GET /api/v1/admin/ai-prompts',
        description:
          '仅超级管理员读取固定 AI 任务模板；稳定任务键为 translation、summary、article_qa、article_summary、library_qa、library_summary、custom_question。未配置模板返回 null。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, adminUser, status }) => {
      try {
        return { data: await readPrompts(actor(request, adminUser.id)) };
      } catch (cause) {
        if (cause instanceof AccessRejected) {
          return cause.status === 'unauthorized'
            ? status(401, {
                error: { code: 'UNAUTHORIZED', message: '请先登录。' },
              })
            : status(403, {
                error: {
                  code: 'FORBIDDEN',
                  message: '当前账号无权访问管理接口。',
                },
              });
        }
        throw cause;
      }
    },
  )
  .put(
    '/api/v1/admin/ai-prompts',
    {
      body: replacement,
      response: {
        200: output,
        400: t.Object({
          error: t.Object({
            code: t.Literal('INVALID_JSON'),
            message: t.String(),
          }),
        }),
        401: unauthorizedModel,
        403: forbiddenModel,
        409: t.Object({
          error: t.Object({
            code: t.Literal('AI_PROMPT_CONFLICT'),
            message: t.String(),
          }),
        }),
        422: t.Object({
          error: t.Object({
            code: t.Literal('INVALID_REQUEST'),
            message: t.String(),
          }),
        }),
      },
      detail: {
        operationId: 'replaceAiPrompts',
        summary: 'PUT /api/v1/admin/ai-prompts',
        description:
          '仅超级管理员整体替换全部七项固定任务模板。revision 必须匹配当前值，成功后递增；审计仅记录新修订号与任务数，不保存模板文本。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, adminUser, body, status }) => {
      try {
        return {
          data: await replacePrompts(actor(request, adminUser.id), body),
        };
      } catch (cause) {
        if (cause instanceof Error && cause.message === 'AI_PROMPT_CONFLICT') {
          return status(409, {
            error: {
              code: 'AI_PROMPT_CONFLICT',
              message: 'AI 任务模板已变更，请重新读取后再发布。',
            },
          });
        }
        if (cause instanceof AccessRejected) {
          return cause.status === 'unauthorized'
            ? status(401, {
                error: { code: 'UNAUTHORIZED', message: '请先登录。' },
              })
            : status(403, {
                error: {
                  code: 'FORBIDDEN',
                  message: '当前账号无权访问管理接口。',
                },
              });
        }
        throw cause;
      }
    },
  );
