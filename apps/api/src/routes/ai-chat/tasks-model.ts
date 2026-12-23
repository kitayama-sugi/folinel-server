import { z } from 'zod';
import { AI_PROMPT_TASKS } from '../ai-prompts';

const task = z.enum(AI_PROMPT_TASKS);
const request = { requestId: z.uuid() };
const text = z.string().max(20000).regex(/\S/u);
const question = z.string().max(4000).regex(/\S/u);
const article = { articleId: z.string().min(1).max(256).regex(/\S/u) };
export const taskBody = z.discriminatedUnion('task', [
  z.strictObject({
    ...request,
    task: task.extract(['translation']),
    text,
    targetLanguage: z
      .string()
      .max(35)
      .regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/),
  }),
  z.strictObject({ ...request, task: task.extract(['summary']), text }),
  z.strictObject({
    ...request,
    task: task.extract(['article_qa']),
    ...article,
    question,
  }),
  z.strictObject({
    ...request,
    task: task.extract(['article_summary']),
    ...article,
  }),
  z.strictObject({ ...request, task: task.extract(['library_qa']), question }),
  z.strictObject({ ...request, task: task.extract(['library_summary']) }),
  z.strictObject({
    ...request,
    task: task.extract(['custom_question']),
    question,
  }),
]);
export type TaskBody = z.infer<typeof taskBody>;

export const taskErrors = {
  AI_NOT_CONFIGURED: [503, '官方 AI 尚未开启或配置不完整。'],
  AI_UNAVAILABLE: [503, 'AI 服务暂时不可用，请稍后重试。'],
  AI_SETTLEMENT_UNCONFIRMED: [503, 'AI 结算结果未确认，请勿重复提交相同编号。'],
  AI_POINTS_INSUFFICIENT: [402, 'AI 点数余额不足。'],
  AI_REQUEST_CONFLICT: [409, '该请求编号已使用，请勿重复提交。'],
  AI_EVIDENCE_NOT_FOUND: [404, '未找到本人已同步的有效文章证据。'],
  PRO_PLUS_REQUIRED: [403, '请开通 Pro+ 会员。'],
  INVALID_REQUEST: [422, '请检查任务内容和长度。'],
  AI_TASK_OUT_OF_SCOPE: [422, '仅支持阅读及有限的语言、写作和概念辅助。'],
} as const;
export class TaskError extends Error {
  constructor(readonly code: keyof typeof taskErrors) {
    super(code);
  }
}
