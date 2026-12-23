import { syncOwner } from './access';
import { LibraryError } from './errors';

const extensionPath = '/api/v1/account/library/crdt/extension';
const bodyPath = '/api/v1/account/library/crdt/body/get';
const protocolHeader = 'x-folinel-sync-version';
const protocolVersion = '1';
const maxArticles = 500;
const maxBodyBytes = 1_000_000;
const maxTotalBytes = 8_000_000;
const timeoutMs = 10_000;
const bodyReadConcurrency = 4;
type Fetcher = (input: URL, init?: RequestInit) => Promise<Response>;
type Send = (
  path: string,
  body: unknown,
  maxBytes: number,
) => Promise<Record<string, unknown>>;
type ReadOptions = {
  fetcher?: Fetcher;
  signal?: AbortSignal;
  skipOwnerCheck?: boolean;
};
export type CrdtArticleSource = { id: string; title: string; bodyKey: string };
type Article = CrdtArticleSource & { sourceVersion: string; body: string };

function endpoint() {
  const raw = process.env.CRDT_LOOPBACK_URL ?? 'http://127.0.0.1:8790';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('CRDT bridge endpoint invalid');
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('CRDT bridge endpoint invalid');
  return url;
}

async function jsonResponse(response: Response, maxBytes: number) {
  const length = response.headers.get('content-length');
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new LibraryError(
      response.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
    );
  }
  if (!response.body) throw new Error('CRDT response empty');
  if (
    !response.ok ||
    response.redirected ||
    (length && (!/^\d+$/.test(length) || Number(length) > maxBytes))
  ) {
    await response.body.cancel();
    throw new Error('CRDT response rejected');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('CRDT response too large');
    }
    chunks.push(value);
  }
  return objectValue(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

function objectValue(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('CRDT response malformed');
  return value as Record<string, unknown>;
}
function stringValue(value: unknown, max: number, required = false) {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    (required && !value.length)
  )
    throw new Error('CRDT response malformed');
  return value;
}

async function withReader<T>(
  authorization: string,
  options: ReadOptions,
  read: (send: Send) => Promise<T>,
) {
  if (!options.skipOwnerCheck) await syncOwner(authorization);
  const base = endpoint();
  const fetcher = options.fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  try {
    const result = await read(async (path, body, maxBytes) => {
      signal.throwIfAborted();
      const response = await fetcher(new URL(path, base), {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization,
          'content-type': 'application/json',
          [protocolHeader]: protocolVersion,
        },
        body: JSON.stringify(body),
      });
      return jsonResponse(response, maxBytes);
    });
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (error instanceof LibraryError) throw error;
    throw new Error('CRDT bridge read failed');
  } finally {
    clearTimeout(timer);
  }
}

async function readSnapshot(send: Send) {
  const projection = await send(extensionPath, {}, maxTotalBytes);
  const version = stringValue(projection.version, 4096, true);
  if (
    !Array.isArray(projection.articles) ||
    projection.articles.length > maxArticles
  )
    throw new Error('CRDT response malformed');
  const seen = new Set<string>();
  const articles = projection.articles.map((raw) => {
    const item = objectValue(raw);
    const entry = objectValue(item.entry);
    const content = objectValue(item.content);
    const id = stringValue(entry.id, 256, true);
    if (seen.has(id)) throw new Error('CRDT response malformed');
    seen.add(id);
    return {
      id,
      title: stringValue(entry.title, 4096),
      bodyKey: stringValue(content.body_key, 256, true),
    };
  });
  return { version, articles };
}

async function readBodies(send: Send, sources: readonly CrdtArticleSource[]) {
  const uniqueKeys = [...new Set(sources.map(({ bodyKey }) => bodyKey))];
  const bodies = new Map<string, string>();
  if (!uniqueKeys.length) return bodies;
  let total = 0;
  let cursor = 0;
  const workerCount = Math.min(bodyReadConcurrency, uniqueKeys.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniqueKeys.length) {
        const bodyKey = uniqueKeys[cursor++];
        if (!bodyKey) break;
        // JSON 转义可将单字节展开为六字节；解码后的正文仍受原预算约束。
        const response = await send(
          bodyPath,
          { key: bodyKey },
          maxBodyBytes * 6 + 4096,
        );
        if (response.key !== bodyKey) throw new Error('CRDT body key mismatch');
        const body = stringValue(response.markdown, maxBodyBytes);
        const bytes = Buffer.byteLength(body, 'utf8');
        total += bytes;
        if (bytes > maxBodyBytes || total > maxTotalBytes)
          throw new Error('CRDT response too large');
        bodies.set(bodyKey, body);
      }
    }),
  );
  return bodies;
}

/** 元数据不含正文；正文读取只接收同一本人投影验证过的来源。 */
export function readCrdtArticleSnapshot(
  authorization: string,
  options: ReadOptions = {},
) {
  return withReader(authorization, options, readSnapshot);
}
export function readCrdtArticleBodies(
  authorization: string,
  sources: readonly CrdtArticleSource[],
  options: ReadOptions = {},
) {
  return withReader(authorization, options, (send) =>
    readBodies(send, sources),
  );
}
export function isCrdtArticleSnapshotCurrent(
  authorization: string,
  version: string,
  options: ReadOptions = {},
) {
  return withReader(authorization, options, async (send) => {
    const projection = await send(extensionPath, { version }, maxTotalBytes);
    return stringValue(projection.version, 4096, true) === version;
  });
}

/** 仅对已同步正文；Extension 与正文不是原子快照，写入前须单独复核版本。 */
export function readCrdtArticles(
  authorization: string,
  options: ReadOptions & {
    select?: (
      articles: readonly Readonly<Pick<Article, 'id' | 'title'>>[],
    ) => readonly string[];
  } = {},
): Promise<{ version: string; articles: Article[] }> {
  return withReader(authorization, options, async (send) => {
    const { version, articles } = await readSnapshot(send);
    const ids = options.select?.(
      articles.map(({ id, title }) => ({ id, title })),
    );
    const selected = ids
      ? articles.filter((article) => ids.includes(article.id))
      : articles;
    const bodies = await readBodies(send, selected);
    return {
      version,
      articles: selected.map((article) => {
        const body = bodies.get(article.bodyKey);
        if (body === undefined) throw new Error('CRDT body missing');
        return { ...article, sourceVersion: version, body };
      }),
    };
  });
}
