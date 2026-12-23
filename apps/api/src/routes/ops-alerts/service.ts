import { asc, eq } from 'drizzle-orm';
import {
  AccessRejected,
  type ManagementInput,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import {
  alertChannel,
  alertSettings,
  auditEvent,
} from '../../db/sqlite/schema';
import { isSmtpConfigured } from '../../email/smtp';
import {
  maskWebhookUrl,
  RUNTIME_ALERT_CONFIG_FILE,
  RUNTIME_MONITOR_STATUS_FILE,
  readRuntimeJson,
  writeRuntimeJson,
} from '../../libs/ops-runtime';
import { providerKeys } from '../../libs/provider-keys';
import { requireAlertAdmin } from './access';
import {
  type AlertPayloadEvent,
  type AlertTransport,
  dispatchAlertChannel,
} from './dispatch';
import {
  type AlertChannelKind,
  type AlertConfigDraft,
  type AlertConfigView,
  AlertError,
  type DecryptedAlertChannel,
  monitorStatusOutput,
  type StoredChannelConfig,
  type StoredChannelSecret,
} from './model';

const { seal, open } = providerKeys(
  'ops-alert-v1',
  () => new AlertError('ALERT_NOT_CONFIGURED'),
);

const WEBHOOK_KINDS = new Set<AlertChannelKind>([
  'feishu',
  'dingtalk',
  'wecom',
  'discord',
  'slack',
  'webhook',
]);

function sealSecret(
  id: string,
  kind: AlertChannelKind,
  secret: StoredChannelSecret,
): string {
  return seal({ id, baseUrl: kind }, JSON.stringify(secret));
}

function openSecret(
  id: string,
  kind: AlertChannelKind,
  ciphertext: string,
): StoredChannelSecret {
  try {
    const parsed = JSON.parse(
      open({ id, baseUrl: kind, encryptedApiKey: ciphertext }),
    );
    return parsed && typeof parsed === 'object'
      ? (parsed as StoredChannelSecret)
      : {};
  } catch (error) {
    if (error instanceof AlertError) throw error;
    throw new AlertError('ALERT_NOT_CONFIGURED');
  }
}

function parseConfig(raw: string): StoredChannelConfig {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as StoredChannelConfig)
      : {};
  } catch {
    return {};
  }
}

function readMonitorStatus(): AlertConfigView['monitorStatus'] {
  const raw = readRuntimeJson<unknown>(RUNTIME_MONITOR_STATUS_FILE);
  if (!raw) return null;
  const parsed = monitorStatusOutput.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function readAlertRows(tx: SqliteTransaction) {
  const [settings] = await tx.select().from(alertSettings).limit(1);
  const channels = await tx
    .select()
    .from(alertChannel)
    .orderBy(asc(alertChannel.createdAt), asc(alertChannel.id));
  return {
    revision: settings?.revision ?? 0,
    enabled: settings?.enabled ?? false,
    cooldownSeconds: settings?.cooldownSeconds ?? 900,
    notifyRecovery: settings?.notifyRecovery ?? true,
    channels,
  };
}

function toChannelView(
  row: typeof alertChannel.$inferSelect,
): AlertConfigView['channels'][number] {
  const config = parseConfig(row.configJson);
  let secret: StoredChannelSecret = {};
  try {
    secret = openSecret(row.id, row.kind, row.encryptedSecret);
  } catch {
    secret = {};
  }
  const secretConfigured =
    row.kind === 'email'
      ? true
      : row.kind === 'telegram'
        ? Boolean(secret.botToken)
        : Boolean(secret.webhookUrl);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    minLevel: row.minLevel,
    chatId: config.chatId ?? null,
    apiBaseUrl: config.apiBaseUrl ?? null,
    recipients: config.recipients ?? [],
    webhookHint: config.webhookHint ?? null,
    secretConfigured,
    signSecretConfigured: Boolean(secret.signSecret),
    authHeaderConfigured: Boolean(secret.authHeader),
  };
}

function syncRuntimeAlertFile(state: {
  revision: number;
  enabled: boolean;
  cooldownSeconds: number;
  notifyRecovery: boolean;
  decryptedChannels: DecryptedAlertChannel[];
}): void {
  const activeChannels = state.enabled
    ? state.decryptedChannels.filter((c) => c.enabled)
    : [];
  writeRuntimeJson(RUNTIME_ALERT_CONFIG_FILE, {
    version: 1,
    revision: state.revision,
    enabled: state.enabled,
    cooldownSeconds: state.cooldownSeconds,
    notifyRecovery: state.notifyRecovery,
    channels: activeChannels.map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      enabled: c.enabled,
      minLevel: c.minLevel,
      config: c.config,
      secret: c.secret,
    })),
  });
}

