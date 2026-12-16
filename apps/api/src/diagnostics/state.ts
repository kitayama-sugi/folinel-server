// 单进程部署。重启后只展示基础状态，所有主动检测须重新开启。
const streams = new Map<
  string,
  { ip: string; send: (id: string) => void; close: () => void }
>();
let page = true;
let until = 0;
let sse = false;
let timer: NodeJS.Timeout | undefined;
const maxStreams = 24;
export function configuration() {
  const enabled = page && until > Date.now();
  return {
    page,
    enabled,
    sse: enabled && sse,
    activeUntil: enabled ? new Date(until).toISOString() : null,
  };
}
export function settings() {
  return { ...configuration(), activeStreams: streams.size, maxStreams };
}
export function configure(options: {
  page: boolean;
  enabled: boolean;
  sse: boolean;
  durationMinutes: number;
}) {
  clearTimeout(timer);
  page = options.page;
  until =
    page && options.enabled ? Date.now() + options.durationMinutes * 60000 : 0;
  sse = options.sse;
  if (until)
    timer = setTimeout(
      () => configure({ ...options, enabled: false }),
      options.durationMinutes * 60000,
    ).unref();
  if (!configuration().sse)
    for (const stream of streams.values()) stream.close();
  return settings();
}
export function notify(key: string, id: string) {
  const stream = streams.get(key);
  if (!configuration().sse || !stream) return false;
  stream.send(id);
  return true;
}
export function openStream(request: Request, ip: string) {
  if (
    streams.size >= maxStreams ||
    [...streams.values()].filter((s) => s.ip === ip).length >= 2
  )
    return new Response(null, { status: 429 });
  const key = crypto.randomUUID();
  const encoder = new TextEncoder();
  let close: () => void;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      function write(frame: string) {
        if ((controller.desiredSize ?? 0) <= 0 || !configuration().sse) {
          close();
          return;
        }
        controller.enqueue(encoder.encode(frame));
      }
      const heartbeat = setInterval(() => write(': keepalive\n\n'), 25000);
      const lifetime = setTimeout(() => close(), 7200000);
      close = () => {
        if (!streams.delete(key)) return;
        clearInterval(heartbeat);
        clearTimeout(lifetime);
        request.signal.removeEventListener('abort', close);
        if (!cancelled && controller.desiredSize !== null) controller.close();
      };
      streams.set(key, {
        ip,
        close,
        send: (id) => write(`event: probe\ndata: ${id}\n\n`),
      });
      request.signal.addEventListener('abort', close, { once: true });
      if (request.signal.aborted) close();
      else write(`event: connected\ndata: ${key}\n\n`);
    },
    cancel() {
      cancelled = true;
      close();
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store, no-transform',
    },
  });
}
