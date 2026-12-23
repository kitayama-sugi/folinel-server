import type { alertChannel } from '../../db/sqlite/schema';
import {
  RUNTIME_ALERT_CONFIG_FILE,
  RUNTIME_MONITOR_STATUS_FILE,
  readRuntimeJson,
  writeRuntimeJson,
} from '../../libs/ops-runtime';
import { providerKeys } from '../../libs/provider-keys';
import {
  type AlertChannelKind,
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

export function sealAlertSecret(
  id: string,
  kind: AlertChannelKind,
  secret: StoredChannelSecret,
): string {
  return seal({ id, baseUrl: kind }, JSON.stringify(secret));
}

export function openAlertSecret(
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

export function parseAlertChannelConfig(raw: string): StoredChannelConfig {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as StoredChannelConfig)
      : {};
  } catch {
    return {};
  }
}

export function readMonitorStatus(): AlertConfigView['monitorStatus'] {
  const raw = readRuntimeJson<unknown>(RUNTIME_MONITOR_STATUS_FILE);
  if (!raw) return null;
  const parsed = monitorStatusOutput.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function toAlertChannelView(
  row: typeof alertChannel.$inferSelect,
): AlertConfigView['channels'][number] {
  const config = parseAlertChannelConfig(row.configJson);
  let secret: StoredChannelSecret = {};
  try {
    secret = openAlertSecret(row.id, row.kind, row.encryptedSecret);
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

export function syncRuntimeAlertFile(state: {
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
