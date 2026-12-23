import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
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

const path = '/api/admin/v1/ops/backup';

const baseErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};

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

const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  description: summary,
  tags: ['管理'],
  security: [{ bearerAuth: [] }],
});

const actor = (request: Request, actorUserId: string) => ({
  actorUserId,
  authorization: request.headers.get('authorization') ?? '',
});

async function respond<T>(
  work: () => Promise<T | 'unauthorized' | 'forbidden'>,
) {
  try {
    const result = await work();
    if (result === 'unauthorized') {
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: '未登录或会话已失效。' } },
        { status: 401, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (result === 'forbidden') {
      return Response.json(
        { error: { code: 'FORBIDDEN', message: '无权访问此运维配置。' } },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      );
    }
    return Response.json(
      { data: result },
      { status: 200, headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof BackupError) {
      const [httpCode, fallbackMessage] = backupFailures[error.code];
      return Response.json(
        {
          error: {
            code: error.code,
            message: error.detail || fallbackMessage,
          },
        },
        { status: httpCode, headers: { 'cache-control': 'no-store' } },
      );
    }
    throw error;
  }
}

export const opsBackupRoutes = new Elysia({ name: 'ops-backup-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      response: {
        200: z.object({ data: backupConfigOutput }),
        ...baseErrors,
      },
      detail: detail(
        'getOpsBackup',
        '读取 S3 兼容异地热备份配置与最近备份历史（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => readBackupConfig(actor(request, adminUser.id))),
  )
  .put(
    path,
    {
      body: backupConfigInput,
      response: {
        200: z.object({ data: backupConfigOutput }),
        ...baseErrors,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        409: backupErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'BACKUP_SECRET_REQUIRED']),
        ),
        503: backupErrorResponse,
      },
      detail: detail(
        'saveOpsBackup',
        '更新 S3 兼容异地热备份配置并同步运行时文件（仅超管）。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveBackupConfig(actor(request, adminUser.id), body)),
  )
  .post(
    `${path}/test`,
    {
      response: {
        200: z.object({ data: backupTestOutput }),
        ...baseErrors,
        502: backupErrorResponse,
        503: backupErrorResponse,
      },
      detail: detail(
        'testOpsBackupStorage',
        '校验已保存的 S3 对象存储连通性与签名权限（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() =>
        testBackupStorage(actor(request, adminUser.id), {
          signal: request.signal,
        }),
      ),
  )
  .post(
    `${path}/run`,
    {
      response: {
        200: z.object({ data: backupTriggerOutput }),
        ...baseErrors,
        409: backupErrorResponse,
        503: backupErrorResponse,
      },
      detail: detail(
        'triggerOpsBackupRun',
        '立即触发一次异地 SQLite 在线热备份（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => triggerManualBackup(actor(request, adminUser.id))),
  );
