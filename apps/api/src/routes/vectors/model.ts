import { z } from 'zod';

export const modelName = 'Qwen3-Embedding-8B';
export const dimensions = 1024;
export const failures = {
  VECTOR_NOT_CONFIGURED: [503, '向量服务尚未配置。'],
  VECTOR_UNAVAILABLE: [503, '向量站点暂时不可用，请稍后重试。'],
  VECTOR_CONFIG_CONFLICT: [409, '配置已更改，请重新加载。'],
  VECTOR_KEY_REQUIRED: [422, '新增站点或修改地址时请重新填写密钥。'],
  VECTOR_REQUEST_CONFLICT: [409, '该请求编号已使用，请勿重复提交。'],
  VECTOR_DOCUMENT_BUSY: [409, '文档正在更新，请稍后重试。'],
  INVALID_REQUEST: [422, '请求参数无效。'],
  PRO_PLUS_REQUIRED: [403, '请开通 Pro+ 会员。'],
  AI_POINTS_INSUFFICIENT: [402, '本期 AI 点数不足。'],
} as const;
export class VectorError extends Error {
  readonly code: keyof typeof failures;
  constructor(code: keyof typeof failures) {
    super(code);
    this.code = code;
  }
}
const baseUrl = z
  .string()
  .max(512)
  .refine((value) => {
    if (
      !URL.canParse(value) ||
      !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./~-]*)?$/i.test(value)
    )
      return false;
    const url = new URL(value);
    return (
      !z.ipv4().safeParse(url.hostname).success &&
      url.hostname.includes('.') &&
      !url.hostname.endsWith('.') &&
      !url.hostname.endsWith('.localhost') &&
      !/\/embeddings\/*$/i.test(url.pathname)
    );
  });
const provider = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(80),
  baseUrl,
  model: z
    .string()
    .max(128)
    .regex(/^(?:[\w.-]+\/)*Qwen3-Embedding-8B(?::[\w.-]+)?$/i),
  priority: z.number().int().min(1).max(1000),
  enabled: z.boolean(),
  timeoutMs: z.number().int().min(1000).max(30000),
});
const rate = z.number().int().min(1).max(1000000);
const revision = z.number().int().nonnegative();
export const configInput = z
  .strictObject({
    revision,
    inputRate: rate,
    providers: z
      .array(
        provider.extend({
          apiKey: z
            .string()
            .max(4096)
            .regex(/^[!-~]+$/)
            .optional(),
        }),
      )
      .max(10),
  })
  .refine(({ providers }) =>
    (['id', 'priority', 'baseUrl'] as const).every(
      (k) => new Set(providers.map((p) => p[k])).size === providers.length,
    ),
  );
export const configOutput = z.object({
  revision,
  inputRate: rate.nullable(),
  providers: z.array(
    provider.extend({
      apiKeyConfigured: z.boolean(),
      cooldownUntil: z.iso.datetime().nullable(),
    }),
  ),
});
export type VectorConfig = z.infer<typeof configOutput>;
export type VectorDraft = z.infer<typeof configInput>;

const text = z.string().max(8192).regex(/\S/u);
const requestId = z.uuid().toLowerCase();
const identifier = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/);
export const docParams = z.strictObject({ documentId: identifier });
export const generateBody = z.strictObject({
  requestId,
  purpose: z.enum(['document', 'query']),
  input: z.union([text, z.array(text).min(1).max(32)]),
});
export const indexBody = z
  .strictObject({
    requestId,
    chunks: z
      .array(z.strictObject({ chunkId: identifier, text }))
      .min(1)
      .max(32),
  })
  .refine(
    ({ chunks }) =>
      new Set(chunks.map((c) => c.chunkId)).size === chunks.length,
  );
export const searchBody = z.strictObject({
  requestId,
  query: text,
  limit: z.number().int().min(1).max(50).optional(),
});
export const resultFields = {
  model: z.literal(modelName),
  dimensions: z.literal(dimensions),
  chargedUnits: z.number().int(),
};
export const matches = z.array(
  z.object({ documentId: identifier, chunkId: identifier, score: z.number() }),
);
