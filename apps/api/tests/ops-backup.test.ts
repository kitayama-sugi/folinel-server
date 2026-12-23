import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import * as opsRuntime from '../src/libs/ops-runtime';
import { buildSignedS3Request } from '../src/routes/ops-backup/s3';

let directory: string;
let runtimeDir: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;

const BASE = '/api/v1/admin/ops/backup';

function call(
  method = 'GET',
  body?: unknown,
  owner: string | null = 'root',
  url = BASE,
) {
  const headers: Record<string, string> = {};
  if (owner) headers.authorization = `Bearer ${owner}-test`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return app.handle(
    new Request(`http://localhost${url}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

const sampleDraft = {
  revision: 0,
  enabled: true,
  provider: 'r2' as const,
  endpoint: 'https://acc123.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'folinel-backups',
  prefix: 'prod/db/',
  forcePathStyle: true,
  accessKeyId: 'AKIAEXAMPLE1234567890',
  secretAccessKey: 'super-secret-r2-key-abcdef0123456789',
  encryptionEnabled: true,
  passphrase: 'backup-passphrase-strong',
  intervalHours: 12,
  retentionDays: 14,
  retentionMaxCount: 30,
};

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ops-backup-'));
  runtimeDir = join(directory, 'runtime');
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('BETTER_AUTH_SECRET', 'ops-backup-test-secret-0123456789abcdef');
  vi.stubEnv('FOLINEL_OPS_RUNTIME_DIR', runtimeDir);

  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['manager', 'admin'],
      ['member', 'user'],
    ] as const) {
      await tx.insert(t.user).values({
        id,
        name: id,
        role,
        emailVerified: true,
        email: `${id}@example.test`,
      });
      await tx.insert(t.session).values({
        id,
        userId: id,
        token: `${id}-test`,
        expiresAt: new Date(Date.now() + 60_000),
      });
    }
  });
  app = createApp();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('S3 兼容异地热备份 API（/api/v1/admin/ops/backup）', () => {
  it('仅允许 super_admin 访问，且未配置时测试与手动备份返回 503', async () => {
    expect((await call('GET', undefined, null)).status).toBe(401);
    expect((await call('GET', undefined, 'member')).status).toBe(403);
    expect((await call('GET', undefined, 'manager')).status).toBe(403);
    expect((await call('PUT', sampleDraft, 'manager')).status).toBe(403);
    expect(
      (await call('POST', undefined, 'manager', `${BASE}/test`)).status,
    ).toBe(403);
    expect(
      (await call('POST', undefined, 'manager', `${BASE}/run`)).status,
    ).toBe(403);

    const initRes = await call('GET');
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      data: { configured: boolean; revision: number; running: boolean };
    };
    expect(initBody.data.configured).toBe(false);
    expect(initBody.data.revision).toBe(0);
    expect(initBody.data.running).toBe(false);

    const testUnconfigured = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/test`,
    );
    expect(testUnconfigured.status).toBe(503);
    expect(
      ((await testUnconfigured.json()) as { error: { code: string } }).error
        .code,
    ).toBe('BACKUP_NOT_CONFIGURED');

    const runUnconfigured = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/run`,
    );
    expect(runUnconfigured.status).toBe(503);
  });

  it('加密存储对象存储凭据与加密口令、脱敏展示并同步 0600 运行时配置', async () => {
    // 首次保存缺少密钥 -> 422
    const missingSecrets = await call('PUT', {
      ...sampleDraft,
      accessKeyId: undefined,
      secretAccessKey: undefined,
    });
    expect(missingSecrets.status).toBe(422);

    // 开启加密但未提供口令 -> 422
    const missingPassphrase = await call('PUT', {
      ...sampleDraft,
      passphrase: undefined,
    });
    expect(missingPassphrase.status).toBe(422);

    // 正常保存
    const saveRes = await call('PUT', sampleDraft);
    expect(saveRes.status).toBe(200);
    const rawText = await saveRes.text();
    expect(rawText).not.toContain(sampleDraft.accessKeyId);
    expect(rawText).not.toContain(sampleDraft.secretAccessKey);
    expect(rawText).not.toContain(sampleDraft.passphrase);

    const saved = JSON.parse(rawText) as {
      data: {
        configured: boolean;
        revision: number;
        accessKeyHint: string;
        secretConfigured: boolean;
        passphraseConfigured: boolean;
      };
    };
    expect(saved.data.configured).toBe(true);
    expect(saved.data.revision).toBe(1);
    expect(saved.data.accessKeyHint).toBe('AKIA****7890');
    expect(saved.data.secretConfigured).toBe(true);
    expect(saved.data.passphraseConfigured).toBe(true);

    // 验证数据库内均为密文
    const [row] = await store.transaction((tx) =>
      tx.select().from(t.backupSettings),
    );
    expect(row?.encryptedAccessKeyId).not.toContain(sampleDraft.accessKeyId);
    expect(row?.encryptedSecretAccessKey).not.toContain(
      sampleDraft.secretAccessKey,
    );
    expect(row?.encryptedPassphrase).not.toContain(sampleDraft.passphrase);

    // 验证运行时配置文件为 0600，包含解密后的参数供独立 root 备份脚本使用
    const runtimeFile = join(runtimeDir, opsRuntime.RUNTIME_BACKUP_CONFIG_FILE);
    expect(statSync(runtimeFile).mode & 0o777).toBe(0o600);
    const runtimeCfg = JSON.parse(readFileSync(runtimeFile, 'utf8')) as {
      accessKeyId: string;
      secretAccessKey: string;
      passphrase: string | null;
      bucket: string;
    };
    expect(runtimeCfg.accessKeyId).toBe(sampleDraft.accessKeyId);
    expect(runtimeCfg.secretAccessKey).toBe(sampleDraft.secretAccessKey);
    expect(runtimeCfg.passphrase).toBe(sampleDraft.passphrase);
    expect(runtimeCfg.bucket).toBe('folinel-backups');

    // 验证审计记录
    const audits = await store.transaction((tx) =>
      tx
        .select()
        .from(t.auditEvent)
        .where(eq(t.auditEvent.eventType, 'backup_settings.updated')),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.target).toBe('revision:1:r2:folinel-backups');
  });

  it('支持不重填密钥修改普通参数、更换 Endpoint 强制重填 Secret 与乐观锁冲突', async () => {
    expect((await call('PUT', sampleDraft)).status).toBe(200);

    // 过期 revision -> 409
    const stale = await call('PUT', {
      ...sampleDraft,
      revision: 0,
      intervalHours: 6,
    });
    expect(stale.status).toBe(409);

    // 不更换 Endpoint、不提交密钥，仅修改周期并关闭加密同时清空口令
    const keepSecrets = await call('PUT', {
      revision: 1,
      enabled: true,
      provider: 'r2',
      endpoint: sampleDraft.endpoint,
      region: 'auto',
      bucket: 'folinel-backups',
      prefix: 'prod/db/',
      forcePathStyle: true,
      encryptionEnabled: false,
      clearPassphrase: true,
      intervalHours: 6,
      retentionDays: 30,
      retentionMaxCount: 60,
    });
    expect(keepSecrets.status).toBe(200);
    const keepBody = (await keepSecrets.json()) as {
      data: {
        revision: number;
        secretConfigured: boolean;
        passphraseConfigured: boolean;
        intervalHours: number;
      };
    };
    expect(keepBody.data.revision).toBe(2);
    expect(keepBody.data.secretConfigured).toBe(true);
    expect(keepBody.data.passphraseConfigured).toBe(false);
    expect(keepBody.data.intervalHours).toBe(6);

    // 更换 Endpoint 但未重新提供 secretAccessKey -> 422 阻止凭据重定向
    const redirectAttempt = await call('PUT', {
      revision: 2,
      enabled: true,
      provider: 'oss',
      endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
      region: 'oss-cn-hangzhou',
      bucket: 'folinel-backups',
      prefix: 'prod/db/',
      forcePathStyle: false,
      encryptionEnabled: false,
      intervalHours: 6,
      retentionDays: 30,
      retentionMaxCount: 60,
    });
    expect(redirectAttempt.status).toBe(422);
    expect(
      ((await redirectAttempt.json()) as { error: { code: string } }).error
        .code,
    ).toBe('BACKUP_SECRET_REQUIRED');

    // 更换 Endpoint 且提供新 secretAccessKey -> 成功
    const switched = await call('PUT', {
      revision: 2,
      enabled: true,
      provider: 'oss',
      endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
      region: 'oss-cn-hangzhou',
      bucket: 'folinel-backups',
      prefix: 'prod/db/',
      forcePathStyle: false,
      secretAccessKey: 'new-oss-secret-key-987654321',
      encryptionEnabled: false,
      intervalHours: 6,
      retentionDays: 30,
      retentionMaxCount: 60,
    });
    expect(switched.status).toBe(200);
  });

  it('S3 SigV4 签名器同时支持 Path-Style 与 Virtual-Hosted-Style 并能验证连通性', async () => {
    const fixedDate = new Date('2026-12-23T08:00:00.000Z');
    const pathStyleReq = buildSignedS3Request({
      method: 'GET',
      endpoint: 'https://acc123.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'folinel-backups',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      forcePathStyle: true,
      queryParams: { 'max-keys': '1', 'list-type': '2', prefix: 'prod/' },
      now: fixedDate,
    });
    expect(pathStyleReq.url).toBe(
      'https://acc123.r2.cloudflarestorage.com/folinel-backups?list-type=2&max-keys=1&prefix=prod%2F',
    );
    expect(pathStyleReq.headers.Authorization).toContain(
      'AWS4-HMAC-SHA256 Credential=AKID/20261223/auto/s3/aws4_request',
    );
    expect(pathStyleReq.headers['X-Amz-Date']).toBe('20261223T080000Z');

    const vhostReq = buildSignedS3Request({
      method: 'GET',
      endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
      region: 'oss-cn-hangzhou',
      bucket: 'my-bucket',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      forcePathStyle: false,
      queryParams: { 'list-type': '2', 'max-keys': '1' },
      now: fixedDate,
    });
    expect(vhostReq.url).toBe(
      'https://my-bucket.oss-cn-hangzhou.aliyuncs.com/?list-type=2&max-keys=1',
    );
    expect(vhostReq.headers.Host).toBe(
      'my-bucket.oss-cn-hangzhou.aliyuncs.com',
    );

    // 端到端测试接口 POST /test
    await call('PUT', sampleDraft);
    const httpsSpy = vi
      .spyOn(opsRuntime, 'sendPublicHttpsRequest')
      .mockResolvedValueOnce({
        status: 200,
        body: '<ListBucketResult><KeyCount>1</KeyCount><Contents><Key>prod/db/a.tar.gz</Key></Contents></ListBucketResult>',
        headers: {},
      });

    const okTest = await call('POST', undefined, 'root', `${BASE}/test`);
    expect(okTest.status).toBe(200);
    const okData = (await okTest.json()) as {
      data: { provider: string; bucket: string; sampleObjectCount: number };
    };
    expect(okData.data.provider).toBe('r2');
    expect(okData.data.bucket).toBe('folinel-backups');
    expect(okData.data.sampleObjectCount).toBe(1);

    // S3 返回 403 AccessDenied -> 502 BACKUP_CONNECTION_FAILED
    httpsSpy.mockResolvedValueOnce({
      status: 403,
      body: '<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>',
      headers: {},
    });
    const failTest = await call('POST', undefined, 'root', `${BASE}/test`);
    expect(failTest.status).toBe(502);
    const failData = (await failTest.json()) as {
      error: { code: string; message: string };
    };
    expect(failData.error.code).toBe('BACKUP_CONNECTION_FAILED');
    expect(failData.error.message).toContain('AccessDenied');
  });

  it('手动触发备份写入触发文件、防止重复并发触发并回读备份历史', async () => {
    await call('PUT', sampleDraft);

    const runRes = await call('POST', undefined, 'root', `${BASE}/run`);
    expect(runRes.status).toBe(200);
    const runData = (await runRes.json()) as {
      data: { runId: string; queuedAt: string };
    };
    expect(runData.data.runId).toBeTruthy();

    // 检查触发文件已写入
    const triggerFile = join(
      runtimeDir,
      opsRuntime.RUNTIME_BACKUP_TRIGGER_FILE,
    );
    const triggerJson = JSON.parse(readFileSync(triggerFile, 'utf8')) as {
      runId: string;
      requestedBy: string;
    };
    expect(triggerJson.runId).toBe(runData.data.runId);
    expect(triggerJson.requestedBy).toBe('root');

    // GET 应反映 running: true 与 pendingTrigger
    const statusRes = await call('GET');
    const statusBody = (await statusRes.json()) as {
      data: {
        running: boolean;
        pendingTrigger: { runId: string } | null;
      };
    };
    expect(statusBody.data.running).toBe(true);
    expect(statusBody.data.pendingTrigger?.runId).toBe(runData.data.runId);

    // 重复触发被拒绝 -> 409 BACKUP_ALREADY_RUNNING
    const dupRes = await call('POST', undefined, 'root', `${BASE}/run`);
    expect(dupRes.status).toBe(409);
    expect(
      ((await dupRes.json()) as { error: { code: string } }).error.code,
    ).toBe('BACKUP_ALREADY_RUNNING');

    // 模拟主机脚本消费触发文件并写入历史记录
    rmSync(triggerFile);
    opsRuntime.writeRuntimeJson(opsRuntime.RUNTIME_BACKUP_RUNS_FILE, {
      runs: [
        {
          id: runData.data.runId,
          trigger: 'manual',
          status: 'succeeded',
          startedAt: new Date(Date.now() - 5000).toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 4200,
          objectKey: 'prod/db/folinel-backup-20261223T080000Z.tar.gz.enc',
          sizeBytes: 123456,
          sha256: 'a'.repeat(64),
          encrypted: true,
          databases: [
            {
              name: 'folinel.sqlite',
              sourceBytes: 409600,
              walBytes: 0,
              snapshotBytes: 409600,
            },
          ],
          prunedCount: 1,
          error: null,
        },
      ],
    });

    const afterDone = await call('GET');
    const afterBody = (await afterDone.json()) as {
      data: {
        running: boolean;
        runs: Array<{ id: string; status: string; encrypted: boolean }>;
      };
    };
    expect(afterBody.data.running).toBe(false);
    expect(afterBody.data.runs).toHaveLength(1);
    expect(afterBody.data.runs[0]?.id).toBe(runData.data.runId);
    expect(afterBody.data.runs[0]?.encrypted).toBe(true);

    // 审计日志存在 backup.triggered
    const audits = await store.transaction((tx) =>
      tx
        .select()
        .from(t.auditEvent)
        .where(eq(t.auditEvent.eventType, 'backup.triggered')),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.target).toBe(`manual:${runData.data.runId}`);
  });
});
