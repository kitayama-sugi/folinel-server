import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export {
  type PublicHttpsOptions,
  type PublicHttpsResult,
  sendPublicHttpsRequest,
} from './public-https';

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
