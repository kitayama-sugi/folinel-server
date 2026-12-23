import { createHmac } from 'node:crypto';
import { isSmtpConfigured, sendAlertEmail } from '../../email/smtp';
import {
  type PublicHttpsOptions,
  type PublicHttpsResult,
  sendPublicHttpsRequest,
} from '../../libs/ops-runtime';
import { AlertError, type DecryptedAlertChannel } from './model';

export type AlertPayloadEvent = {
  kind: 'test' | 'alert' | 'recovered';
  level: 'ok' | 'warn' | 'crit';
  title: string;
  summary: string;
  timestampIso: string;
  alerts: Array<{ level: string; code: string; message: string }>;
};

export type AlertTransport = (
  options: PublicHttpsOptions,
) => Promise<PublicHttpsResult>;

export function buildFeishuSignature(
  timestampSec: number,
  secret: string,
): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac('sha256', stringToSign).digest('base64');
}

export function buildDingtalkSignature(
  timestampMs: number,
  secret: string,
): string {
  const stringToSign = `${timestampMs}\n${secret}`;
  return encodeURIComponent(
    createHmac('sha256', secret).update(stringToSign).digest('base64'),
  );
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function levelColorHex(level: AlertPayloadEvent['level']): number {
  if (level === 'crit') return 0xdc2626;
  if (level === 'warn') return 0xd97706;
  return 0x16a34a;
}

function levelTemplateFeishu(level: AlertPayloadEvent['level']): string {
  if (level === 'crit') return 'red';
  if (level === 'warn') return 'orange';
  return 'green';
}

function formatLines(event: AlertPayloadEvent): string {
  const lines = [
    event.summary,
    `时间：${event.timestampIso}`,
    ...event.alerts.map((a) => `- [${a.level.toUpperCase()}] ${a.message}`),
  ];
  return lines.join('\n');
}

export function buildChannelRequest(
  channel: DecryptedAlertChannel,
  event: AlertPayloadEvent,
  nowMs = Date.now(),
): PublicHttpsOptions {
  const content = formatLines(event);
  const webhookUrl = channel.secret.webhookUrl;

  switch (channel.kind) {
    case 'feishu': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      const bodyObj: Record<string, unknown> = {
        msg_type: 'interactive',
        card: {
          header: {
            template: levelTemplateFeishu(event.level),
            title: { tag: 'plain_text', content: event.title },
          },
          elements: [
            {
              tag: 'markdown',
              content,
            },
          ],
        },
      };
      if (channel.secret.signSecret) {
        const ts = Math.floor(nowMs / 1000);
        bodyObj.timestamp = String(ts);
        bodyObj.sign = buildFeishuSignature(ts, channel.secret.signSecret);
      }
      return {
        method: 'POST',
        url: webhookUrl,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(bodyObj),
      };
    }

    case 'dingtalk': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      const url = new URL(webhookUrl);
      if (channel.secret.signSecret) {
        const ts = Math.floor(nowMs);
        url.searchParams.set('timestamp', String(ts));
        url.searchParams.set(
          'sign',
          decodeURIComponent(
            buildDingtalkSignature(ts, channel.secret.signSecret),
          ),
        );
      }
      const bodyObj = {
        msgtype: 'markdown',
        markdown: {
          title: event.title,
          text: `### ${event.title}\n\n${content}`,
        },
      };
      return {
        method: 'POST',
        url: url.toString(),
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(bodyObj),
      };
    }

    case 'wecom': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      const bodyObj = {
        msgtype: 'markdown',
        markdown: {
          content: `**${event.title}**\n${content}`,
        },
      };
      return {
        method: 'POST',
        url: webhookUrl,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(bodyObj),
      };
    }

    case 'telegram': {
      const botToken = channel.secret.botToken;
      const chatId = channel.config.chatId;
      if (!botToken || !chatId) throw new AlertError('ALERT_SECRET_REQUIRED');
      const base = (
        channel.config.apiBaseUrl || 'https://api.telegram.org'
      ).replace(/\/+$/, '');
      const text = `<b>${escapeHtml(event.title)}</b>\n${escapeHtml(content)}`;
      return {
        method: 'POST',
        url: `${base}/bot${botToken}/sendMessage`,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      };
    }

    case 'discord': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      return {
        method: 'POST',
        url: webhookUrl,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          embeds: [
            {
              title: event.title,
              description: content,
              color: levelColorHex(event.level),
              timestamp: event.timestampIso,
            },
          ],
        }),
      };
    }

    case 'slack': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      const color =
        event.level === 'crit'
          ? '#dc2626'
          : event.level === 'warn'
            ? '#d97706'
            : '#16a34a';
      return {
        method: 'POST',
        url: webhookUrl,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          text: event.title,
          attachments: [
            {
              color,
              text: content,
            },
          ],
        }),
      };
    }

    case 'webhook': {
      if (!webhookUrl) throw new AlertError('ALERT_SECRET_REQUIRED');
      const headers: Record<string, string> = {
        'content-type': 'application/json; charset=utf-8',
      };
      if (channel.secret.authHeader) {
        headers.authorization = channel.secret.authHeader;
      }
      return {
        method: 'POST',
        url: webhookUrl,
        headers,
        body: JSON.stringify({
          event: 'folinel_health_alert',
          kind: event.kind,
          level: event.level,
          title: event.title,
          summary: event.summary,
          time: Math.floor(nowMs / 1000),
          timestamp: event.timestampIso,
          alerts: event.alerts,
        }),
      };
    }

    case 'email':
      throw new AlertError('ALERT_DELIVERY_FAILED', '邮件渠道不走 HTTP 请求。');
  }
}

