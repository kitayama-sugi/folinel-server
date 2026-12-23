import { postProviderJson } from '../../libs/provider-http';
import { VectorError } from './model';

export async function postEmbeddings(
  endpoint: string,
  key: string,
  model: string,
  input: string[],
  signal: AbortSignal,
): Promise<unknown> {
  const res = await postProviderJson(
    endpoint,
    key,
    { model, input, encoding_format: 'float' },
    signal,
  );
  try {
    if (
      res.statusCode === 400 ||
      res.statusCode === 413 ||
      res.statusCode === 422
    )
      throw new VectorError('INVALID_REQUEST');
    if (res.statusCode !== 200) throw new Error('站点响应失败。');
    const buffers: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error('站点响应过大。');
      buffers.push(chunk);
    }
    return JSON.parse(Buffer.concat(buffers).toString('utf8'));
  } finally {
    res.destroy();
  }
}
