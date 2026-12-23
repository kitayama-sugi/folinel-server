import {
  requireSqlitePath,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteTransaction,
} from './client';
import { assertSqliteSchemaCurrent } from './migrate';
import { openSqliteStore } from './store';

export type Database = {
  transaction<T>(
    work: (transaction: SqliteTransaction) => Promise<T>,
  ): Promise<T>;
  read?<T>(work: (database: SqliteDatabase) => Promise<T>): Promise<T>;
};
export function readDatabase<T>(
  database: Database,
  work: (executor: SqliteExecutor) => Promise<T>,
): Promise<T> {
  return database.read
    ? database.read((readonly) => work(readonly))
    : database.transaction((tx) => work(tx));
}
let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
let opening: Promise<Awaited<ReturnType<typeof openSqliteStore>>> | undefined;
let closed = false;
export function sqlitePath() {
  const path = process.env.SQLITE_DATABASE_PATH;
  if (!path) throw new Error('SQLITE_DATABASE_PATH 环境变量未配置。');
  requireSqlitePath(path);
  return path;
}
export async function openDatabase() {
  if (closed) throw new Error('SQLite 服务已关闭。');
  if (store) return store;
  opening ??= openSqliteStore(sqlitePath())
    .then(async (value) => {
      try {
        await assertSqliteSchemaCurrent(value);
        store = value;
        return value;
      } catch {
        await value.close();
        throw new Error(
          'SQLite 数据库版本或结构不符合要求，请检查迁移记录并显式升级已有文件。',
        );
      }
    })
    .catch((error) => {
      opening = undefined;
      throw error;
    });
  return opening;
}
const defaultTransaction: Database['transaction'] = async (work) =>
  (await openDatabase()).transaction(work);
const defaultRead: NonNullable<Database['read']> = async (work) => {
  if (!store && db.transaction !== defaultTransaction)
    return db.transaction((tx) => work(tx as unknown as SqliteDatabase));
  return (await openDatabase()).read(work);
};
export const db: Database = {
  transaction: defaultTransaction,
  read: defaultRead,
};
export async function closeDatabase() {
  closed = true;
  if (opening) await opening;
  await store?.close();
}
