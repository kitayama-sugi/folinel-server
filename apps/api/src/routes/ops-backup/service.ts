import { randomUUID } from 'node:crypto';
import {
  AccessRejected,
  type ManagementInput,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import { auditEvent, backupSettings } from '../../db/sqlite/schema';
import { maskSecretHint } from '../../libs/ops-runtime';
import {
  type BackupConfigDraft,
  type BackupConfigView,
  BackupError,
  type BackupProvider,
} from './model';
import {
  buildBackupConfigView,
  hasActiveBackupRun,
  openBackupValue,
  readBackupRuns,
  readPendingBackupTrigger,
  sealBackupValue,
  syncRuntimeBackupFile,
  writeBackupTriggerFile,
} from './runtime';
import { type S3Transport, testS3StorageConnection } from './s3';

async function readStoredRow(tx: SqliteTransaction) {
  const [row] = await tx.select().from(backupSettings).limit(1);
  return row;
}

export async function readBackupConfig(
  actor: ManagementInput,
): Promise<BackupConfigView | 'unauthorized' | 'forbidden'> {
  try {
    return await db.transaction(async (tx) => {
      await requireSuperAdminPermission(tx, actor, { opsBackup: ['read'] });
      const row = await readStoredRow(tx);
      return buildBackupConfigView(row);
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
      const admin = await requireSuperAdminPermission(tx, actor, {
        opsBackup: ['publish'],
      });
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
          ? openBackupValue(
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
          ? openBackupValue(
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
        passphrase = openBackupValue(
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
      const encryptedAccessKeyId = sealBackupValue(
        'accessKeyId',
        draft.endpoint,
        accessKeyId,
      );
      const encryptedSecretAccessKey = sealBackupValue(
        'secretAccessKey',
        draft.endpoint,
        secretAccessKey,
      );
      const encryptedPassphrase = passphrase
        ? sealBackupValue('passphrase', draft.endpoint, passphrase)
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
        view: buildBackupConfigView(updated),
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
      const admin = await requireSuperAdminPermission(tx, actor, {
        opsBackup: ['test'],
      });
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
          accessKeyId: openBackupValue(
            'accessKeyId',
            row.endpoint,
            row.encryptedAccessKeyId,
          ),
          secretAccessKey: openBackupValue(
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
      const admin = await requireSuperAdminPermission(tx, actor, {
        opsBackup: ['run'],
      });
      const row = await readStoredRow(tx);
      if (!row) {
        throw new BackupError('BACKUP_NOT_CONFIGURED');
      }

      if (hasActiveBackupRun(readBackupRuns(), readPendingBackupTrigger())) {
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
    writeBackupTriggerFile({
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
