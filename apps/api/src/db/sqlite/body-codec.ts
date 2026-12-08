import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { customType } from 'drizzle-orm/sqlite-core';
import type { Body } from '../../routes/library/model';

// SQLite 的 TEXT 亲和性允许 BLOB。保留现有列和迁移，读取已有 JSON，
// 新写入统一使用带校验和的 Zstd frame；HTTP 和客户端的正文结构不变。
export function encodeBody(body: Body): Buffer {
  return zstdCompressSync(Buffer.from(JSON.stringify(body)), {
    params: {
      [constants.ZSTD_c_compressionLevel]: 3,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  });
}

export function decodeBody(data: string | ArrayBuffer | Uint8Array): Body {
  if (typeof data === 'string') return JSON.parse(data) as Body;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8')) as Body;
}

export const compressedBody = customType<{
  data: Body;
  driverData: string | Buffer | ArrayBuffer;
}>({
  dataType: () => 'text',
  toDriver: encodeBody,
  fromDriver: decodeBody,
});
