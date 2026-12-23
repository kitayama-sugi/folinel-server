import { z } from 'zod';

export const failures = {
  AI_CONFIG_CONFLICT: [409, '配置已更改，请重新加载。'],
  AI_KEY_REQUIRED: [422, '新增站点或修改地址时请重新填写密钥。'],
  AI_PROVIDER_MISSING: [404, '未找到该 AI 站点。'],
  AI_NOT_CONFIGURED: [503, 'AI 站点密钥配置不可用。'],
  AI_PROVIDER_UNAVAILABLE: [503, 'AI 站点未在时限内返回有效的流式回答。'],
} as const;
export class ProviderError extends Error {
  readonly code: keyof typeof failures;
  constructor(code: keyof typeof failures) {
    super(code);
    this.code = code;
  }
}

const revision = z.number().int().nonnegative();
const model = z
  .string()
  .max(128)
  .regex(/^[\w][\w.:-]*$/);
const baseUrl = z
  .string()
  .max(512)
  .refine((value) => {
    if (
      !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./~-]*)?$/i.test(value) ||
      !URL.canParse(value)
    )
      return false;
    const url = new URL(value);
    return (
      url.hostname.includes('.') &&
      !z.ipv4().safeParse(url.hostname).success &&
      !url.hostname.endsWith('.') &&
      !url.hostname.endsWith('.localhost') &&
      !/\/(?:chat\/completions|responses|embeddings)\/*$/i.test(url.pathname)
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
    .max(192)
    .regex(/^(?:[\w.-]+\/)*[\w][\w.:-]*$/),
  priority: z.number().int().min(1).max(1000),
  timeoutMs: z.number().int().min(1000).max(30000),
  enabled: z.boolean(),
});
const rate = z.number().int().min(1).max(1000000).nullable();
const limits = {
  inputRate: rate,
  outputRate: rate,
  maxInput: z.number().int().min(1).max(200000),
  maxOutput: z.number().int().min(1).max(32000),
  concurrency: z.number().int().min(1).max(8),
};
export const configInput = z
  .strictObject({
    ...z.object(limits).partial().shape,
    revision,
    model,
    enabled: z.boolean(),
    providers: z
      .array(
        provider.extend({
          apiKey: z
            .string()
            .max(4096)
            .regex(/^[!-~]+$/)
            .optional()
            .meta({ writeOnly: true }),
        }),
      )
      .max(10),
  })
  .refine(
    ({ model, providers, enabled }) =>
      (!enabled || providers.some((p) => p.enabled)) &&
      providers.every(
        (p) => p.model.split('/').at(-1)?.toLowerCase() === model.toLowerCase(),
      ) &&
      new Set(providers.map((p) => p.id.toLowerCase())).size ===
        providers.length &&
      new Set(providers.map((p) => p.priority)).size === providers.length &&
      new Set(providers.map((p) => canonicalUrl(p.baseUrl))).size ===
        providers.length,
    { when: (payload) => payload.issues.length === 0 },
  );
export const configOutput = z.object({
  ...limits,
  revision,
  model: model.nullable(),
  enabled: z.boolean(),
  providers: z.array(
    provider.extend({
      apiKeyConfigured: z.literal(true),
      cooldownUntil: z.iso.datetime().nullable(),
      paused: z.boolean(),
    }),
  ),
});
export type ProviderDraft = z.infer<typeof configInput>;
export type ProviderConfig = z.infer<typeof configOutput>;

const month = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/);
const n = z.number().int().nonnegative();
export const usageQuery = z.strictObject({ month });
export const costInput = z.strictObject({
  month,
  providerId: z.uuid(),
  revision,
  costFen: n.max(99999999999).nullable(),
});
export const report = z.object({
  month,
  users: n,
  daily: z.array(
    z.object({
      day: z.iso.date(),
      requests: n,
      completed: n,
      failed: n,
      cancelled: n,
      pending: n,
      inputCharacters: n,
      outputCharacters: n,
      chargedUnits: n,
    }),
  ),
  providers: z.array(
    costInput.extend({
      name: z.string(),
      calls: n,
      tests: n,
      failed: n,
      cancelled: n,
      inputCharacters: n,
      outputCharacters: n,
      firstTextCount: n,
      firstTextMs: n,
      latencyMs: n,
    }),
  ),
});
export type UsageReport = z.infer<typeof report>;
