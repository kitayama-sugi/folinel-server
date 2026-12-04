import { sse } from 'elysia';
import PQueue from 'p-queue';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { enforceSessionDevicePolicy } from '../../auth/config';
import {
  SYNC_NOTIFICATION_CHANNEL,
  syncNotificationSignalKey,
} from './channel';
import {
  readOwnSyncNotificationStreamSnapshot,
  type SyncNotificationStreamIdentity,
  type SyncNotificationStreamSnapshot,
  syncNotificationVersionInput,
} from './service';
import type { SyncNotificationSignal } from './stream-runtime';
import {
  createSqliteSyncStreamRuntime,
  type SyncStreamRuntime,
} from './stream-runtime';

type Ready = Extract<SyncNotificationStreamSnapshot, { status: 'ready' }>;
type Failure = 'unauthorized' | 'forbidden' | 'unavailable';
type CloseCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE'
  | 'SYNC_NOTIFICATION_STREAM_CLOSED';
export type SyncNotificationSsePayload = {
  event: 'sync-notification' | 'heartbeat' | 'sync-error';
  id?: string;
  retry?: number;
  data:
    | {
        data:
          | { version: string; changedAt: string | null }
          | Record<string, never>;
      }
    | { error: { code: CloseCode; message: string } };
};
type ManagedRuntime = SyncStreamRuntime & {
  closed: boolean;
  listening: boolean;
  connect?: Promise<void>;
};
type Group = {
  userId: string;
  key: string;
  actors: Set<Actor>;
  policy?: Promise<void>;
};
type Actor = {
  group: Group;
  runtime: ManagedRuntime;
  identity: SyncNotificationStreamIdentity;
  authorization: string;
  expiresAt: number;
  checkedAt: number;
  snapshot: Ready;
  leases: Set<Lease>;
  closed: boolean;
  failure?: Failure;
  work?: Promise<Ready | { status: Failure }>;
};
type Lease = {
  actor: Actor;
  bornAt: number;
  lastPullAt: number;
  first: boolean;
  lastVersion?: bigint;
  dirty: boolean;
  heartbeat: boolean;
  closed: boolean;
  terminal?: CloseCode;
  wake?: () => void;
  signal: AbortSignal;
  onAbort: () => void;
};
type OpenInput = {
  authorization: string;
  signal: AbortSignal;
  afterVersion?: string | undefined;
  lastEventId?: string | undefined;
};
type OpenResult =
  | { status: 'opened'; stream: ReadableStream<SyncNotificationSsePayload> }
  | { status: Failure | 'invalid' | 'ahead' | 'aborted' }
  | { status: 'limited'; retryAfter: number };
const closeMessages: Record<CloseCode, string> = {
  UNAUTHORIZED: '当前会话已失效，请重新登录。',
  FORBIDDEN: '当前账号不能继续接收同步通知。',
  SYNC_NOTIFICATION_STREAM_UNAVAILABLE: '同步通知暂时不可用，请稍后重新连接。',
  SYNC_NOTIFICATION_STREAM_CLOSED: '同步通知连接已结束，请重新连接。',
};
const failureCode = (status: Failure): CloseCode =>
  status === 'unauthorized'
    ? 'UNAUTHORIZED'
    : status === 'forbidden'
      ? 'FORBIDDEN'
      : 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE';