function assertProviderResponseOk(
  kind: DecryptedAlertChannel['kind'],
  res: PublicHttpsResult,
): void {
  if (res.status < 200 || res.status >= 300) {
    throw new AlertError(
      'ALERT_DELIVERY_FAILED',
      `目标平台返回 HTTP ${res.status}。`,
    );
  }
  if (kind === 'feishu' || kind === 'dingtalk' || kind === 'wecom') {
    try {
      const parsed = JSON.parse(res.body) as {
        code?: number;
        StatusCode?: number;
        errcode?: number;
      };
      const code = parsed.errcode ?? parsed.code ?? parsed.StatusCode ?? 0;
      if (code !== 0) {
        throw new AlertError(
          'ALERT_DELIVERY_FAILED',
          `目标平台拒绝消息（错误码 ${code}）。`,
        );
      }
    } catch (error) {
      if (error instanceof AlertError) throw error;
    }
  } else if (kind === 'telegram') {
    try {
      const parsed = JSON.parse(res.body) as { ok?: boolean };
      if (parsed.ok !== true) {
        throw new AlertError(
          'ALERT_DELIVERY_FAILED',
          'Telegram API 返回失败状态。',
        );
      }
    } catch (error) {
      if (error instanceof AlertError) throw error;
      throw new AlertError('ALERT_DELIVERY_FAILED', 'Telegram 响应格式无效。');
    }
  }
}

export async function dispatchAlertChannel(
  channel: DecryptedAlertChannel,
  event: AlertPayloadEvent,
  options?: {
    transport?: AlertTransport;
    emailSender?: typeof sendAlertEmail;
    signal?: AbortSignal;
  },
): Promise<{ latencyMs: number }> {
  const started = Date.now();
  if (channel.kind === 'email') {
    const recipients = channel.config.recipients ?? [];
    if (recipients.length === 0) {
      throw new AlertError('ALERT_DELIVERY_FAILED', '未配置收件人邮箱。');
    }
    const sender = options?.emailSender ?? sendAlertEmail;
    if (!options?.emailSender && !isSmtpConfigured()) {
      throw new AlertError(
        'ALERT_DELIVERY_FAILED',
        '服务端未配置 SMTP 环境变量，无法发送邮件告警。',
      );
    }
    const text = formatLines(event);
    const html = `<div style="font-family:sans-serif;line-height:1.6"><h3>${escapeHtml(event.title)}</h3><pre style="white-space:pre-wrap;background:#f8fafc;padding:12px;border-radius:6px">${escapeHtml(text)}</pre></div>`;
    try {
      await sender(recipients, event.title, text, html);
    } catch {
      throw new AlertError(
        'ALERT_DELIVERY_FAILED',
        'SMTP 邮件发送失败，请检查邮件服务配置。',
      );
    }
    return { latencyMs: Math.max(0, Date.now() - started) };
  }

  const req = buildChannelRequest(channel, event, started);
  const transport = options?.transport ?? sendPublicHttpsRequest;
  let result: PublicHttpsResult;
  try {
    result = await transport({
      ...req,
      timeoutMs: 8_000,
      signal: options?.signal,
    });
  } catch (error) {
    if (error instanceof AlertError) throw error;
    throw new AlertError(
      'ALERT_DELIVERY_FAILED',
      error instanceof Error ? error.message : '网络请求失败。',
    );
  }
  assertProviderResponseOk(channel.kind, result);
  return { latencyMs: Math.max(0, Date.now() - started) };
}
