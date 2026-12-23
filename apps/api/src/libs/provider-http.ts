import type { IncomingMessage } from 'node:http';
import { requestPublicHttpsStream } from './public-https';

// 将校验过的地址直接用于连接，保留域名进行 TLS 证书验证。禁止跟随跳转。
export async function postProviderJson(
  endpoint: string,
  key: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return requestPublicHttpsStream({
    method: 'POST',
    url: endpoint,
    body: JSON.stringify(payload),
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    signal,
  });
}