export function createSyncNotificationStreamHub(
  makeRuntime: () => SyncStreamRuntime = createSqliteSyncStreamRuntime,
) {
  const maxConnections = Number(process.env.SYNC_STREAM_MAX_CONNECTIONS ?? 256);
  if (
    !Number.isInteger(maxConnections) ||
    maxConnections < 1 ||
    maxConnections > 4096
  )
    throw new Error('SYNC_STREAM_MAX_CONNECTIONS 必须为 1 至 4096 的整数。');
  const groups = new Map<string, Group>();
  const channels = new Map<string, Group>();
  const leases = new Set<Lease>();
  const dirtyGroups = new Set<Group>();
  // 通知复核不能一次占满共用 SQLite 的 32 个等待位；为业务事务保留余量。
  const queries = new PQueue({ concurrency: 4 });
  const deviceLimit = new RateLimiterMemory({
    keyPrefix: 'sync-stream-device',
    points: 6,
    duration: 60,
  });
  const accountLimit = new RateLimiterMemory({
    keyPrefix: 'sync-stream-account',
    points: 30,
    duration: 60,
  });
  let runtime: ManagedRuntime | undefined;
  let closing: Promise<void> | undefined;
  let closingFailed = false;
  let stopped = false;
  let opening = 0;
  let running = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastHeartbeat = Date.now();
  const wake = (lease: Lease) => {
    const resume = lease.wake;
    delete lease.wake;
    resume?.();
  };
  function mark(lease: Lease) {
    if (!lease.closed) {
      lease.dirty = true;
      wake(lease);
    }
  }
  function endRuntime(value: ManagedRuntime) {
    if (value.closed) return;
    value.closed = true;
    if (runtime === value) runtime = undefined;
    const pending = Promise.resolve().then(() => value.close());
    closing = pending;
    pending
      .catch(() => {
        closingFailed = true;
      })
      .finally(() => {
        if (closing === pending) closing = undefined;
      });
  }
  function idle() {
    if (leases.size || opening || running) return;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
    dirtyGroups.clear();
    if (runtime) endRuntime(runtime);
  }
  function closeLease(lease: Lease, code?: CloseCode) {
    if (lease.closed) {
      if (!code) delete lease.terminal;
      wake(lease);
      return;
    }
    lease.closed = true;
    if (code) lease.terminal = code;
    else delete lease.terminal;
    lease.dirty = false;
    lease.heartbeat = false;
    lease.signal.removeEventListener('abort', lease.onAbort);
    leases.delete(lease);
    lease.actor.leases.delete(lease);
    const actor = lease.actor;
    if (!actor.leases.size) {
      actor.closed = true;
      actor.authorization = '';
      actor.failure =
        code === 'FORBIDDEN'
          ? 'forbidden'
          : code === 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE' ||
              code === 'SYNC_NOTIFICATION_STREAM_CLOSED'
            ? 'unavailable'
            : 'unauthorized';
      actor.group.actors.delete(actor);
      if (!actor.group.actors.size) {
        groups.delete(actor.group.userId);
        channels.delete(actor.group.key);
        dirtyGroups.delete(actor.group);
      }
    }
    wake(lease);
    idle();
  }
  function closeActor(actor: Actor, status: Failure) {
    actor.failure = status;
    for (const lease of actor.leases) closeLease(lease, failureCode(status));
  }
  function fail(value: ManagedRuntime) {
    if (value.closed || value !== runtime) return;
    for (const lease of leases)
      closeLease(lease, 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE');
    endRuntime(value);
  }
  async function operation<T>(
    action: () => Promise<T>,
    available: () => boolean,
  ) {
    running++;
    try {
      return await queries.add(() => {
        // 排队期间取消／停服的任务不再读取数据库，也不能复活旧租约。
        if (stopped || !available()) throw new Error('同步通知查询已取消。');
        return action();
      });
    } finally {
      running--;
      idle();
    }
  }
  async function getRuntime() {
    if (closing) await closing.catch(() => {});
    if (stopped || closingFailed) throw new Error('同步通知服务已停止。');
    if (runtime && !runtime.closed) return runtime;
    const value: ManagedRuntime = {
      ...makeRuntime(),
      closed: false,
      listening: false,
    };
    runtime = value;
    value.listener.on('error', () => fail(value));
    value.listener.on('end', () => fail(value));
    value.listener.on('notification', (message: SyncNotificationSignal) => {
      if (
        value.closed ||
        value !== runtime ||
        message.channel !== SYNC_NOTIFICATION_CHANNEL ||
        !/^[a-f0-9]{64}$/.test(message.payload ?? '')
      )
        return;
      const group = channels.get(message.payload ?? '');
      if (!group) return;
      dirtyGroups.add(group);
      // 一轮只唤醒一次，payload 不作版本／身份；下游读取仍从数据库认证与取最新值。
      if (!notifyTimer)
        notifyTimer = setTimeout(() => {
          notifyTimer = undefined;
          for (const current of dirtyGroups)
            for (const actor of current.actors)
              for (const lease of actor.leases) mark(lease);
          dirtyGroups.clear();
        }, 50);
    });
    return value;
  }
  async function listen(value: ManagedRuntime) {
    value.connect ??= (async () => {
      await value.listener.connect();
      await value.listener.subscribe();
      if (value.closed || value !== runtime || stopped)
        throw new Error('同步通知监听已停止。');
      value.listening = true;
    })();
    await value.connect;
  }
  async function policy(group: Group) {
    if (group.policy) return group.policy;
    const work = (async () => {
      for (const actor of [...group.actors]) {
        if (actor.closed) continue;
        const checked = await operation(
          () =>
            enforceSessionDevicePolicy(
              new Headers({ authorization: actor.authorization }),
              actor.runtime.database,
            ),
          () => !actor.closed && !actor.runtime.closed,
        );
        if (!checked.checked || !checked.valid)
          closeActor(actor, 'unauthorized');
        else return;
      }
    })();
    group.policy = work;
    try {
      await work;
    } finally {
      if (group.policy === work) delete group.policy;
    }
  }
  function validSnapshot(value: Ready) {
    if (
      !syncNotificationVersionInput.safeParse(value.data.version).success ||
      !Number.isFinite(value.expiresAt)
    )
      throw new Error('同步通知快照格式异常。');
    if ((value.data.version === '0') !== (value.data.changedAt === null))
      throw new Error('同步通知初始状态异常。');
  }
  async function checkActor(
    actor: Actor,
  ): Promise<Ready | { status: Failure }> {
    if (actor.closed) return { status: actor.failure ?? 'unauthorized' };
    if (actor.work) return actor.work;
    const work = (async (): Promise<Ready | { status: Failure }> => {
      try {
        await policy(actor.group);
        if (actor.closed || actor.runtime.closed)
          return { status: actor.failure ?? 'unavailable' };
        const result = await operation(
          () =>
            readOwnSyncNotificationStreamSnapshot(
              { authorization: actor.authorization, identity: actor.identity },
              actor.runtime.database,
            ),
          () => !actor.closed && !actor.runtime.closed,
        );
        if (result.status !== 'ready') {
          closeActor(actor, result.status);
          return result;
        }
        validSnapshot(result);
        if (
          result.identity.userId !== actor.identity.userId ||
          result.identity.sessionId !== actor.identity.sessionId ||
          result.identity.deviceId !== actor.identity.deviceId ||
          result.expiresAt <= Date.now()
        ) {
          closeActor(actor, 'unauthorized');
          return { status: 'unauthorized' };
        }
        if (BigInt(result.data.version) < BigInt(actor.snapshot.data.version))
          throw new Error('同步通知状态发生回退。');
        const changed = result.data.version !== actor.snapshot.data.version;
        actor.checkedAt = Date.now();
        actor.snapshot = result;
        actor.expiresAt = result.expiresAt;
        if (changed) for (const lease of actor.leases) mark(lease);
        return result;
      } catch {
        closeActor(actor, 'unavailable');
        return { status: 'unavailable' };
      }
    })();
    actor.work = work;
    try {
      return await work;
    } finally {
      if (actor.work === work) delete actor.work;
      idle();
    }
  }
  async function refresh() {
    const actors = [...groups.values()].flatMap((group) => [...group.actors]);
    await Promise.all(actors.map(checkActor));
  }
  function expired(lease: Lease, now = Date.now()) {
    if (now >= lease.actor.expiresAt) closeLease(lease, 'UNAUTHORIZED');
    else if (
      now - lease.bornAt >= 1_800_000 ||
      now - lease.lastPullAt >= 30_000
    )
      closeLease(lease, 'SYNC_NOTIFICATION_STREAM_CLOSED');
    return lease.closed;
  }
  function pulse() {
    const now = Date.now();
    const heartbeat = now - lastHeartbeat >= 5_000;
    if (heartbeat) lastHeartbeat = now;
    for (const lease of leases)
      if (!expired(lease, now) && heartbeat) {
        lease.heartbeat = true;
        wake(lease);
      }
    // 按每个会话最后一次成功复核的时间轮转，避免全员每十秒一起占用查询队列。
    // 业务信号也会实时复核；到期检查仍在每次发送前执行。
    for (const group of groups.values())
      for (const actor of group.actors)
        if (!actor.work && now - actor.checkedAt >= 10_000)
          void checkActor(actor);
    idle();
  }
  function source(lease: Lease) {
    let cancelled = false;
    return new ReadableStream<SyncNotificationSsePayload>(
      {
        async pull(controller) {
          lease.lastPullAt = Date.now();
          while (true) {
            if (cancelled) return;
            expired(lease);
            if (lease.closed) {
              if (lease.terminal) {
                const code = lease.terminal;
                delete lease.terminal;
                controller.enqueue(
                  sse({
                    event: 'sync-error',
                    data: { error: { code, message: closeMessages[code] } },
                  }),
                );
              }
              controller.close();
              return;
            }
            if (lease.first || lease.dirty) {
              lease.dirty = false;
              const checked = await checkActor(lease.actor);
              if (lease.closed || checked.status !== 'ready') continue;
              if (expired(lease)) continue;
              const version = BigInt(checked.data.version);
              if (
                lease.first ||
                lease.lastVersion === undefined ||
                version > lease.lastVersion
              ) {
                const initial = lease.first;
                lease.first = false;
                lease.lastVersion = version;
                controller.enqueue(
                  sse({
                    event: 'sync-notification',
                    id: checked.data.version,
                    ...(initial ? { retry: 3000 } : {}),
                    data: {
                      data: {
                        version: checked.data.version,
                        changedAt: checked.data.changedAt,
                      },
                    },
                  }),
                );
                return;
              }
            }
            if (lease.heartbeat) {
              lease.heartbeat = false;
              controller.enqueue(
                sse({ event: 'heartbeat', data: { data: {} } }),
              );
              return;
            }
            // SQL 读取期间也可能收到下一次唤醒，不能带着已置位的标记进入睡眠。
            if (lease.dirty || lease.closed) continue;
            await new Promise<void>((resolve) => {
              lease.wake = resolve;
            });
          }
        },
        cancel() {
          cancelled = true;
          closeLease(lease);
        },
      },
      { highWaterMark: 0 },
    );
  }
  async function open(input: OpenInput): Promise<OpenResult> {
    const query =
      input.afterVersion === undefined
        ? undefined
        : syncNotificationVersionInput.safeParse(input.afterVersion);
    const header =
      input.lastEventId === undefined
        ? undefined
        : syncNotificationVersionInput.safeParse(input.lastEventId);
    if ((query && !query.success) || (header && !header.success))
      return { status: 'invalid' };
    if (!/^Bearer \S+$/i.test(input.authorization))
      return { status: 'unauthorized' };
    if (input.signal.aborted) return { status: 'aborted' };
    if (stopped || closingFailed) return { status: 'unavailable' };
    if (opening + leases.size >= maxConnections)
      return { status: 'limited', retryAfter: 10 };
    const position = BigInt(input.afterVersion ?? input.lastEventId ?? '0');
    opening++;
    let lease: Lease | undefined;
    try {
      const current = await getRuntime();
      const initial = await operation(
        () =>
          readOwnSyncNotificationStreamSnapshot(
            { authorization: input.authorization },
            current.database,
          ),
        () => !input.signal.aborted && !current.closed,
      );
      if (input.signal.aborted) return { status: 'aborted' };
      if (stopped || current.closed) return { status: 'unavailable' };
      if (initial.status !== 'ready') return initial;
      validSnapshot(initial);
      if (position > BigInt(initial.data.version)) return { status: 'ahead' };
      await deviceLimit.consume(
        `${initial.identity.userId}:${initial.identity.deviceId}`,
      );
      await accountLimit.consume(initial.identity.userId);
      if (input.signal.aborted) return { status: 'aborted' };
      if (stopped || current.closed) return { status: 'unavailable' };
      let group = groups.get(initial.identity.userId);
      const deviceCount = [...leases].filter(
        (value) =>
          value.actor.identity.userId === initial.identity.userId &&
          value.actor.identity.deviceId === initial.identity.deviceId,
      ).length;
      const accountCount = group
        ? [...group.actors].reduce(
            (total, actor) => total + actor.leases.size,
            0,
          )
        : 0;
      if (
        deviceCount >= 2 ||
        accountCount >= 16 ||
        leases.size >= maxConnections
      )
        return { status: 'limited', retryAfter: 10 };
      if (!group) {
        group = {
          userId: initial.identity.userId,
          key: syncNotificationSignalKey(initial.identity.userId),
          actors: new Set(),
        };
        groups.set(group.userId, group);
        channels.set(group.key, group);
      }
      let actor = [...group.actors].find(
        (value) =>
          value.authorization === input.authorization &&
          value.identity.sessionId === initial.identity.sessionId &&
          value.identity.deviceId === initial.identity.deviceId &&
          !value.closed,
      );
      if (!actor) {
        actor = {
          group,
          runtime: current,
          identity: initial.identity,
          authorization: input.authorization,
          expiresAt: initial.expiresAt,
          checkedAt: Date.now(),
          snapshot: initial,
          leases: new Set(),
          closed: false,
        };
        group.actors.add(actor);
      }
      lease = {
        actor,
        bornAt: Date.now(),
        lastPullAt: Date.now(),
        first: true,
        dirty: true,
        heartbeat: false,
        closed: false,
        signal: input.signal,
        onAbort: () => {},
      };
      const allocated = lease;
      allocated.onAbort = () => closeLease(allocated);
      input.signal.addEventListener('abort', allocated.onAbort, { once: true });
      actor.leases.add(allocated);
      leases.add(allocated);
      if (input.signal.aborted) {
        closeLease(allocated);
        return { status: 'aborted' };
      }
      await listen(current);
      // 进程内订阅已建立后再读新快照；期间到期／撤销不能得到迟到的 200 初始信号。
      if (actor.work) await actor.work;
      const ready = await checkActor(actor);
      if (input.signal.aborted) {
        closeLease(allocated);
        return { status: 'aborted' };
      }
      if (ready.status !== 'ready') return ready;
      if (allocated.closed || current.closed || stopped)
        return { status: 'unavailable' };
      if (position > BigInt(ready.data.version)) {
        closeLease(allocated);
        return { status: 'ahead' };
      }
      timer ??= setInterval(pulse, 1_000);
      return { status: 'opened', stream: source(allocated) };
    } catch (error) {
      if (lease) closeLease(lease, 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE');
      if (input.signal.aborted) return { status: 'aborted' };
      if (error instanceof RateLimiterRes)
        return {
          status: 'limited',
          retryAfter: Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
        };
      return { status: 'unavailable' };
    } finally {
      opening--;
      idle();
    }
  }
  async function stop() {
    stopped = true;
    for (const lease of leases)
      closeLease(lease, 'SYNC_NOTIFICATION_STREAM_CLOSED');
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
    if (runtime) endRuntime(runtime);
    if (closing)
      await closing.catch(() => {
        closingFailed = true;
      });
    if (closingFailed) throw new Error('同步通知共享资源关闭失败。');
  }
  function stats() {
    return {
      connections: leases.size,
      actors: [...groups.values()].reduce(
        (total, group) => total + group.actors.size,
        0,
      ),
      users: groups.size,
      opening,
      listenerConnections: runtime?.listening && !runtime.closed ? 1 : 0,
      queryPoolConnections: runtime?.queryConnectionCount() ?? 0,
      pendingSignals: [...leases].filter((lease) => lease.dirty).length,
    };
  }
  return { open, refresh, stop, stats };
}
export type SyncNotificationStreamHub = ReturnType<
  typeof createSyncNotificationStreamHub
>;