export async function readAlertConfig(
  actor: ManagementInput,
): Promise<AlertConfigView | 'unauthorized' | 'forbidden'> {
  try {
    return await db.transaction(async (tx) => {
      await requireAlertAdmin(tx, actor, 'read');
      const stored = await readAlertRows(tx);
      return {
        revision: stored.revision,
        enabled: stored.enabled,
        cooldownSeconds: stored.cooldownSeconds,
        notifyRecovery: stored.notifyRecovery,
        smtpConfigured: isSmtpConfigured(),
        channels: stored.channels.map(toChannelView),
        monitorStatus: readMonitorStatus(),
      };
    });
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}

export async function saveAlertConfig(
  actor: ManagementInput,
  draft: AlertConfigDraft,
): Promise<AlertConfigView | 'unauthorized' | 'forbidden'> {
  try {
    const result = await db.transaction(async (tx) => {
      const admin = await requireAlertAdmin(tx, actor, 'publish');
      const stored = await readAlertRows(tx);
      if (draft.revision !== stored.revision) {
        throw new AlertError('ALERT_CONFIG_CONFLICT');
      }

      const existingMap = new Map(
        stored.channels.map((row) => [row.id.toLowerCase(), row]),
      );
      const now = new Date();
      const decryptedChannels: DecryptedAlertChannel[] = [];
      const rowsToInsert: Array<typeof alertChannel.$inferInsert> = [];

      for (const item of draft.channels) {
        const previous = existingMap.get(item.id.toLowerCase());
        const sameKind = previous && previous.kind === item.kind;
        const prevConfig = sameKind ? parseConfig(previous.configJson) : {};
        const prevSecret = sameKind
          ? openSecret(previous.id, previous.kind, previous.encryptedSecret)
          : {};

        const nextConfig: StoredChannelConfig = {};
        const nextSecret: StoredChannelSecret = {};

        if (WEBHOOK_KINDS.has(item.kind)) {
          const webhookUrl = item.webhookUrl ?? prevSecret.webhookUrl;
          if (!webhookUrl) {
            throw new AlertError('ALERT_SECRET_REQUIRED');
          }
          nextSecret.webhookUrl = webhookUrl;
          nextConfig.webhookHint = maskWebhookUrl(webhookUrl);

          if (item.kind === 'feishu' || item.kind === 'dingtalk') {
            if (item.clearSignSecret) {
              // 显式清空签名密钥
            } else if (item.signSecret) {
              nextSecret.signSecret = item.signSecret;
            } else if (prevSecret.signSecret) {
              nextSecret.signSecret = prevSecret.signSecret;
            }
          }
          if (item.kind === 'webhook') {
            if (item.clearAuthHeader) {
              // 显式清空 Authorization 头
            } else if (item.authHeader) {
              nextSecret.authHeader = item.authHeader;
            } else if (prevSecret.authHeader) {
              nextSecret.authHeader = prevSecret.authHeader;
            }
          }
        } else if (item.kind === 'telegram') {
          const nextApiBase = (
            item.apiBaseUrl || 'https://api.telegram.org'
          ).replace(/\/+$/, '');
          const prevApiBase = (
            prevConfig.apiBaseUrl || 'https://api.telegram.org'
          ).replace(/\/+$/, '');
          const apiBaseChanged = sameKind && nextApiBase !== prevApiBase;
          if (apiBaseChanged && !item.botToken) {
            throw new AlertError('ALERT_SECRET_REQUIRED');
          }
          const botToken = item.botToken ?? prevSecret.botToken;
          if (!botToken) {
            throw new AlertError('ALERT_SECRET_REQUIRED');
          }
          if (item.chatId !== undefined) {
            nextConfig.chatId = item.chatId;
          }
          if (item.apiBaseUrl) {
            nextConfig.apiBaseUrl = nextApiBase;
          }
          nextSecret.botToken = botToken;
        } else if (item.kind === 'email') {
          nextConfig.recipients = Array.from(
            new Set((item.recipients ?? []).map((e) => e.trim().toLowerCase())),
          );
        }

        const encryptedSecret = sealSecret(
          item.id.toLowerCase(),
          item.kind,
          nextSecret,
        );
        const createdAt = previous?.createdAt ?? now;
        rowsToInsert.push({
          id: item.id.toLowerCase(),
          name: item.name,
          kind: item.kind,
          enabled: item.enabled,
          minLevel: item.minLevel,
          configJson: JSON.stringify(nextConfig),
          encryptedSecret,
          createdAt,
          updatedAt: now,
        });
        decryptedChannels.push({
          id: item.id.toLowerCase(),
          name: item.name,
          kind: item.kind,
          enabled: item.enabled,
          minLevel: item.minLevel,
          config: nextConfig,
          secret: nextSecret,
        });
      }

      const nextRevision = stored.revision + 1;
      await tx
        .insert(alertSettings)
        .values({
          id: 1,
          revision: nextRevision,
          enabled: draft.enabled,
          cooldownSeconds: draft.cooldownSeconds,
          notifyRecovery: draft.notifyRecovery,
        })
        .onConflictDoUpdate({
          target: alertSettings.id,
          set: {
            revision: nextRevision,
            enabled: draft.enabled,
            cooldownSeconds: draft.cooldownSeconds,
            notifyRecovery: draft.notifyRecovery,
          },
        });

      await tx.delete(alertChannel);
      if (rowsToInsert.length > 0) {
        await tx.insert(alertChannel).values(rowsToInsert);
      }

      await tx.insert(auditEvent).values({
        actorUserId: admin.id,
        eventType: 'alert_settings.updated',
        target: `revision:${nextRevision}:channels:${rowsToInsert.length}`,
      });

      const updated = await readAlertRows(tx);
      return {
        view: {
          revision: updated.revision,
          enabled: updated.enabled,
          cooldownSeconds: updated.cooldownSeconds,
          notifyRecovery: updated.notifyRecovery,
          smtpConfigured: isSmtpConfigured(),
          channels: updated.channels.map(toChannelView),
          monitorStatus: readMonitorStatus(),
        },
        runtime: {
          revision: updated.revision,
          enabled: updated.enabled,
          cooldownSeconds: updated.cooldownSeconds,
          notifyRecovery: updated.notifyRecovery,
          decryptedChannels,
        },
      };
    });

    // 事务提交后同步运行时配置，供独立 root 监控脚本消费
    syncRuntimeAlertFile(result.runtime);
    return result.view;
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}

export async function testAlertChannel(
  actor: ManagementInput,
  channelId: string,
  options?: {
    transport?: AlertTransport;
    emailSender?: Parameters<typeof dispatchAlertChannel>[2] extends
      | { emailSender?: infer S }
      | undefined
      ? S
      : never;
    signal?: AbortSignal;
  },
): Promise<
  | {
      channelId: string;
      kind: AlertChannelKind;
      latencyMs: number;
      deliveredAt: string;
    }
  | 'unauthorized'
  | 'forbidden'
> {
  try {
    const loaded = await db.transaction(async (tx) => {
      const admin = await requireAlertAdmin(tx, actor, 'test');
      const [row] = await tx
        .select()
        .from(alertChannel)
        .where(eq(alertChannel.id, channelId.toLowerCase()))
        .limit(1);
      if (!row) {
        throw new AlertError('ALERT_CHANNEL_MISSING');
      }
      const decrypted: DecryptedAlertChannel = {
        id: row.id,
        name: row.name,
        kind: row.kind,
        enabled: row.enabled,
        minLevel: row.minLevel,
        config: parseConfig(row.configJson),
        secret: openSecret(row.id, row.kind, row.encryptedSecret),
      };
      return { adminId: admin.id, channel: decrypted };
    });

    const deliveredAt = new Date().toISOString();
    const testEvent: AlertPayloadEvent = {
      kind: 'test',
      level: 'ok',
      title: 'Folinel 运维告警测试通知',
      summary: `渠道「${loaded.channel.name}」连通性测试成功，说明服务器监控与备份告警可正常送达。`,
      timestampIso: deliveredAt,
      alerts: [
        {
          level: 'ok',
          code: 'alert_channel_test',
          message: `测试渠道类型：${loaded.channel.kind}`,
        },
      ],
    };

    const { latencyMs } = await dispatchAlertChannel(
      loaded.channel,
      testEvent,
      options,
    );

    await db.transaction(async (tx) => {
      await tx.insert(auditEvent).values({
        actorUserId: loaded.adminId,
        eventType: 'alert_channel.tested',
        target: `${loaded.channel.kind}:${loaded.channel.id}`,
      });
    });

    return {
      channelId: loaded.channel.id,
      kind: loaded.channel.kind,
      latencyMs,
      deliveredAt,
    };
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}
