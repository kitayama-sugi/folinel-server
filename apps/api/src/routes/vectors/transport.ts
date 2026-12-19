import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import ipaddr from 'ipaddr.js';
import { VectorError } from './model';

// 将校验过的地址直接用于连接，保留域名进行 TLS 证书验证。禁止跟随跳转。
export async function postEmbeddings(
  endpoint: string,
  key: string,
  model: string,
  input: string[],
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL(endpoint);
  const addresses = await lookup(url.hostname, { all: true });
  const target = addresses.find(
    ({ address }) => ipaddr.process(address).range() === 'unicast',
  );
  signal.throwIfAborted();
  if (!target) throw new Error('站点无可用公网地址。');
  const body = JSON.stringify({ model, input, encoding_format: 'float' });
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
      async (res) => {
        if (
          res.statusCode === 400 ||
          res.statusCode === 413 ||
          res.statusCode === 422
        ) {
          res.destroy();
          reject(new VectorError('INVALID_REQUEST'));
          return;
        }
        try {
          if (res.statusCode !== 200) throw new Error('站点响应失败。');
          const buffers: Buffer[] = [];
          let size = 0;
          for await (const chunk of res) {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) throw new Error('站点响应过大。');
            buffers.push(chunk);
          }
          resolve(JSON.parse(Buffer.concat(buffers).toString('utf8')));
        } catch {
          res.destroy();
          reject(new Error('站点未返回有效结果。'));
        }
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
