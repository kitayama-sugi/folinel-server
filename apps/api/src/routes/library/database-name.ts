import { createHash } from 'node:crypto';

// Better Auth 的 ID 区分大小写；路径段只使用固定长度的小写十六进制。
export const syncDatabaseName = (owner: string) =>
  createHash('sha256').update(owner).digest('hex');
