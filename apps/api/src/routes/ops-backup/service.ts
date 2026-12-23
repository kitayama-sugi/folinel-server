import { randomUUID } from 'node:crypto';
import {
  AccessRejected,
  type ManagementInput,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import { auditEvent, backupSettings } from '../../db/sqlite/schema';
import {
  maskSecretHint,
  RUNTIME_BACKUP_CONFIG_FILE,
  RUNTIME_BACKUP_RUNS_FILE,
  RUNTIME_BACKUP_TRIGGER_FILE,
  readRuntimeJson,
  writeRuntimeJson,
} from '../../libs/ops-runtime';
import { providerKeys } from '../../libs/provider-keys';
import { requireBackupAdmin } from './access';
import {
  type BackupConfigDraft,
  type BackupConfigView,
  BackupError,
  type BackupProvider,
  type BackupRunView,
  backupPendingTriggerOutput,
  backupRunOutput,
} from './model';
import { type S3Transport, testS3StorageConnection } from './s3';

const { seal, open } = providerKeys(
  'ops-backup-v1',
  () => new BackupError('BACKUP_KEY_UNAVAILABLE'),
);

const PENDING_TRIGGER_STALE_MS = 10 * 60 * 1000;
const RUNNING_JOB_STALE_MS = 30 * 60 * 1000;

function sealValue(field: string, endpoint: string, plaintext: string): string {
  return seal({ id: field, baseUrl: endpoint }, plaintext);
}

function openValue(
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

function readBackupRuns(): BackupRunView[] {
  const raw = readRuntimeJson<{ runs?: unknown[] }>(RUNTIME_BACKUP_RUNS_FILE);
  if (!raw || !Array.isArray(raw.runs)) return [];
  const parsed: BackupRunView[] = [];
  for (const item of raw.runs) {
    const checked = backupRunOutput.safeParse(item);
    if (checked.success) parsed.push(checked.data);
  }
  return parsed;
}

function readPendingTrigger(): { runId: string; requestedAt: string } | null {
  const raw = readRuntimeJson<unknown>(RUNTIME_BACKUP_TRIGGER_FILE);
  if (!raw) return null;
  const checked = backupPendingTriggerOutput.safeParse(raw);
  if (!checked.success || !checked.data) return null;
  return checked.data;
}

function isFreshTimestamp(iso: string, windowMs: number): boolean {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts < windowMs;
}

function buildView(
  row: typeof backupSettings.$inferSelect | undefined,
): BackupConfigView {
  const runs = readBackupRuns();
  const pendingTrigger = readPendingTrigger();
  const running =
    runs.some(
      (item) =>
        item.status === 'running' &&
        isFreshTimestamp(item.startedAt, RUNNING_JOB_STALE_MS),
    ) ||
    Boolean(
      pendingTrigger &&
        isFreshTimestamp(pendingTrigger.requestedAt, PENDING_TRIGGER_STALE_MS),
    );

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

function syncRuntimeBackupFile(payload: {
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

async function readStoredRow(tx: SqliteTransaction) {
  const [row] = await tx.select().from(backupSettings).limit(1);
  return row;
}

export async function readBackupConfig(
  actor: ManagementInput,
): Promise<BackupConfigView | 'unauthorized' | 'forbidden'> {
  try {
    return await db.transaction(async (tx) => {
      await requireBackupAdmin(tx, actor, 'read');
      const row = await readStoredRow(tx);
      return buildView(row);
    });
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}

export async function saveBackupConfig(
  actor: ManagementInput,
  draft: BackupConfigDraft,
): Promise<BackupConfigView | 'unauthorized' | 'forbidden'> {
  try {
    const result = await db.transaction(async (tx) => {
      const admin = await requireBackupAdmin(tx, actor, 'publish');
      const existing = await readStoredRow(tx);
      const currentRevision = existing?.revision ?? 0;
      if (draft.revision !== currentRevision) {
        throw new BackupError('BACKUP_CONFIG_CONFLICT');
      }

      const endpointChanged =
        existing !== undefined && existing.endpoint !== draft.endpoint;

      const accessKeyId =
        draft.accessKeyId ??
        (existing
          ? openValue(
              'accessKeyId',
              existing.endpoint,
              existing.encryptedAccessKeyId,
            )
          : undefined);

      // Endpoint 变更时强制重新提交 Secret Access Key，防止凭据被重定向到外部地址
      if (endpointChanged && !draft.secretAccessKey) {
        throw new BackupError(
          'BACKUP_SECRET_REQUIRED',
          '更换对象存储 Endpoint 时必须重新填写 Secret Access Key。',
        );
      }

      const secretAccessKey =
        draft.secretAccessKey ??
        (existing
          ? openValue(
              'secretAccessKey',
              existing.endpoint,
              existing.encryptedSecretAccessKey,
            )
          : undefined);

      if (!accessKeyId || !secretAccessKey) {
        throw new BackupError('BACKUP_SECRET_REQUIRED');
      }

      let passphrase: string | null = null;
      if (draft.passphrase) {
        passphrase = draft.passphrase;
      } else if (draft.clearPassphrase) {
        passphrase = null;
      } else if (existing?.encryptedPassphrase) {
        passphrase = openValue(
          'passphrase',
          existing.endpoint,
          existing.encryptedPassphrase,
        );
      }

      if (draft.encryptionEnabled && !passphrase) {
        throw new BackupError(
          'BACKUP_SECRET_REQUIRED',
          '启用备份加密时必须设置至少 8 位的加密口令。',
        );
      }

      const nextRevision = currentRevision + 1;
      const encryptedAccessKeyId = sealValue(
        'accessKeyId',
        draft.endpoint,
        accessKeyId,
      );
      const encryptedSecretAccessKey = sealValue(
        'secretAccessKey',
        draft.endpoint,
        secretAccessKey,
      );
      const encryptedPassphrase = passphrase
        ? sealValue('passphrase', draft.endpoint, passphrase)
        : null;
      const accessKeyHint = maskSecretHint(accessKeyId);

      await tx
        .insert(backupSettings)
        .values({
          id: 1,
          revision: nextRevision,
          enabled: draft.enabled,
          provider: draft.provider,
          endpoint: draft.endpoint,
          region: draft.region,
          bucket: draft.bucket,
          prefix: draft.prefix,
          forcePathStyle: draft.forcePathStyle,
          encryptedAccessKeyId,
          encryptedSecretAccessKey,
          accessKeyHint,
          encryptionEnabled: draft.encryptionEnabled,
          encryptedPassphrase,
          intervalHours: draft.intervalHours,
          retentionDays: draft.retentionDays,
          retentionMaxCount: draft.retentionMaxCount,
        })
        .onConflictDoUpdate({
          target: backupSettings.id,
          set: {
            revision: nextRevision,
            enabled: draft.enabled,
            provider: draft.provider,
            endpoint: draft.endpoint,
            region: draft.region,
            bucket: draft.bucket,
            prefix: draft.prefix,
            forcePathStyle: draft.forcePathStyle,
            encryptedAccessKeyId,
            encryptedSecretAccessKey,
            accessKeyHint,
            encryptionEnabled: draft.encryptionEnabled,
            encryptedPassphrase,
            intervalHours: draft.intervalHours,
            retentionDays: draft.retentionDays,
            retentionMaxCount: draft.retentionMaxCount,
          },
        });

      await tx.insert(auditEvent).values({
        actorUserId: admin.id,
        eventType: 'backup_settings.updated',
        target: `revision:${nextRevision}:${draft.provider}:${draft.bucket}`,
      });

      const updated = await readStoredRow(tx);
      return {
        view: buildView(updated),
        runtime: {
          revision: nextRevision,
          enabled: draft.enabled,
          provider: draft.provider,
          endpoint: draft.endpoint,
          region: draft.region,
          bucket: draft.bucket,
          prefix: draft.prefix,
          forcePathStyle: draft.forcePathStyle,
          accessKeyId,
          secretAccessKey,
          encryptionEnabled: draft.encryptionEnabled,
          passphrase: draft.encryptionEnabled ? passphrase : null,
          intervalHours: draft.intervalHours,
          retentionDays: draft.retentionDays,
          retentionMaxCount: draft.retentionMaxCount,
        },
      };
    });

    syncRuntimeBackupFile(result.runtime);
    return result.view;
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}

export async function testBackupStorage(
  actor: ManagementInput,
  options?: {
    transport?: S3Transport;
    signal?: AbortSignal;
  },
): Promise<
  | {
      provider: BackupProvider;
      bucket: string;
      latencyMs: number;
      checkedAt: string;
      sampleObjectCount: number;
    }
  | 'unauthorized'
  | 'forbidden'
> {
  try {
    const loaded = await db.transaction(async (tx) => {
      const admin = await requireBackupAdmin(tx, actor, 'test');
      const row = await readStoredRow(tx);
      if (!row) {
        throw new BackupError('BACKUP_NOT_CONFIGURED');
      }
      return {
        adminId: admin.id,
        provider: row.provider,
        bucket: row.bucket,
        params: {
          endpoint: row.endpoint,
          region: row.region,
          bucket: row.bucket,
          prefix: row.prefix,
          forcePathStyle: row.forcePathStyle,
          accessKeyId: openValue(
            'accessKeyId',
            row.endpoint,
            row.encryptedAccessKeyId,
          ),
          secretAccessKey: openValue(
            'secretAccessKey',
            row.endpoint,
            row.encryptedSecretAccessKey,
          ),
        },
      };
    });

    const { latencyMs, sampleObjectCount } = await testS3StorageConnection(
      loaded.params,
      options,
    );
    const checkedAt = new Date().toISOString();

    await db.transaction(async (tx) => {
      await tx.insert(auditEvent).values({
        actorUserId: loaded.adminId,
        eventType: 'backup_storage.tested',
        target: `${loaded.provider}:${loaded.bucket}`,
      });
    });

    return {
      provider: loaded.provider,
      bucket: loaded.bucket,
      latencyMs,
      checkedAt,
      sampleObjectCount,
    };
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}

export async function triggerManualBackup(
  actor: ManagementInput,
): Promise<{ runId: string; queuedAt: string } | 'unauthorized' | 'forbidden'> {
  try {
    const prepared = await db.transaction(async (tx) => {
      const admin = await requireBackupAdmin(tx, actor, 'run');
      const row = await readStoredRow(tx);
      if (!row) {
        throw new BackupError('BACKUP_NOT_CONFIGURED');
      }

      const pending = readPendingTrigger();
      if (
        pending &&
        isFreshTimestamp(pending.requestedAt, PENDING_TRIGGER_STALE_MS)
      ) {
        throw new BackupError('BACKUP_ALREADY_RUNNING');
      }
      const runs = readBackupRuns();
      if (
        runs.some(
          (item) =>
            item.status === 'running' &&
            isFreshTimestamp(item.startedAt, RUNNING_JOB_STALE_MS),
        )
      ) {
        throw new BackupError('BACKUP_ALREADY_RUNNING');
      }

      const runId = randomUUID();
      const queuedAt = new Date().toISOString();

      await tx.insert(auditEvent).values({
        actorUserId: admin.id,
        eventType: 'backup.triggered',
        target: `manual:${runId}`,
      });

      return { runId, queuedAt, requestedBy: admin.id };
    });

    // 事务提交后原子写入触发文件，由主机 systemd.path 立即拉起 root 备份单元
    writeRuntimeJson(RUNTIME_BACKUP_TRIGGER_FILE, {
      runId: prepared.runId,
      requestedAt: prepared.queuedAt,
      requestedBy: prepared.requestedBy,
    });

    return {
      runId: prepared.runId,
      queuedAt: prepared.queuedAt,
    };
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }
}
