import { customType } from 'drizzle-orm/sqlite-core';

// 保留业务层的十六进制摘要比较，磁盘上使用 SHA-256 原始 32 字节。
export function encodeDigest(value: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('无效的 SHA-256 摘要。');
  return Buffer.from(value, 'hex');
}

export function decodeDigest(value: string | ArrayBuffer | Uint8Array): string {
  if (typeof value === 'string') {
    encodeDigest(value);
    return value;
  }
  const bytes = Buffer.from(
    value instanceof ArrayBuffer ? new Uint8Array(value) : value,
  );
  if (bytes.length !== 32) throw new Error('无效的 SHA-256 摘要。');
  return bytes.toString('hex');
}

export const compactDigest = customType<{
  data: string;
  driverData: string | Buffer | ArrayBuffer;
}>({
  dataType: () => 'text',
  toDriver: encodeDigest,
  fromDriver: decodeDigest,
});
