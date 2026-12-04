import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authConfig from '../src/auth/config';
import { db } from '../src/db/sqlite/runtime';
import {
  SYNC_NOTIFICATION_CHANNEL,
  syncNotificationSignalKey,
} from '../src/routes/sync-notifications/channel';
import * as notifications from '../src/routes/sync-notifications/service';
import { createSyncNotificationStreamHub } from '../src/routes/sync-notifications/stream-hub';
import type { SyncStreamRuntime } from '../src/routes/sync-notifications/stream-runtime';

// 本文件只隔离 SQL／监听驱动，真实 Bearer／SQLite 在临时文件集成套件验证。
const start = new Date('2026-11-27T00:00:00.000Z').getTime();
type Identity = { userId: string; sessionId: string; deviceId: string };
type Actor = Identity & {
  expiresAt: number;
  failure?: 'unauthorized' | 'forbidden';
};
class Listener extends EventEmitter {
  connect = vi.fn(async () => {});
  subscribe = vi.fn(async () => {});
  end = vi.fn(async () => {
    this.emit('end');
  });
}
let actors: Map<string, Actor>;
let states: Map<string, { version: string; changedAt: string | null }>;
let hub: ReturnType<typeof createSyncNotificationStreamHub>;
let listeners: Listener[];
let factory: ReturnType<typeof vi.fn<() => SyncStreamRuntime>>;
function addActor(
  name = 'first',
  userId = 'self',
  deviceId = name,
  sessionId = name,
) {
  const authorization = `Bearer ${name}`;
  actors.set(authorization, {
    userId,
    deviceId,
    sessionId,
    expiresAt: start + 3_600_000,
  });
  return authorization;
}
function open(
  authorization = 'Bearer first',
  options: {
    afterVersion?: string;
    lastEventId?: string;
    signal?: AbortSignal;
  } = {},
) {
  return hub.open({
    authorization,
    signal: options.signal ?? new AbortController().signal,
    ...options,
  });
}
async function reader(
  authorization = 'Bearer first',
  options?: Parameters<typeof open>[1],
) {
  const result = await open(authorization, options);
  expect(result.status).toBe('opened');
  if (result.status !== 'opened') throw new Error('测试 SSE 未建立。');
  return result.stream.getReader();
}
function notify(userId = 'self', payload = syncNotificationSignalKey(userId)) {
  listeners.at(-1)?.emit('notification', {
    channel: SYNC_NOTIFICATION_CHANNEL,
    payload,
    processId: 123,
  });
}

