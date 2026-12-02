import { EventEmitter } from 'node:events';
import { type Database, db } from '../../db/sqlite/runtime';
import { SYNC_NOTIFICATION_CHANNEL } from './channel';

// 单实例提交后唤醒；版本仍以 SQLite 为准，信号丢失可由心跳／重连查询恢复。
const signals = new EventEmitter();
export type SyncNotificationSignal = { channel: string; payload?: string };
export function publishSyncSignal(payload: string) {
  signals.emit('notification', { channel: SYNC_NOTIFICATION_CHANNEL, payload });
}
export type SyncStreamRuntime = {
  database: Database;
  listener: Pick<EventEmitter, 'on' | 'removeListener'> & {
    connect(): Promise<void>;
    subscribe(): Promise<void>;
  };
  queryConnectionCount(): number;
  close(): Promise<void>;
};
export function createSqliteSyncStreamRuntime(): SyncStreamRuntime {
  const events = new EventEmitter();
  const forward = (message: SyncNotificationSignal) =>
    events.emit('notification', message);
  let subscribed = false;
  return {
    database: db,
    listener: {
      connect: async () => {},
      subscribe: async () => {
        if (!subscribed) {
          signals.on('notification', forward);
          subscribed = true;
        }
      },
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    },
    queryConnectionCount: () => 0,
    close: async () => {
      signals.removeListener('notification', forward);
      events.removeAllListeners();
      subscribed = false;
    },
  };
}
