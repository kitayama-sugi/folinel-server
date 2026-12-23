import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

type Identity = { id: string; baseUrl: string };
function identity(row: Identity) {
  return Buffer.from(JSON.stringify([row.id, row.baseUrl]));
}

// 保持已有向量密钥的派生参数和存储格式；生成服务使用独立用途标识。
export function providerKeys(
  purpose:
    | 'vector-provider-v1'
    | 'ai-provider-v1'
    | 'ops-alert-v1'
    | 'ops-backup-v1',
  missing: () => Error,
) {
  let cachedSecret: string | undefined;
  let cachedKey: Buffer | undefined;
  function secret() {
    const value = process.env.BETTER_AUTH_SECRET;
    if (!value || value.length < 32) throw missing();
    if (cachedSecret !== value || !cachedKey) {
      cachedKey = Buffer.from(
        hkdfSync('sha256', value, 'folinel', purpose, 32),
      );
      cachedSecret = value;
    }
    return cachedKey;
  }
  function seal(row: Identity, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret(), iv);
    cipher.setAAD(identity(row));
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }
  function open(row: Identity & { encryptedApiKey: string }) {
    const data = Buffer.from(row.encryptedApiKey, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      secret(),
      data.subarray(0, 12),
    );
    decipher.setAAD(identity(row));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
  }
  return { seal, open };
}
