import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import ipaddr from 'ipaddr.js';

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
  maxResponseBytes?: number | undefined;
};

/**
 * 解析并校验公网 unicast HTTPS 目标，防止 SSRF 访问内网/回环/链路本地地址。
 */
export async function resolvePublicHttpsTarget(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<{ url: URL; address: string }> {
  signal?.throwIfAborted();
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('仅允许使用无凭据的 HTTPS 地址。');
  }
  const addresses = await lookup(url.hostname, { all: true });
  signal?.throwIfAborted();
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
  return { url, address: target.address };
}

/**
 * 直连已校验的公网 IP 并保留原域名 SNI，禁止跳转，返回原始 IncomingMessage（供流式消费）。
 */
export async function requestPublicHttpsStream(
  options: Omit<PublicHttpsOptions, 'timeoutMs' | 'maxResponseBytes'>,
): Promise<IncomingMessage> {
  const { url, address } = await resolvePublicHttpsTarget(
    options.url,
    options.signal,
  );
  const payload =
    options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? Buffer.from(options.body, 'utf8')
        : options.body;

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

  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: address,
        servername: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        agent: false,
        method: options.method,
        ...(options.signal ? { signal: options.signal } : {}),
        headers,
      },
      resolve,
    );
    req.on('error', reject);
    if (payload !== undefined) req.end(payload);
    else req.end();
  });
}

/**
 * 仅允许 HTTPS 公网 unicast 地址的出站缓冲请求：解析 DNS 后校验地址段并直连，保留 TLS SNI，禁止跳转。
 */
export async function sendPublicHttpsRequest(
  options: PublicHttpsOptions,
): Promise<PublicHttpsResult> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 10_000,
  );
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const maxBytes = options.maxResponseBytes ?? 64 * 1024;

  try {
    const res = await requestPublicHttpsStream({
      method: options.method,
      url: options.url,
      headers: options.headers,
      body: options.body,
      signal: combinedSignal,
    });
    return await new Promise<PublicHttpsResult>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (total < maxBytes) {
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
    });
  } finally {
    clearTimeout(timeout);
  }
}
