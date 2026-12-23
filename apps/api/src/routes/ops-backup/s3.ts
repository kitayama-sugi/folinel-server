import { createHash, createHmac } from 'node:crypto';
import {
  type PublicHttpsOptions,
  type PublicHttpsResult,
  sendPublicHttpsRequest,
} from '../../libs/ops-runtime';
import { BackupError } from './model';

export type S3Transport = (
  options: PublicHttpsOptions,
) => Promise<PublicHttpsResult>;

export type S3ConnectionParams = {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
};

function uriEncode(value: string, encodeSlash = true): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (c) => {
      return `%${c.charCodeAt(0).toString(16).toUpperCase()}`;
    })
    .replace(/%2F/g, encodeSlash ? '%2F' : '/');
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = 's3',
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // 2026-12-23T01:02:03.456Z
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${timeStamp}Z`,
  };
}

/**
 * 构造带 AWS Signature Version 4 的 S3 请求，支持 Path-Style 与 Virtual-Hosted-Style。
 */
export function buildSignedS3Request(input: {
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE';
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  key?: string;
  queryParams?: Record<string, string>;
  body?: Buffer;
  now?: Date;
}): { url: string; headers: Record<string, string> } {
  const now = input.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);

  const parsed = new URL(input.endpoint.replace(/\/+$/, ''));
  const baseHost = parsed.host;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const cleanKey = (input.key ?? '').replace(/^\/+/, '');

  let host: string;
  let rawPath: string;
  if (input.forcePathStyle) {
    host = baseHost;
    rawPath = `${basePath}/${input.bucket}${cleanKey ? `/${cleanKey}` : ''}`;
  } else {
    host = `${input.bucket}.${baseHost}`;
    rawPath = cleanKey ? `${basePath}/${cleanKey}` : `${basePath}/`;
  }

  let canonicalUri = uriEncode(rawPath, false);
  if (!canonicalUri.startsWith('/')) {
    canonicalUri = `/${canonicalUri}`;
  }

  const queryEntries = Object.entries(input.queryParams ?? {}).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  );
  const canonicalQueryString = queryEntries
    .map(([k, v]) => `${uriEncode(k, true)}=${uriEncode(v, true)}`)
    .join('&');

  const payload = input.body ?? Buffer.alloc(0);
  const payloadHash = sha256Hex(payload);

  const signHeaders: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const signedHeaderKeys = Object.keys(signHeaders).sort();
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${(signHeaders[k] ?? '').trim()}\n`)
    .join('');
  const signedHeaders = signedHeaderKeys.join(';');

  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(
    input.secretAccessKey,
    dateStamp,
    input.region,
    's3',
  );
  const signature = createHmac('sha256', signingKey)
    .update(stringToSign, 'utf8')
    .digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${parsed.protocol}//${host}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  return {
    url,
    headers: {
      Host: host,
      'X-Amz-Date': amzDate,
      'X-Amz-Content-Sha256': payloadHash,
      Authorization: authorization,
    },
  };
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return match?.[1]?.trim() ?? null;
}

export async function testS3StorageConnection(
  params: S3ConnectionParams,
  options?: {
    transport?: S3Transport;
    signal?: AbortSignal;
  },
): Promise<{ latencyMs: number; sampleObjectCount: number }> {
  const transport = options?.transport ?? sendPublicHttpsRequest;
  const queryParams: Record<string, string> = {
    'list-type': '2',
    'max-keys': '1',
  };
  const normalizedPrefix = params.prefix.trim().replace(/^\/+/, '');
  if (normalizedPrefix) {
    queryParams.prefix = normalizedPrefix.endsWith('/')
      ? normalizedPrefix
      : `${normalizedPrefix}/`;
  }

  const { url, headers } = buildSignedS3Request({
    method: 'GET',
    endpoint: params.endpoint,
    region: params.region,
    bucket: params.bucket,
    accessKeyId: params.accessKeyId,
    secretAccessKey: params.secretAccessKey,
    forcePathStyle: params.forcePathStyle,
    queryParams,
  });

  const startedAt = Date.now();
  let res: PublicHttpsResult;
  try {
    res = await transport({
      method: 'GET',
      url,
      headers,
      timeoutMs: 12_000,
      signal: options?.signal,
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message.slice(0, 120) : '网络错误';
    throw new BackupError(
      'BACKUP_CONNECTION_FAILED',
      `对象存储连接失败：${reason}`,
    );
  }
  const latencyMs = Math.max(0, Date.now() - startedAt);

  if (res.status < 200 || res.status >= 300) {
    const s3Code = extractXmlTag(res.body, 'Code');
    const detail = s3Code
      ? `对象存储返回 HTTP ${res.status}（${s3Code.slice(0, 48)}）。`
      : `对象存储返回 HTTP ${res.status}。`;
    throw new BackupError('BACKUP_CONNECTION_FAILED', detail);
  }

  const keyCountText = extractXmlTag(res.body, 'KeyCount');
  const parsedCount = keyCountText ? Number.parseInt(keyCountText, 10) : 0;
  const sampleObjectCount =
    Number.isFinite(parsedCount) && parsedCount >= 0
      ? parsedCount
      : (res.body.match(/<Contents>/gi)?.length ?? 0);

  return { latencyMs, sampleObjectCount };
}
