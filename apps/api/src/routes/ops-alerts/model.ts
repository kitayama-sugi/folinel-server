import { z } from 'zod';

export const alertChannelKinds = [
  'feishu',
  'dingtalk',
  'wecom',
  'telegram',
  'discord',
  'slack',
  'webhook',
  'email',
] as const;

export const alertMinLevels = ['warn', 'crit'] as const;

export const alertFailures = {
  ALERT_CONFIG_CONFLICT: [409, '告警配置已更新，请刷新页面后重试。'],
  ALERT_SECRET_REQUIRED: [
    422,
    '新增渠道或更换敏感地址时，必须填写对应的 Webhook 或密钥。',
  ],
  ALERT_CHANNEL_MISSING: [404, '未找到该告警渠道，请刷新配置。'],
  ALERT_NOT_CONFIGURED: [503, '告警密钥配置不可用，请核对服务端认证密钥。'],
  ALERT_DELIVERY_FAILED: [
    502,
    '测试告警发送失败，请检查渠道地址、密钥或网络。',
  ],
} as const;

export class AlertError extends Error {
  readonly code: keyof typeof alertFailures;
  readonly detail: string | undefined;
  constructor(code: keyof typeof alertFailures, detail?: string) {
    super(detail || alertFailures[code][1]);
    this.code = code;
    this.detail = detail;
  }
}

const httpsUrl = z
  .string()
  .trim()
  .max(1024)
  .refine((value) => {
    if (!/^https:\/\/[^\s]+$/i.test(value) || !URL.canParse(value)) {
      return false;
    }
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      url.hostname.includes('.') &&
      !z.ipv4().safeParse(url.hostname).success &&
      !url.hostname.endsWith('.') &&
      !url.hostname.endsWith('.localhost')
    );
  }, '必须使用有效的公网 HTTPS 地址。');

const secretString = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .meta({ writeOnly: true });

export const alertChannelInput = z
  .strictObject({
    id: z.uuid(),
    name: z.string().trim().min(1).max(80),
    kind: z.enum(alertChannelKinds),
    enabled: z.boolean(),
    minLevel: z.enum(alertMinLevels),
    // 非敏感渠道参数
    chatId: z.string().trim().min(1).max(128).optional(),
    apiBaseUrl: httpsUrl.optional(),
    recipients: z.array(z.email().max(254)).min(1).max(10).optional(),
    // 敏感字段（编辑已有渠道时可省略以保留现有加密值）
    webhookUrl: httpsUrl.meta({ writeOnly: true }).optional(),
    signSecret: secretString.optional(),
    clearSignSecret: z.boolean().optional(),
    botToken: secretString.optional(),
    authHeader: secretString.optional(),
    clearAuthHeader: z.boolean().optional(),
  })
  .superRefine((channel, ctx) => {
    if (channel.kind === 'telegram') {
      if (!channel.chatId) {
        ctx.addIssue({
          code: 'custom',
          path: ['chatId'],
          message: 'Telegram 渠道必须填写 Chat ID。',
        });
      }
    } else if (channel.kind === 'email') {
      if (!channel.recipients || channel.recipients.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['recipients'],
          message: '邮件渠道至少填写一个收件邮箱。',
        });
      }
    }
  });

export const alertConfigInput = z
  .strictObject({
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    cooldownSeconds: z.number().int().min(60).max(86400),
    notifyRecovery: z.boolean(),
    channels: z.array(alertChannelInput).max(12),
  })
  .refine(
    ({ channels }) =>
      new Set(channels.map((c) => c.id.toLowerCase())).size === channels.length,
    '存在重复的渠道 ID。',
  );

export const alertChannelOutput = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(alertChannelKinds),
  enabled: z.boolean(),
  minLevel: z.enum(alertMinLevels),
  chatId: z.string().nullable(),
  apiBaseUrl: z.string().nullable(),
  recipients: z.array(z.string()),
  webhookHint: z.string().nullable(),
  secretConfigured: z.boolean(),
  signSecretConfigured: z.boolean(),
  authHeaderConfigured: z.boolean(),
});

export const monitorStatusOutput = z
  .object({
    time: z.number().int(),
    level: z.enum(['ok', 'warn', 'crit']),
    alerts: z.array(
      z.object({
        level: z.enum(['warn', 'crit']),
        code: z.string(),
        message: z.string(),
      }),
    ),
    notifications: z
      .array(
        z.object({
          channelId: z.string().optional(),
          name: z.string(),
          kind: z.string(),
          sent: z.boolean(),
          reason: z.string().optional(),
          error: z.string().optional(),
        }),
      )
      .optional(),
  })
  .nullable();

export const alertConfigOutput = z.object({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  cooldownSeconds: z.number().int().min(60).max(86400),
  notifyRecovery: z.boolean(),
  smtpConfigured: z.boolean(),
  channels: z.array(alertChannelOutput),
  monitorStatus: monitorStatusOutput,
});

export const alertTestOutput = z.object({
  channelId: z.uuid(),
  kind: z.enum(alertChannelKinds),
  latencyMs: z.number().int().nonnegative(),
  deliveredAt: z.iso.datetime(),
});

export type AlertChannelKind = (typeof alertChannelKinds)[number];
export type AlertMinLevel = (typeof alertMinLevels)[number];
export type AlertConfigDraft = z.infer<typeof alertConfigInput>;
export type AlertConfigView = z.infer<typeof alertConfigOutput>;

export type StoredChannelConfig = {
  chatId?: string;
  apiBaseUrl?: string;
  recipients?: string[];
  webhookHint?: string;
};

export type StoredChannelSecret = {
  webhookUrl?: string;
  signSecret?: string;
  botToken?: string;
  authHeader?: string;
};

export type DecryptedAlertChannel = {
  id: string;
  name: string;
  kind: AlertChannelKind;
  enabled: boolean;
  minLevel: AlertMinLevel;
  config: StoredChannelConfig;
  secret: StoredChannelSecret;
};
