import { z } from 'zod';

export const modelName = 'Qwen3-Embedding-8B';
export const dimensions = 1024;
export const maxEvidenceItems = 8;
export const failures = {
  VECTOR_NOT_CONFIGURED: [503, '向量服务尚未配置。'],
  VECTOR_UNAVAILABLE: [503, '向量站点暂时不可用，请稍后重试。'],
  VECTOR_CONFIG_CONFLICT: [409, '配置已更改，请重新加载。'],
  VECTOR_KEY_REQUIRED: [422, '新增站点或修改地址时请重新填写密钥。'],
  VECTOR_PROVIDER_MISSING: [404, '未找到该向量站点。'],
  VECTOR_REQUEST_CONFLICT: [409, '该请求编号已使用，请勿重复提交。'],
  VECTOR_DOCUMENT_BUSY: [409, '文档正在更新，请稍后重试。'],
  VECTOR_SOURCE_CHANGED: [409, '服务端文章已变更，请重试。'],
  VECTOR_ARTICLE_NOT_FOUND: [404, '服务端未找到该文章。'],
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
export function canonicalUrl(value: string) {
  return new URL(value).href.replace(/\/+$/, '');
}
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
const revision = z.number().int().nonnegative();
export const configInput = z
  .strictObject({
    revision,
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
  .refine(
    ({ providers }) =>
      new Set(providers.map((p) => p.id.toLowerCase())).size ===
        providers.length &&
      new Set(providers.map((p) => p.priority)).size === providers.length &&
      new Set(providers.map((p) => canonicalUrl(p.baseUrl))).size ===
        providers.length,
    { when: (payload) => payload.issues.length === 0 },
  );
export const configOutput = z.object({
  revision,
  providers: z.array(
    provider.extend({
      apiKeyConfigured: z.boolean(),
      paused: z.boolean(),
      cooldownUntil: z.iso.datetime().nullable(),
    }),
  ),
});
export type VectorConfig = z.infer<typeof configOutput>;
export type VectorDraft = z.infer<typeof configInput>;

const month = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/);
const countValue = z.number().int().nonnegative();
export const vectorUsageQuery = z.strictObject({ month });
export const vectorCostInput = z.strictObject({
  month,
  providerId: z.uuid(),
  revision,
  costFen: countValue.max(99999999999).nullable(),
});
export const vectorUsageReport = z.object({
  month,
  providers: z.array(
    vectorCostInput.extend({
      name: z.string(),
      calls: countValue,
      tests: countValue,
      failed: countValue,
      cancelled: countValue,
      inputCharacters: countValue,
      latencyMs: countValue,
    }),
  ),
});
export type VectorUsageReport = z.infer<typeof vectorUsageReport>;
export const queryText = z.string().max(8192).regex(/\S/u);
const identifier = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/);
export const docParams = z.strictObject({ documentId: identifier });
export const searchBody = z.strictObject({
  requestId: z.uuid().toLowerCase(),
  query: queryText,
  articleId: identifier.optional(),
  limit: z.number().int().min(1).max(maxEvidenceItems).optional(),
});
export const resultFields = {
  model: z.literal(modelName),
  dimensions: z.literal(dimensions),
  chargedUnits: z.number().int(),
};
export const evidenceModel = z
  .array(
    z.object({
      articleId: identifier,
      chunkId: z.string(),
      title: z.string(),
      text: z.string(),
      score: z.number(),
    }),
  )
  .max(maxEvidenceItems);
