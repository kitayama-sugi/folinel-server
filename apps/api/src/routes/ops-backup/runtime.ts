import type { backupSettings } from '../../db/sqlite/schema';
import {
  RUNTIME_BACKUP_CONFIG_FILE,
  RUNTIME_BACKUP_RUNS_FILE,
  RUNTIME_BACKUP_TRIGGER_FILE,
  readRuntimeJson,
  writeRuntimeJson,
} from '../../libs/ops-runtime';
import { providerKeys } from '../../libs/provider-keys';
import {
  type BackupConfigView,
  BackupError,
  type BackupProvider,
  type BackupRunView,
  backupPendingTriggerOutput,
  backupRunOutput,
} from './model';

const { seal, open } = providerKeys(
  'ops-backup-v1',
  () => new BackupError('BACKUP_KEY_UNAVAILABLE'),
);

export const PENDING_TRIGGER_STALE_MS = 10 * 60 * 1000;
export const RUNNING_JOB_STALE_MS = 30 * 60 * 1000;

export function sealBackupValue(
  field: string,
  endpoint: string,
  plaintext: string,
): string {
  return seal({ id: field, baseUrl: endpoint }, plaintext);
}

export function openBackupValue(
  field: string,
  endpoint: string,
  ciphertext: string,
): string {
  try {
    return open({ id: field, baseUrl: endpoint, encryptedApiKey: ciphertext });
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('BACKUP_KEY_UNAVAILABLE');
  }
}

export function readBackupRuns(): BackupRunView[] {
  const raw = readRuntimeJson<{ runs?: unknown[] }>(RUNTIME_BACKUP_RUNS_FILE);
  if (!raw || !Array.isArray(raw.runs)) return [];
  const parsed: BackupRunView[] = [];
  for (const item of raw.runs) {
    const checked = backupRunOutput.safeParse(item);
    if (checked.success) parsed.push(checked.data);
  }
  return parsed;
}

export function readPendingBackupTrigger(): {
  runId: string;
  requestedAt: string;
} | null {
  const raw = readRuntimeJson<unknown>(RUNTIME_BACKUP_TRIGGER_FILE);
  if (!raw) return null;
  const checked = backupPendingTriggerOutput.safeParse(raw);
  if (!checked.success || !checked.data) return null;
  return checked.data;
}

export function isFreshTimestamp(iso: string, windowMs: number): boolean {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts < windowMs;
}

export function hasActiveBackupRun(
  runs: BackupRunView[],
  pendingTrigger: { runId: string; requestedAt: string } | null,
): boolean {
  return (
    runs.some(
      (item) =>
        item.status === 'running' &&
        isFreshTimestamp(item.startedAt, RUNNING_JOB_STALE_MS),
    ) ||
    Boolean(
      pendingTrigger &&
        isFreshTimestamp(pendingTrigger.requestedAt, PENDING_TRIGGER_STALE_MS),
    )
  );
}

export function buildBackupConfigView(
  row: typeof backupSettings.$inferSelect | undefined,
): BackupConfigView {
  const runs = readBackupRuns();
  const pendingTrigger = readPendingBackupTrigger();
  const running = hasActiveBackupRun(runs, pendingTrigger);

  if (!row) {
    return {
      configured: false,
      revision: 0,
      enabled: false,
      provider: 'r2',
      endpoint: '',
      region: 'auto',
      bucket: '',
      prefix: 'folinel/',
      forcePathStyle: true,
      accessKeyHint: '',
      secretConfigured: false,
      encryptionEnabled: false,
      passphraseConfigured: false,
      intervalHours: 24,
      retentionDays: 14,
      retentionMaxCount: 30,
      running,
      pendingTrigger,
      runs,
    };
  }

  return {
    configured: true,
    revision: row.revision,
    enabled: row.enabled,
    provider: row.provider,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    prefix: row.prefix,
    forcePathStyle: row.forcePathStyle,
    accessKeyHint: row.accessKeyHint,
    secretConfigured: Boolean(row.encryptedSecretAccessKey),
    encryptionEnabled: row.encryptionEnabled,
    passphraseConfigured: Boolean(row.encryptedPassphrase),
    intervalHours: row.intervalHours,
    retentionDays: row.retentionDays,
    retentionMaxCount: row.retentionMaxCount,
    running,
    pendingTrigger,
    runs,
  };
}

export function syncRuntimeBackupFile(payload: {
  revision: number;
  enabled: boolean;
  provider: BackupProvider;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  encryptionEnabled: boolean;
  passphrase: string | null;
  intervalHours: number;
  retentionDays: number;
  retentionMaxCount: number;
}): void {
  writeRuntimeJson(RUNTIME_BACKUP_CONFIG_FILE, {
    version: 1,
    configured: true,
    ...payload,
  });
}

export function writeBackupTriggerFile(payload: {
  runId: string;
  requestedAt: string;
  requestedBy: string;
}): void {
  writeRuntimeJson(RUNTIME_BACKUP_TRIGGER_FILE, payload);
}
