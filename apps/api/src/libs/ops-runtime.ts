import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { dirname, join } from 'node:path';
import ipaddr from 'ipaddr.js';

export const RUNTIME_ALERT_CONFIG_FILE = 'runtime-alert-config.json';
export const RUNTIME_BACKUP_CONFIG_FILE = 'runtime-backup-config.json';
export const RUNTIME_BACKUP_TRIGGER_FILE = 'backup-trigger.json';
export const RUNTIME_BACKUP_RUNS_FILE = 'backup-runs.json';
export const RUNTIME_MONITOR_STATUS_FILE = 'monitor-status.json';
export const RUNTIME_MONITOR_HISTORY_FILE = 'monitor-history.json';
export function resolveOpsRuntimeDir(): string | null {
  const explicit = process.env.FOLINEL_OPS_RUNTIME_DIR?.trim();
  if (explicit) return explicit;
  const dbPath = process.env.SQLITE_DATABASE_PATH?.trim();
  if (!dbPath) return null;
  return dirname(dbPath);
}

/**
 * 原子写入仅属主可读的 0600 JSON 运行时文件，供同机独立 root 监控/备份脚本消费。
 */
export function writeRuntimeJson(filename: string, payload: unknown): void {
  const dir = resolveOpsRuntimeDir();
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, filename);
  const tmp = join(
    dir,
    `.${filename}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 忽略临时文件清理失败
    }
    throw error;
  }
}

export function readRuntimeJson<T>(filename: string): T | null {
  const dir = resolveOpsRuntimeDir();
  if (!dir) return null;
  try {
    const raw = readFileSync(join(dir, filename), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed as T;
  } catch {
    return null;
  }
}

export function maskSecretHint(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '****';
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 2)}****${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function maskWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const tail =
      parsed.pathname.length > 16
        ? `${parsed.pathname.slice(0, 12)}…****`
        : '/****';
    return `${parsed.protocol}//${parsed.host}${tail}`;
  } catch {
    return 'https://****';
  }
}

export type PublicHttpsResult = {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
};

export type PublicHttpsOptions = {
  method: 'GET' | 'POST' | 'HEAD' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string> | undefined;
  body?: string | Buffer | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * 仅允许 HTTPS 公网 unicast 地址的出站请求：解析 DNS 后校验地址段并直连，保留 TLS SNI，禁止跳转。
 */
export async function sendPublicHttpsRequest(
  options: PublicHttpsOptions,
): Promise<PublicHttpsResult> {
  const url = new URL(options.url);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('仅允许使用无凭据的 HTTPS 地址。');
  }
  const addresses = await lookup(url.hostname, { all: true });
  const target = addresses.find(({ address }) => {
    try {
      return ipaddr.process(address).range() === 'unicast';
    } catch {
      return false;
    }
  });
  if (!target) {
    throw new Error('目标地址未解析到可用公网 IP。');
  }
  const payload =
    options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? Buffer.from(options.body, 'utf8')
        : options.body;

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 10_000,
  );
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;

  try {
    return await new Promise<PublicHttpsResult>((resolve, reject) => {
      const headers: Record<string, string | number> = {
        host: url.host,
      };
      for (const [key, value] of Object.entries(options.headers ?? {})) {
        const lower = key.toLowerCase();
        if (lower === 'host' || lower === 'content-length') continue;
        headers[lower] = value;
      }
      if (payload !== undefined) {
        headers['content-length'] = payload.byteLength;
      }
      const req = httpsRequest(
        {
          hostname: target.address,
          servername: url.hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          agent: false,
          method: options.method,
          signal: combinedSignal,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            if (total < 64 * 1024) {
              chunks.push(chunk);
              total += chunk.byteLength;
            }
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
            });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  } finally {
    clearTimeout(timeout);
  }
}
