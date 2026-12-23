import { postProviderJson } from '../../libs/provider-http';
import { dimensions, VectorError } from './model';

export class VectorUpstreamError extends Error {
  constructor(
    readonly pause: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'VectorUpstreamError';
  }
}

export async function postEmbeddings(
  endpoint: string,
  key: string,
  model: string,
  input: string[],
  signal: AbortSignal,
  onAccepted?: () => void,
): Promise<unknown> {
  const res = await postProviderJson(
    endpoint,
    key,
    { model, input, encoding_format: 'float', dimensions },
    signal,
  );
  try {
    signal.throwIfAborted();
    if (
      res.statusCode === 400 ||
      res.statusCode === 413 ||
      res.statusCode === 422
    )
      throw new VectorError('INVALID_REQUEST');
    if (
      res.statusCode === 401 ||
      res.statusCode === 402 ||
      res.statusCode === 403
    )
      throw new VectorUpstreamError(true, '站点密钥或额度异常。');
    if (res.statusCode !== 200)
      throw new VectorUpstreamError(false, '站点响应失败。');
    onAccepted?.();
    const buffers: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024)
        throw new VectorUpstreamError(false, '站点响应过大。');
      buffers.push(chunk);
    }
    return JSON.parse(Buffer.concat(buffers).toString('utf8'));
  } finally {
    res.destroy();
  }
}
