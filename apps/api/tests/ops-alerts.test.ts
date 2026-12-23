import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import * as smtp from '../src/email/smtp';
import * as opsRuntime from '../src/libs/ops-runtime';
import {
  buildChannelRequest,
  buildDingtalkSignature,
  buildFeishuSignature,
} from '../src/routes/ops-alerts/dispatch';

let directory: string;
let runtimeDir: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;

const BASE = '/api/admin/v1/ops/alerts';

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

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ops-alerts-'));
  runtimeDir = join(directory, 'runtime');
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('BETTER_AUTH_SECRET', 'ops-alerts-test-secret-0123456789abcdef');
  vi.stubEnv('FOLINEL_OPS_RUNTIME_DIR', runtimeDir);
  vi.spyOn(smtp, 'isSmtpConfigured').mockReturnValue(true);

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

describe('多平台运维告警通知 API（/api/admin/v1/ops/alerts）', () => {
  it('仅允许 super_admin 访问，拒绝未登录、普通用户和普通管理员', async () => {
    expect((await call('GET', undefined, null)).status).toBe(401);
    expect((await call('GET', undefined, 'member')).status).toBe(403);
    expect((await call('GET', undefined, 'manager')).status).toBe(403);

    const okRes = await call('GET', undefined, 'root');
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      data: {
        revision: number;
        enabled: boolean;
        cooldownSeconds: number;
        notifyRecovery: boolean;
        smtpConfigured: boolean;
        channels: unknown[];
        monitorStatus: unknown;
      };
    };
    expect(body.data).toEqual({
      revision: 0,
      enabled: false,
      cooldownSeconds: 900,
      notifyRecovery: true,
      smtpConfigured: true,
      channels: [],
      monitorStatus: null,
    });

    const putByAdmin = await call(
      'PUT',
      {
        revision: 0,
        enabled: false,
        cooldownSeconds: 900,
        notifyRecovery: true,
        channels: [],
      },
      'manager',
    );
    expect(putByAdmin.status).toBe(403);

    const testByAdmin = await call(
      'POST',
      undefined,
      'manager',
      `${BASE}/channels/${randomUUID()}/test`,
    );
    expect(testByAdmin.status).toBe(403);
  });

  it('保存多平台渠道、加密存储密钥、脱敏返回并原子同步 0600 运行时配置', async () => {
    const feishuId = randomUUID();
    const telegramId = randomUUID();
    const webhookId = randomUUID();
    const emailId = randomUUID();

    const feishuHook =
      'https://open.feishu.cn/open-apis/bot/v2/hook/secret-feishu-token-999';
    const feishuSign = 'feishu-sign-secret-abc';
    const tgToken = '123456789:AAH_super_secret_bot_token';
    const customAuth = 'Bearer super-secret-webhook-header';

    const saveRes = await call('PUT', {
      revision: 0,
      enabled: true,
      cooldownSeconds: 600,
      notifyRecovery: true,
      channels: [
        {
          id: feishuId,
          name: '飞书值班群',
          kind: 'feishu',
          enabled: true,
          minLevel: 'warn',
          webhookUrl: feishuHook,
          signSecret: feishuSign,
        },
        {
          id: telegramId,
          name: 'Telegram 值班',
          kind: 'telegram',
          enabled: false,
          minLevel: 'crit',
          chatId: '-1001234567890',
          botToken: tgToken,
        },
        {
          id: webhookId,
          name: '自建回调',
          kind: 'webhook',
          enabled: true,
          minLevel: 'crit',
          webhookUrl: 'https://hooks.example.test/v1/alerts/secret-path',
          authHeader: customAuth,
        },
        {
          id: emailId,
          name: '运维邮件组',
          kind: 'email',
          enabled: true,
          minLevel: 'warn',
          recipients: [
            'Ops@Example.Test',
            'ops@example.test',
            'oncall@example.test',
          ],
        },
      ],
    });
    expect(saveRes.status).toBe(200);
    const savedText = await saveRes.text();
    // 响应中严禁回显任何明文密钥
    expect(savedText).not.toContain('secret-feishu-token-999');
    expect(savedText).not.toContain(feishuSign);
    expect(savedText).not.toContain(tgToken);
    expect(savedText).not.toContain(customAuth);

    const saved = JSON.parse(savedText) as {
      data: {
        revision: number;
        enabled: boolean;
        cooldownSeconds: number;
        channels: Array<{
          id: string;
          kind: string;
          secretConfigured: boolean;
          signSecretConfigured: boolean;
          authHeaderConfigured: boolean;
          webhookHint: string | null;
          recipients: string[];
        }>;
      };
    };
    expect(saved.data.revision).toBe(1);
    expect(saved.data.enabled).toBe(true);
    expect(saved.data.cooldownSeconds).toBe(600);
    expect(saved.data.channels).toHaveLength(4);

    const feishuView = saved.data.channels.find((c) => c.id === feishuId);
    expect(feishuView?.secretConfigured).toBe(true);
    expect(feishuView?.signSecretConfigured).toBe(true);
    expect(feishuView?.webhookHint).toContain('open.feishu.cn');

    const emailView = saved.data.channels.find((c) => c.id === emailId);
    expect(emailView?.recipients).toEqual([
      'ops@example.test',
      'oncall@example.test',
    ]);

    // 数据库密文不含有明文凭据
    const dbRows = await store.transaction((tx) =>
      tx.select().from(t.alertChannel),
    );
    for (const row of dbRows) {
      expect(row.encryptedSecret).not.toContain('secret-feishu-token-999');
      expect(row.encryptedSecret).not.toContain(feishuSign);
      expect(row.encryptedSecret).not.toContain(tgToken);
      expect(row.encryptedSecret).not.toContain(customAuth);
    }

    // 运行时配置以 0600 写入，且仅包含已启用的渠道
    const runtimeFile = join(runtimeDir, opsRuntime.RUNTIME_ALERT_CONFIG_FILE);
    const mode = statSync(runtimeFile).mode & 0o777;
    expect(mode).toBe(0o600);
    const runtimeJson = JSON.parse(readFileSync(runtimeFile, 'utf8')) as {
      revision: number;
      enabled: boolean;
      channels: Array<{ id: string; secret: Record<string, string> }>;
    };
    expect(runtimeJson.revision).toBe(1);
    expect(runtimeJson.enabled).toBe(true);
    expect(runtimeJson.channels.map((c) => c.id)).toEqual([
      feishuId,
      webhookId,
      emailId,
    ]);
    expect(
      runtimeJson.channels.find((c) => c.id === feishuId)?.secret.webhookUrl,
    ).toBe(feishuHook);

    // 审计日志已记录
    const audits = await store.transaction((tx) =>
      tx
        .select()
        .from(t.auditEvent)
        .where(eq(t.auditEvent.eventType, 'alert_settings.updated')),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.target).toBe('revision:1:channels:4');
  });

  it('保留未修改密钥、支持显式清空附加密钥、并校验乐观锁与敏感变更重填', async () => {
    const feishuId = randomUUID();
    const tgId = randomUUID();

    const first = await call('PUT', {
      revision: 0,
      enabled: true,
      cooldownSeconds: 900,
      notifyRecovery: true,
      channels: [
        {
          id: feishuId,
          name: '飞书',
          kind: 'feishu',
          enabled: true,
          minLevel: 'warn',
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/k1',
          signSecret: 's1',
        },
        {
          id: tgId,
          name: 'TG',
          kind: 'telegram',
          enabled: true,
          minLevel: 'crit',
          chatId: '10001',
          botToken: '111:AAA',
        },
      ],
    });
    expect(first.status).toBe(200);

    // 过期 revision -> 409
    const stale = await call('PUT', {
      revision: 0,
      enabled: true,
      cooldownSeconds: 900,
      notifyRecovery: true,
      channels: [],
    });
    expect(stale.status).toBe(409);
    expect(
      ((await stale.json()) as { error: { code: string } }).error.code,
    ).toBe('ALERT_CONFIG_CONFLICT');

    // 修改 Telegram apiBaseUrl 但未重填 botToken -> 422 ALERT_SECRET_REQUIRED
    const changedTgBase = await call('PUT', {
      revision: 1,
      enabled: true,
      cooldownSeconds: 900,
      notifyRecovery: true,
      channels: [
        {
          id: tgId,
          name: 'TG',
          kind: 'telegram',
          enabled: true,
          minLevel: 'crit',
          chatId: '10001',
          apiBaseUrl: 'https://tg-proxy.example.test',
        },
      ],
    });
    expect(changedTgBase.status).toBe(422);
    expect(
      ((await changedTgBase.json()) as { error: { code: string } }).error.code,
    ).toBe('ALERT_SECRET_REQUIRED');

    // 省略 webhookUrl 保留旧地址，同时 clearSignSecret: true 清空签名密钥
    const updated = await call('PUT', {
      revision: 1,
      enabled: false,
      cooldownSeconds: 300,
      notifyRecovery: false,
      channels: [
        {
          id: feishuId,
          name: '飞书-改名',
          kind: 'feishu',
          enabled: true,
          minLevel: 'crit',
          clearSignSecret: true,
        },
      ],
    });
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as {
      data: {
        revision: number;
        channels: Array<{
          secretConfigured: boolean;
          signSecretConfigured: boolean;
        }>;
      };
    };
    expect(updatedBody.data.revision).toBe(2);
    expect(updatedBody.data.channels[0]?.secretConfigured).toBe(true);
    expect(updatedBody.data.channels[0]?.signSecretConfigured).toBe(false);

    // 全局停用时，运行时文件中的 active channels 列表为空
    const runtimeJson = JSON.parse(
      readFileSync(
        join(runtimeDir, opsRuntime.RUNTIME_ALERT_CONFIG_FILE),
        'utf8',
      ),
    ) as { enabled: boolean; channels: unknown[] };
    expect(runtimeJson.enabled).toBe(false);
    expect(runtimeJson.channels).toEqual([]);
  });

  it('读取主机监控写入的 monitor-status.json 并返回给前端展示', async () => {
    opsRuntime.writeRuntimeJson(opsRuntime.RUNTIME_MONITOR_STATUS_FILE, {
      time: 1766450000,
      level: 'warn',
      alerts: [
        {
          level: 'warn',
          code: 'disk_used',
          message: '磁盘占用 81.2%',
        },
      ],
      notifications: [
        {
          name: '飞书值班群',
          kind: 'feishu',
          sent: true,
        },
      ],
    });

    const res = await call('GET');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        monitorStatus: {
          time: number;
          level: string;
          alerts: Array<{ code: string }>;
          notifications?: Array<{ name: string; sent: boolean }>;
        } | null;
      };
    };
    expect(body.data.monitorStatus?.level).toBe('warn');
    expect(body.data.monitorStatus?.alerts[0]?.code).toBe('disk_used');
    expect(body.data.monitorStatus?.notifications?.[0]?.sent).toBe(true);
  });
  it('支持测试 HTTP 与邮件告警渠道，并正确处理平台业务错误与不存在渠道', async () => {
    const feishuId = randomUUID();
    const emailId = randomUUID();

    await call('PUT', {
      revision: 0,
      enabled: true,
      cooldownSeconds: 900,
      notifyRecovery: true,
      channels: [
        {
          id: feishuId,
          name: '飞书测试',
          kind: 'feishu',
          enabled: true,
          minLevel: 'warn',
          webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
          signSecret: 'test-sign',
        },
        {
          id: emailId,
          name: '邮件测试',
          kind: 'email',
          enabled: true,
          minLevel: 'warn',
          recipients: ['admin@example.test'],
        },
      ],
    });

    // 未知渠道 -> 404
    const missing = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/channels/${randomUUID()}/test`,
    );
    expect(missing.status).toBe(404);

    // Mock 出站 HTTPS -> 成功
    const httpsSpy = vi
      .spyOn(opsRuntime, 'sendPublicHttpsRequest')
      .mockResolvedValueOnce({
        status: 200,
        body: JSON.stringify({ code: 0, msg: 'success' }),
        headers: {},
      });

    const feishuOk = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/channels/${feishuId}/test`,
    );
    expect(feishuOk.status).toBe(200);
    expect(httpsSpy).toHaveBeenCalledTimes(1);
    const reqArg = httpsSpy.mock.calls[0]?.[0];
    expect(reqArg?.url).toBe(
      'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook',
    );
    const sentPayload = JSON.parse(String(reqArg?.body)) as {
      msg_type: string;
      sign?: string;
      timestamp?: string;
    };
    expect(sentPayload.msg_type).toBe('interactive');
    expect(sentPayload.sign).toBeTruthy();
    expect(sentPayload.timestamp).toBeTruthy();

    // Mock 飞书平台业务报错 code != 0 -> 502 ALERT_DELIVERY_FAILED
    httpsSpy.mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ code: 19021, msg: 'sign match fail' }),
      headers: {},
    });
    const feishuFail = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/channels/${feishuId}/test`,
    );
    expect(feishuFail.status).toBe(502);
    const failBody = (await feishuFail.json()) as {
      error: { code: string; message: string };
    };
    expect(failBody.error.code).toBe('ALERT_DELIVERY_FAILED');
    expect(failBody.error.message).toContain('19021');

    // Mock SMTP 发信测试成功
    const mailSpy = vi
      .spyOn(smtp, 'sendAlertEmail')
      .mockResolvedValueOnce(undefined);
    const emailOk = await call(
      'POST',
      undefined,
      'root',
      `${BASE}/channels/${emailId}/test`,
    );
    expect(emailOk.status).toBe(200);
    expect(mailSpy).toHaveBeenCalledTimes(1);
    expect(mailSpy.mock.calls[0]?.[0]).toEqual(['admin@example.test']);

    // 两次成功测试产生 2 条审计记录
    const audits = await store.transaction((tx) =>
      tx
        .select()
        .from(t.auditEvent)
        .where(eq(t.auditEvent.eventType, 'alert_channel.tested')),
    );
    expect(audits).toHaveLength(2);
  });

  it('各平台请求构造器与飞书/钉钉签名算法输出符合规范', () => {
    const sampleEvent = {
      kind: 'alert' as const,
      level: 'crit' as const,
      title: 'Folinel <严重> 告警',
      summary: '磁盘空间不足 & CPU 过载',
      timestampIso: '2026-12-23T08:00:00.000Z',
      alerts: [{ level: 'crit', code: 'disk', message: '96%' }],
    };
    const nowMs = 1766476800000;

    expect(buildFeishuSignature(1766476800, 'sec')).toHaveLength(44);
    expect(buildDingtalkSignature(nowMs, 'sec')).toContain('%');

    const dingtalkReq = buildChannelRequest(
      {
        id: '1',
        name: '钉钉',
        kind: 'dingtalk',
        enabled: true,
        minLevel: 'warn',
        config: {},
        secret: {
          webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=tok',
          signSecret: 'SEC123',
        },
      },
      sampleEvent,
      nowMs,
    );
    expect(dingtalkReq.url).toContain('timestamp=1766476800000');
    expect(dingtalkReq.url).toContain('sign=');

    const tgReq = buildChannelRequest(
      {
        id: '2',
        name: 'TG',
        kind: 'telegram',
        enabled: true,
        minLevel: 'warn',
        config: { chatId: '-1001' },
        secret: { botToken: '999:XYZ' },
      },
      sampleEvent,
      nowMs,
    );
    expect(tgReq.url).toBe('https://api.telegram.org/bot999:XYZ/sendMessage');
    const tgPayload = JSON.parse(String(tgReq.body)) as { text: string };
    expect(tgPayload.text).toContain('&lt;严重&gt;');
    expect(tgPayload.text).toContain('&amp;');

    const wecomReq = buildChannelRequest(
      {
        id: '3',
        name: '企微',
        kind: 'wecom',
        enabled: true,
        minLevel: 'warn',
        config: {},
        secret: {
          webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k',
        },
      },
      sampleEvent,
      nowMs,
    );
    expect(JSON.parse(String(wecomReq.body)).msgtype).toBe('markdown');

    const discordReq = buildChannelRequest(
      {
        id: '4',
        name: 'Discord',
        kind: 'discord',
        enabled: true,
        minLevel: 'warn',
        config: {},
        secret: { webhookUrl: 'https://discord.com/api/webhooks/1/2' },
      },
      sampleEvent,
      nowMs,
    );
    expect(JSON.parse(String(discordReq.body)).embeds[0].color).toBe(0xdc2626);

    const slackReq = buildChannelRequest(
      {
        id: '5',
        name: 'Slack',
        kind: 'slack',
        enabled: true,
        minLevel: 'warn',
        config: {},
        secret: { webhookUrl: 'https://hooks.slack.com/services/T/B/X' },
      },
      sampleEvent,
      nowMs,
    );
    expect(JSON.parse(String(slackReq.body)).attachments[0].color).toBe(
      '#dc2626',
    );

    const webhookReq = buildChannelRequest(
      {
        id: '6',
        name: 'Hook',
        kind: 'webhook',
        enabled: true,
        minLevel: 'warn',
        config: {},
        secret: {
          webhookUrl: 'https://hooks.example.test/alert',
          authHeader: 'Bearer abc',
        },
      },
      sampleEvent,
      nowMs,
    );
    expect(webhookReq.headers?.authorization).toBe('Bearer abc');
  });

  it('坏格式的 monitor-status.json 不会导致 GET 接口报错', async () => {
    const dir = runtimeDir;
    opsRuntime.writeRuntimeJson('placeholder.json', {});
    writeFileSync(
      join(dir, opsRuntime.RUNTIME_MONITOR_STATUS_FILE),
      '{invalid-json',
    );
    const res = await call('GET');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { monitorStatus: unknown } };
    expect(body.data.monitorStatus).toBeNull();
  });
});
