import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import ipaddr from 'ipaddr.js';

// 将校验过的地址直接用于连接，保留域名进行 TLS 证书验证。禁止跟随跳转。
export async function postProviderJson(
  endpoint: string,
  key: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  signal.throwIfAborted();
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('无效的站点地址。');
  const addresses = await lookup(url.hostname, { all: true });
  const target = addresses.find(
    ({ address }) => ipaddr.process(address).range() === 'unicast',
  );
  signal.throwIfAborted();
  if (!target) throw new Error('站点无可用公网地址。');
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: target.address,
        servername: url.hostname,
        port: url.port || 443,
        path: url.pathname,
        agent: false,
        method: 'POST',
        signal,
        headers: {
          host: url.host,
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      resolve,
    );
    req.on('error', reject);
    req.end(body);
  });
}