describe('SSE 最新信号／资源租约', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    actors = new Map();
    states = new Map();
    listeners = [];
    addActor();
    vi.spyOn(authConfig, 'enforceSessionDevicePolicy').mockResolvedValue({
      checked: true,
      valid: true,
    });
    vi.spyOn(
      notifications,
      'readOwnSyncNotificationStreamSnapshot',
    ).mockImplementation(async (input) => {
      const actor = actors.get(input.authorization);
      if (!actor) return { status: 'unauthorized' };
      if (actor.failure) return { status: actor.failure };
      if (
        input.identity &&
        (input.identity.userId !== actor.userId ||
          input.identity.sessionId !== actor.sessionId ||
          input.identity.deviceId !== actor.deviceId)
      )
        return { status: 'unauthorized' };
      return {
        status: 'ready',
        identity: {
          userId: actor.userId,
          sessionId: actor.sessionId,
          deviceId: actor.deviceId,
        },
        expiresAt: actor.expiresAt,
        data: states.get(actor.userId) ?? { version: '0', changedAt: null },
      };
    });
    factory = vi.fn(() => {
      const listener = new Listener();
      listeners.push(listener);
      return {
        database: db,
        listener: listener as never,
        queryConnectionCount: () => 0,
        close: async () => {
          await listener.end();
        },
      };
    });
    hub = createSyncNotificationStreamHub(factory);
  });
  afterEach(async () => {
    await hub.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it('仅构造 hub 不连接数据库或启动常驻监听', () => {
    expect(factory).not.toHaveBeenCalled();
    expect(hub.stats()).toMatchObject({
      connections: 0,
      actors: 0,
      users: 0,
      listenerConnections: 0,
    });
  });
  it('先 订阅 再读取初始状态，零版本也发送，未消费不会预先堆积正文', async () => {
    const r = await reader();
    expect(listeners[0]?.subscribe).toHaveBeenCalledExactlyOnceWith();
    expect(hub.stats()).toMatchObject({
      connections: 1,
      actors: 1,
      users: 1,
      pendingSignals: 1,
    });
    expect((await r.read()).value).toMatchObject({
      id: '0',
      event: 'sync-notification',
      retry: 3000,
      data: { data: { version: '0', changedAt: null } },
    });
    await r.cancel();
  });
  it('同会话两条连接共用一个监听及一份主体，不为每条连接申请数据库连接', async () => {
    const first = await reader();
    const second = await reader();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(listeners[0]?.connect).toHaveBeenCalledTimes(1);
    expect(hub.stats()).toMatchObject({
      connections: 2,
      actors: 1,
      listenerConnections: 1,
    });
    await first.cancel();
    expect(hub.stats().connections).toBe(1);
    await second.cancel();
    await hub.stop();
    expect(listeners[0]?.end).toHaveBeenCalledTimes(1);
    expect(hub.stats()).toMatchObject({
      connections: 0,
      actors: 0,
      listenerConnections: 0,
    });
  });
  it('相同位置重连仍发最新状态，不把 Last-Event-ID 当已完成同步', async () => {
    states.set('self', {
      version: '12',
      changedAt: new Date(start).toISOString(),
    });
    const r = await reader('Bearer first', {
      afterVersion: '12',
      lastEventId: '11',
    });
    expect((await r.read()).value?.data).toEqual({
      data: { version: '12', changedAt: new Date(start).toISOString() },
    });
    await r.cancel();
  });
  it.each([
    { options: { afterVersion: '01' }, status: 'invalid' },
    { options: { lastEventId: '-1' }, status: 'invalid' },
    { options: { afterVersion: '9223372036854775808' }, status: 'invalid' },
    { options: { afterVersion: '0', lastEventId: 'bad' }, status: 'invalid' },
    { options: { afterVersion: '1' }, status: 'ahead' },
    { options: { lastEventId: '1' }, status: 'ahead' },
  ])(
    '输入／超前位置 $options 为 $status，无遗留租约',
    async ({ options, status }) => {
      expect((await open('Bearer first', options)).status).toBe(status);
      expect(hub.stats().connections).toBe(0);
    },
  );
  it('显式 query 优先于合法但超前的传输 header，仍发送最新快照', async () => {
    const r = await reader('Bearer first', {
      afterVersion: '0',
      lastEventId: '99',
    });
    expect((await r.read()).value?.id).toBe('0');
    await r.cancel();
  });
  it('大量唤醒只保存待发标记，下一次下游读取只发送最新版本', async () => {
    const r = await reader();
    await r.read();
    for (let index = 1; index <= 100; index += 1) {
      states.set('self', {
        version: String(index),
        changedAt: new Date(start).toISOString(),
      });
      notify();
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(hub.stats().pendingSignals).toBeLessThanOrEqual(1);
    expect((await r.read()).value).toMatchObject({
      id: '100',
      data: { data: { version: '100' } },
    });
    await r.cancel();
  });
  it('假唤醒不增加服务端版本，不重复发送已交付的相同状态', async () => {
    const r = await reader();
    await r.read();
    let resolved = false;
    const pending = r.read().then((value) => {
      resolved = true;
      return value;
    });
    notify();
    await vi.advanceTimersByTimeAsync(100);
    expect(resolved).toBe(false);
    await r.cancel();
    await pending;
  });
  it('未知／非法总线键不唤醒他人主体，更不作为用户 ID 输入', async () => {
    const first = await reader();
    await first.read();
    const secondAuth = addActor('other', 'other-account');
    const second = await reader(secondAuth);
    await second.read();
    let resolved = false;
    const blocked = second.read().then((value) => {
      resolved = true;
      return value;
    });
    states.set('self', {
      version: '1',
      changedAt: new Date(start).toISOString(),
    });
    notify();
    notify('ignored', 'invalid');
    notify('unknown');
    await vi.advanceTimersByTimeAsync(100);
    expect((await first.read()).value?.id).toBe('1');
    expect(resolved).toBe(false);
    await first.cancel();
    await second.cancel();
    await blocked;
  });
  it('源 cancel 在等待下一信号时立即完成，不依赖 generator return 打断 Promise', async () => {
    const r = await reader();
    await r.read();
    const blocked = r.read();
    await r.cancel();
    expect((await blocked).done).toBe(true);
    expect(hub.stats().connections).toBe(0);
  });
  it('请求 AbortSignal 关闭等待中的流并释放同一租约', async () => {
    const controller = new AbortController();
    const r = await reader('Bearer first', { signal: controller.signal });
    await r.read();
    const blocked = r.read();
    controller.abort();
    expect((await blocked).done).toBe(true);
    expect(hub.stats().connections).toBe(0);
    await r.cancel();
  });
  it('已取消的请求不创建连接或数据库运行时', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      (await open('Bearer first', { signal: controller.signal })).status,
    ).toBe('aborted');
    expect(factory).not.toHaveBeenCalled();
    expect(hub.stats().connections).toBe(0);
  });
  it.each(['', 'Basic ignored', 'Bearer one two'])(
    '非法原认证 %j 不构造运行时',
    async (authorization) => {
      expect((await open(authorization)).status).toBe('unauthorized');
      expect(factory).not.toHaveBeenCalled();
    },
  );
  it('初始查询等待期间取消，之后的迟到 SQL 结果不能复活订阅', async () => {
    const controller = new AbortController();
    const gate = Promise.withResolvers<void>();
    const original = notifications.readOwnSyncNotificationStreamSnapshot;
    const value = await original({ authorization: 'Bearer first' }, db);
    vi.spyOn(
      notifications,
      'readOwnSyncNotificationStreamSnapshot',
    ).mockImplementation(async () => {
      await gate.promise;
      return value;
    });
    const pending = open('Bearer first', { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    gate.resolve();
    expect((await pending).status).toBe('aborted');
    expect(hub.stats().connections).toBe(0);
  });
  it('订阅 等待期间取消，迟到的监听确认不会返回有效初始信号', async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    factory.mockImplementationOnce(() => {
      const listener = new Listener();
      listener.subscribe.mockImplementation(async () => {
        entered.resolve();
        await gate.promise;
        return;
      });
      listeners.push(listener);
      return {
        database: db,
        listener: listener as never,
        queryConnectionCount: () => 0,
        close: () => listener.end(),
      };
    });
    const controller = new AbortController();
    const pending = open('Bearer first', { signal: controller.signal });
    await entered.promise;
    controller.abort();
    expect(hub.stats().connections).toBe(0);
    gate.resolve();
    expect((await pending).status).toBe('aborted');
    expect(hub.stats().opening).toBe(0);
  });
  it('初始 SQL 仍在等待时停止 app，返回的旧结果不能再次创建租约', async () => {
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    const original = read.getMockImplementation();
    if (!original) throw new Error('测试缺少读取替身。');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (...input) => {
      const value = await original(...input);
      entered.resolve();
      await gate.promise;
      return value;
    });
    const pending = open();
    await entered.promise;
    await hub.stop();
    gate.resolve();
    expect((await pending).status).toBe('unavailable');
    expect(hub.stats()).toMatchObject({
      connections: 0,
      opening: 0,
      listenerConnections: 0,
    });
    expect(factory).toHaveBeenCalledTimes(1);
  });
  it('通知查询仍在队列中时取消或停服，不执行迟到的数据库检查', async () => {
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    const original = read.getMockImplementation();
    if (!original) throw new Error('测试缺少读取替身。');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let started = 0;
    read.mockImplementation(async (...input) => {
      started++;
      if (started === 4) entered.resolve();
      await gate.promise;
      return original(...input);
    });
    const controllers = Array.from({ length: 8 }, () => new AbortController());
    const requests = controllers.map((controller, index) =>
      open(addActor(`queued-${index}`, `owner-${index}`), {
        signal: controller.signal,
      }),
    );
    await entered.promise;
    controllers[4]?.abort();
    await hub.stop();
    gate.resolve();
    const results = await Promise.all(requests);
    expect(results[4]?.status).toBe('aborted');
    expect(
      results.every((result) =>
        ['aborted', 'unavailable'].includes(result.status),
      ),
    ).toBe(true);
    expect(started).toBe(4);
    expect(hub.stats()).toMatchObject({
      connections: 0,
      opening: 0,
      listenerConnections: 0,
    });
  });
  it('同账号共享一轮设备策略、相同会话共享一份快照检查，而不是按流重复占用数据库', async () => {
    const first = await reader();
    const same = await reader();
    const another = await reader(addActor('another-device'));
    for (const current of [first, same, another]) await current.read();
    vi.mocked(authConfig.enforceSessionDevicePolicy).mockClear();
    vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot).mockClear();
    await hub.refresh();
    expect(authConfig.enforceSessionDevicePolicy).toHaveBeenCalledTimes(1);
    expect(
      notifications.readOwnSyncNotificationStreamSnapshot,
    ).toHaveBeenCalledTimes(2);
    for (const current of [first, same, another]) await current.cancel();
  });
  it('查询等待期间到来的新唤醒不能被清空或带进无限等待', async () => {
    const r = await reader();
    await r.read();
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    const original = read.getMockImplementation();
    if (!original) throw new Error('测试缺少读取替身。');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (...input) => {
      const old = await original(...input);
      entered.resolve();
      await gate.promise;
      return old;
    });
    notify();
    await vi.advanceTimersByTimeAsync(50);
    const pending = r.read();
    await entered.promise;
    states.set('self', {
      version: '1',
      changedAt: new Date(start).toISOString(),
    });
    notify();
    await vi.advanceTimersByTimeAsync(50);
    gate.resolve();
    expect((await pending).value).toMatchObject({
      id: '1',
      event: 'sync-notification',
    });
    await r.cancel();
  });
  it.each(['unauthorized', 'forbidden'] as const)(
    '在发送前检测到 $0 时清空待发数据，只发固定结束信息',
    async (failure) => {
      const r = await reader();
      await r.read();
      const actor = actors.get('Bearer first');
      if (!actor) throw new Error();
      actor.failure = failure;
      states.set('self', {
        version: '1',
        changedAt: new Date(start).toISOString(),
      });
      notify();
      await vi.advanceTimersByTimeAsync(100);
      expect((await r.read()).value).toMatchObject({
        event: 'sync-error',
        data: {
          error: {
            code: failure === 'unauthorized' ? 'UNAUTHORIZED' : 'FORBIDDEN',
          },
        },
      });
      expect((await r.read()).done).toBe(true);
      expect(hub.stats().connections).toBe(0);
    },
  );
  it('会话自然到期即使没有新上报也断流，不发迟到心跳／版本', async () => {
    const actor = actors.get('Bearer first');
    if (!actor) throw new Error();
    actor.expiresAt = start + 1_000;
    const r = await reader();
    await r.read();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await r.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    expect((await r.read()).done).toBe(true);
  });
  it('10 秒周期重新查资格，静默撤销的会话也不会永远保持在线', async () => {
    const r = await reader();
    await r.read();
    const actor = actors.get('Bearer first');
    if (!actor) throw new Error();
    actor.failure = 'unauthorized';
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await r.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    expect(hub.stats().connections).toBe(0);
  });
  it('漏掉在线 NOTIFY 时仍由十秒新快照发现变更，而非依赖事件历史', async () => {
    const r = await reader();
    await r.read();
    states.set('self', {
      version: '8',
      changedAt: new Date(start).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await r.read()).value).toMatchObject({
      id: '8',
      data: { data: { version: '8' } },
    });
    await r.cancel();
  });
  it('数据查询期间自然到期不写出迟到版本，只发固定失效结束', async () => {
    const r = await reader();
    await r.read();
    const actor = actors.get('Bearer first');
    if (!actor) throw new Error('测试主体不存在。');
    actor.expiresAt = start + 1_000;
    states.set('self', {
      version: '1',
      changedAt: new Date(start).toISOString(),
    });
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    const original = read.getMockImplementation();
    if (!original) throw new Error('测试缺少读取替身。');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (...input) => {
      const value = await original(...input);
      entered.resolve();
      await gate.promise;
      return value;
    });
    notify();
    await vi.advanceTimersByTimeAsync(50);
    const pending = r.read();
    await entered.promise;
    vi.setSystemTime(start + 1_001);
    gate.resolve();
    expect((await pending).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    expect((await r.read()).done).toBe(true);
  });
  it('权威状态回退或非法快照失败关闭，不将恢复异常当作合法新通知', async () => {
    states.set('self', {
      version: '1',
      changedAt: new Date(start).toISOString(),
    });
    const r = await reader();
    await r.read();
    states.set('self', { version: '0', changedAt: null });
    notify();
    await vi.advanceTimersByTimeAsync(50);
    expect((await r.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE' } },
    });
    expect((await r.read()).done).toBe(true);
  });
  it('初始快照不符合零版本／时间约定时不能开始流', async () => {
    states.set('self', {
      version: '0',
      changedAt: new Date(start).toISOString(),
    });
    expect((await open()).status).toBe('unavailable');
    expect(hub.stats().connections).toBe(0);
  });
  it('五秒心跳无 id，不覆盖通知位置或伪装云端同步', async () => {
    const r = await reader();
    await r.read();
    await vi.advanceTimersByTimeAsync(5_000);
    const heartbeat = (await r.read()).value;
    expect(heartbeat).toMatchObject({ event: 'heartbeat', data: { data: {} } });
    expect(heartbeat?.id).toBeUndefined();
    await r.cancel();
  });
  it('持续没有下游需求的连接关闭，保留信号数量不随上报增长', async () => {
    const r = await reader();
    await r.read();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(hub.stats().connections).toBe(0);
    expect((await r.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'SYNC_NOTIFICATION_STREAM_CLOSED' } },
    });
    expect((await r.read()).done).toBe(true);
  });
  it('超过三十分钟即使再次主动读取也结束，重连另建快照', async () => {
    const r = await reader();
    await r.read();
    vi.setSystemTime(start + 1_800_001);
    expect((await r.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'SYNC_NOTIFICATION_STREAM_CLOSED' } },
    });
    expect((await r.read()).done).toBe(true);
  });
  it('并发争用单设备资源只有两条开流，不自动挤掉已有连接', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => open()));
    expect(results.filter((result) => result.status === 'opened').length).toBe(
      2,
    );
    expect(results.filter((result) => result.status === 'limited').length).toBe(
      8,
    );
    expect(hub.stats().connections).toBe(2);
    for (const result of results)
      if (result.status === 'opened') await result.stream.cancel();
  });
  it('同账号十六条活动连接之外拒绝新流，不把资源配额做成设备撤销', async () => {
    for (let index = 0; index < 16; index += 1)
      expect((await open(addActor(`device-${index}`))).status).toBe('opened');
    expect((await open(addActor('overflow'))).status).toBe('limited');
    expect(hub.stats().connections).toBe(16);
    expect(actors.get('Bearer device-0')?.failure).toBeUndefined();
  });
  it('应用最多二百五十六条活动连接，多个账号不能绕过全局资源上限', async () => {
    for (let index = 0; index < 256; index += 1)
      expect(
        (await open(addActor(`account-${index}`, `owner-${index}`))).status,
      ).toBe('opened');
    expect((await open(addActor('global-overflow', 'another'))).status).toBe(
      'limited',
    );
    expect(hub.stats().connections).toBe(256);
  });
  it('周期复核按各会话最近检查时间分散，仍及时关闭撤销会话', async () => {
    const first = addActor('stagger-first', 'stagger-owner-first');
    expect((await open(first)).status).toBe('opened');
    await vi.advanceTimersByTimeAsync(4_000);
    const second = addActor('stagger-second', 'stagger-owner-second');
    expect((await open(second)).status).toBe('opened');
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    read.mockClear();
    const revoked = actors.get(first);
    if (revoked) revoked.failure = 'unauthorized';
    await vi.advanceTimersByTimeAsync(6_000);
    expect(read.mock.calls.map(([input]) => input.authorization)).toEqual([
      first,
    ]);
    expect(hub.stats().connections).toBe(1);
    read.mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read.mock.calls.map(([input]) => input.authorization)).toEqual([
      second,
    ]);
  });
  it('显式配置支持五百账号双设备，并继续执行全局上限', async () => {
    await hub.stop();
    vi.stubEnv('SYNC_STREAM_MAX_CONNECTIONS', '1000');
    try {
      hub = createSyncNotificationStreamHub(factory);
      for (let index = 0; index < 1000; index++)
        expect(
          (
            await open(
              addActor(`scaled-${index}`, `owner-${Math.floor(index / 2)}`),
            )
          ).status,
        ).toBe('opened');
      expect(hub.stats().connections).toBe(1000);
      expect((await open(addActor('scaled-overflow', 'overflow'))).status).toBe(
        'limited',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(['0', '4097', '1.5', 'invalid'])(
    '无效连接上限 %s 在启动时拒绝',
    (value) => {
      vi.stubEnv('SYNC_STREAM_MAX_CONNECTIONS', value);
      try {
        expect(() => createSyncNotificationStreamHub(factory)).toThrow(
          'SYNC_STREAM_MAX_CONNECTIONS',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it('一百账号双设备同时建连、周期复核及同时通知不挤爆 SQLite 等待队列', async () => {
    const read = vi.mocked(notifications.readOwnSyncNotificationStreamSnapshot);
    const original = read.getMockImplementation();
    if (!original) throw new Error('测试缺少读取替身。');
    let pending = 0;
    let rejected = 0;
    let maximum = 0;
    async function bounded<T>(action: () => Promise<T>): Promise<T> {
      // 生产 SQLite 最多容纳一个运行中事务和 32 个等待事务。
      if (pending >= 33) {
        rejected++;
        throw new Error('SQLITE_QUEUE_FULL');
      }
      pending++;
      maximum = Math.max(maximum, pending);
      try {
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        return await action();
      } finally {
        pending--;
      }
    }
    vi.mocked(authConfig.enforceSessionDevicePolicy).mockImplementation(() =>
      bounded(async () => ({ checked: true, valid: true })),
    );
    read.mockImplementation((...input) => bounded(() => original(...input)));
    const tokens = Array.from({ length: 200 }, (_, index) =>
      addActor(`capacity-${index}`, `owner-${Math.floor(index / 2)}`),
    );
    const results = await Promise.all(tokens.map((token) => open(token)));
    expect(results.every((result) => result.status === 'opened')).toBe(true);
    const readers = results.map((result) => {
      if (result.status !== 'opened') throw new Error('容量测试连接未建立。');
      return result.stream.getReader();
    });
    await Promise.all(readers.map((current) => current.read()));
    await hub.refresh();
    expect(hub.stats().connections).toBe(200);
    for (let index = 0; index < 100; index++) {
      states.set(`owner-${index}`, {
        version: '1',
        changedAt: new Date(start + 1).toISOString(),
      });
      notify(`owner-${index}`);
    }
    const updates = readers.map((current) => current.read());
    await vi.advanceTimersByTimeAsync(50);
    for (const update of await Promise.all(updates))
      expect(update.value).toMatchObject({
        event: 'sync-notification',
        data: { data: { version: '1' } },
      });
    const revoked = actors.get(tokens[0] ?? '');
    const banned = actors.get(tokens[2] ?? '');
    if (!revoked || !banned) throw new Error('测试账号不存在。');
    revoked.failure = 'unauthorized';
    banned.failure = 'forbidden';
    await hub.refresh();
    expect((await readers[0]?.read())?.value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    expect((await readers[2]?.read())?.value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'FORBIDDEN' } },
    });
    expect(hub.stats().connections).toBe(198);
    expect(rejected).toBe(0);
    expect(maximum).toBeLessThanOrEqual(4);
    await Promise.all(readers.map((current) => current.cancel()));
  });
  it('取消后开流尝试仍计入窗口，第七次不能通过反复取消绕过', async () => {
    for (let index = 0; index < 6; index += 1) {
      const r = await reader();
      await r.cancel();
    }
    expect((await open()).status).toBe('limited');
    expect(hub.stats().connections).toBe(0);
  });
  it('更换安装关联不能绕过同账号三十次开流尝试的窗口', async () => {
    for (let index = 0; index < 30; index += 1) {
      const result = await open(addActor(`attempt-${index}`));
      expect(result.status).toBe('opened');
      if (result.status === 'opened') await result.stream.cancel();
    }
    expect((await open(addActor('attempt-overflow'))).status).toBe('limited');
    expect(hub.stats().connections).toBe(0);
  });
  it('六十秒窗口过去后可以重连读取最新状态，不永久封禁会话', async () => {
    for (let index = 0; index < 6; index += 1) {
      const r = await reader();
      await r.cancel();
    }
    expect((await open()).status).toBe('limited');
    await vi.advanceTimersByTimeAsync(60_001);
    const r = await reader();
    expect((await r.read()).value?.id).toBe('0');
    await r.cancel();
  });
  it('旧共享连接尚未关闭时重连等待，不同时创建第三条数据库资源', async () => {
    const gate = Promise.withResolvers<void>();
    factory.mockImplementationOnce(() => {
      const listener = new Listener();
      listeners.push(listener);
      return {
        database: db,
        listener: listener as never,
        queryConnectionCount: () => 0,
        close: async () => {
          await gate.promise;
          await listener.end();
        },
      };
    });
    const first = await reader();
    await first.cancel();
    const pending = open();
    await Promise.resolve();
    expect(factory).toHaveBeenCalledTimes(1);
    gate.resolve();
    const reopened = await pending;
    expect(reopened.status).toBe('opened');
    expect(factory).toHaveBeenCalledTimes(2);
    if (reopened.status === 'opened') await reopened.stream.cancel();
  });
  it('监听启动失败释放所有租约，错误及日志不发布底层参数', async () => {
    factory.mockImplementation(() => {
      const listener = new Listener();
      listener.connect.mockRejectedValue(new Error('不应发布的连接配置'));
      listeners.push(listener);
      return {
        database: db,
        listener: listener as never,
        queryConnectionCount: () => 0,
        close: async () => {
          await listener.end();
        },
      };
    });
    const logs = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    ];
    expect((await open()).status).toBe('unavailable');
    expect(hub.stats().connections).toBe(0);
    expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
  });
  it('已建立监听断开使所有受影响流结束，新连接重新 订阅／读取，旧连接错误不误关新流', async () => {
    const first = await reader();
    await first.read();
    const old = listeners[0];
    old?.emit('error', new Error('不应回显的数据库异常'));
    expect((await first.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE' } },
    });
    const second = await reader();
    await second.read();
    old?.emit('error', new Error('迟到的旧连接错误'));
    expect(hub.stats().connections).toBe(1);
    expect(listeners.length).toBe(2);
    await second.cancel();
  });
  it('共享资源关闭失败不得悄悄再申请新资源，停止明确报固定失败', async () => {
    const failed = createSyncNotificationStreamHub(() => ({
      database: db,
      listener: new Listener() as never,
      queryConnectionCount: () => 0,
      close: async () => {
        throw new Error('不应发布的关闭细节');
      },
    }));
    const first = await failed.open({
      authorization: 'Bearer first',
      signal: new AbortController().signal,
    });
    if (first.status !== 'opened') throw new Error('测试没有建立实时连接。');
    await first.stream.cancel();
    expect(
      (
        await failed.open({
          authorization: 'Bearer first',
          signal: new AbortController().signal,
        })
      ).status,
    ).toBe('unavailable');
    await expect(failed.stop()).rejects.toThrow('同步通知共享资源关闭失败。');
  });
  it('停止会唤醒所有挂起读取并清理监听，之后不能重新分配运行时', async () => {
    const r = await reader();
    await r.read();
    const blocked = r.read();
    await hub.stop();
    const result = await blocked;
    expect(result.done || result.value?.event === 'sync-error').toBe(true);
    expect(hub.stats()).toMatchObject({
      connections: 0,
      actors: 0,
      users: 0,
      listenerConnections: 0,
    });
    expect((await open()).status).toBe('unavailable');
    await r.cancel();
  });
});
