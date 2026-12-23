import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminActor,
  adminDetail,
  baseAdminErrorModels,
  noStoreJson,
  respondAdminResult,
} from '../../libs/route-helpers';
import { adminAccess } from '../../plugins/admin-access';
import {
  BackupError,
  backupConfigInput,
  backupConfigOutput,
  backupFailures,
  backupTestOutput,
  backupTriggerOutput,
} from './model';
import {
  readBackupConfig,
  saveBackupConfig,
  testBackupStorage,
  triggerManualBackup,
} from './service';

const path = '/api/v1/admin/ops/backup';

const backupErrorResponse = errorResponseModel(
  t.UnionEnum([
    'BACKUP_CONFIG_CONFLICT',
    'BACKUP_SECRET_REQUIRED',
    'BACKUP_NOT_CONFIGURED',
    'BACKUP_KEY_UNAVAILABLE',
    'BACKUP_CONNECTION_FAILED',
    'BACKUP_ALREADY_RUNNING',
  ]),
);

const respond = <T>(work: () => Promise<T | 'unauthorized' | 'forbidden'>) =>
  respondAdminResult(work, {
    forbiddenMessage: '无权访问此运维配置。',
    mapError: (error) => {
      if (!(error instanceof BackupError)) return null;
      const [httpCode, fallbackMessage] = backupFailures[error.code];
      return noStoreJson(
        {
          error: { code: error.code, message: error.detail || fallbackMessage },
        },
        httpCode,
      );
    },
  });

export const opsBackupRoutes = new Elysia({ name: 'ops-backup-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      response: {
        200: z.object({ data: backupConfigOutput }),
        ...baseAdminErrorModels,
      },
      detail: adminDetail(
        'getOpsBackup',
        '读取 S3 兼容异地热备份配置与最近备份历史（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => readBackupConfig(adminActor(request, adminUser.id))),
  )
  .put(
    path,
    {
      body: backupConfigInput,
      response: {
        200: z.object({ data: backupConfigOutput }),
        ...baseAdminErrorModels,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        409: backupErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'BACKUP_SECRET_REQUIRED']),
        ),
        503: backupErrorResponse,
      },
      detail: adminDetail(
        'saveOpsBackup',
        '更新 S3 兼容异地热备份配置并同步运行时文件（仅超管）。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveBackupConfig(adminActor(request, adminUser.id), body)),
  )
  .post(
    `${path}/test`,
    {
      response: {
        200: z.object({ data: backupTestOutput }),
        ...baseAdminErrorModels,
        502: backupErrorResponse,
        503: backupErrorResponse,
      },
      detail: adminDetail(
        'testOpsBackupStorage',
        '校验已保存的 S3 对象存储连通性与签名权限（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() =>
        testBackupStorage(adminActor(request, adminUser.id), {
          signal: request.signal,
        }),
      ),
  )
  .post(
    `${path}/run`,
    {
      response: {
        200: z.object({ data: backupTriggerOutput }),
        ...baseAdminErrorModels,
        409: backupErrorResponse,
        503: backupErrorResponse,
      },
      detail: adminDetail(
        'triggerOpsBackupRun',
        '立即触发一次异地 SQLite 在线热备份（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => triggerManualBackup(adminActor(request, adminUser.id))),
  );
