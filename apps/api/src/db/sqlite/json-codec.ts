import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { customType } from 'drizzle-orm/sqlite-core';

export type JsonStorage = string | ArrayBuffer | Uint8Array;

// 小对象保留 TEXT；较大内容只有在压缩后更小时才写 BLOB。
export function encodeJson(value: unknown): string | Buffer {
  const json = JSON.stringify(value);
  const raw = Buffer.from(json);
  if (raw.length < 128) return json;
  const compressed = zstdCompressSync(raw, {
    params: {
      [constants.ZSTD_c_compressionLevel]: 3,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });
  return compressed.length < raw.length ? compressed : json;
}

export function decodeJson<T>(data: JsonStorage): T {
  if (typeof data === 'string') return JSON.parse(data) as T;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8')) as T;
}

export function compressedJson<T>() {
  return customType<{ data: T; driverData: string | Buffer | ArrayBuffer }>({
    dataType: () => 'text',
    toDriver: encodeJson,
    fromDriver: (value) => decodeJson<T>(value),
  });
}
