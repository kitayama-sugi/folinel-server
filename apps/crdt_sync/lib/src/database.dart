import 'dart:io';

import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:sqlite3/sqlite3.dart';

import 'article_bodies.dart';

const defaultSqliteBusyTimeoutMs = 5000;
const defaultSqliteSynchronous = SqliteSynchronous.normal;

/// SQLite WAL 模式下的同步级别；NORMAL 兼顾磁盘吞吐与崩溃恢复，FULL 每次提交落盘。
enum SqliteSynchronous {
  normal('NORMAL'),
  full('FULL');

  const SqliteSynchronous(this.pragmaValue);

  final String pragmaValue;

  static SqliteSynchronous parse(String? raw) {
    if (raw == null || raw.isEmpty) return defaultSqliteSynchronous;
    return switch (raw.trim().toUpperCase()) {
      'NORMAL' => SqliteSynchronous.normal,
      'FULL' => SqliteSynchronous.full,
      _ => throw ArgumentError.value(
        raw,
        'CRDT_SQLITE_SYNCHRONOUS',
        'SQLite synchronous 仅支持 NORMAL 或 FULL',
      ),
    };
  }
}

// 建库只能由显式初始化命令执行；适配器负责创建自己的表及版本号。
void initializeContentDatabase(String path) {
  File(path).createSync(exclusive: true);
  final db = sqlite3.open(path, mode: OpenMode.readWrite);
  try {
    CRDTSqlite.fromDatabase(db);
    ArticleBodies.initialize(db);
  } finally {
    db.close();
  }
}

CRDTSqlite openContentDatabase(
  String path, {
  bool checkOnly = false,
  SqliteSynchronous synchronous = defaultSqliteSynchronous,
  int busyTimeoutMs = defaultSqliteBusyTimeoutMs,
}) {
  if (busyTimeoutMs < 0) {
    throw RangeError.value(busyTimeoutMs, 'busyTimeoutMs', 'SQLite 锁等待时间不能为负数');
  }
  if (FileSystemEntity.typeSync(path, followLinks: false) !=
      FileSystemEntityType.file) {
    throw StateError('内容库必须为已存在的普通文件');
  }
  final db = sqlite3.open(
    path,
    mode: checkOnly ? OpenMode.readOnly : OpenMode.readWrite,
  );
  try {
    db.execute('PRAGMA busy_timeout = $busyTimeoutMs');
    // 在交给适配器前与当前版本的空库比对，避免自动建表或升级旧库。
    final reference = CRDTSqlite.memory();
    try {
      ArticleBodies.initialize(reference.database);
      int version(Database database) =>
          database.select('PRAGMA user_version').single.values.single as int;
      if (version(db) != version(reference.database)) {
        throw StateError('内容库版本不匹配');
      }
      for (final table in [
        'changes',
        'snapshots',
        'peers',
        'article_objects',
        'article_grants',
      ]) {
        String? ddl(Database database) =>
            database.select(
                  "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
                  [table],
                ).singleOrNull?['sql']
                as String?;
        if (ddl(db) != ddl(reference.database)) throw StateError('内容库结构不匹配');
      }
    } finally {
      reference.close();
    }
    if (checkOnly) {
      if (db.select('PRAGMA quick_check(1)').single.values.single != 'ok') {
        throw StateError('内容库检查失败');
      }
      return CRDTSqlite.fromDatabase(db);
    }
    // 仅在版本与结构校验通过后启用 WAL，避免破坏异常库字节。
    final journalMode =
        (db.select('PRAGMA journal_mode = WAL').single.values.single as String)
            .toLowerCase();
    if (journalMode != 'wal') {
      throw StateError('无法启用 SQLite WAL 模式：$journalMode');
    }
    db.execute('PRAGMA synchronous = ${synchronous.pragmaValue}');
    return CRDTSqlite.fromDatabase(db);
  } catch (_) {
    db.close();
    rethrow;
  }
}

/// 停服收口 WAL 日志并截断 -wal 文件；若有外部只读占用不阻断正常关闭。
void checkpointContentDatabase(CRDTSqlite backend) {
  try {
    if (!backend.database.autocommit) {
      backend.database.execute('ROLLBACK');
    }
    backend.database.select('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (_) {}
}

int _fileLengthOrZero(String path) {
  final file = File(path);
  return file.existsSync() ? file.lengthSync() : 0;
}

/// 只读采集内容库文件体积、SQLite 页统计与 `article_objects` 压缩占比。
Map<String, Object> inspectContentDatabaseStorage(String path) {
  final backend = openContentDatabase(path, checkOnly: true);
  try {
    final db = backend.database;
    final pageSize = db.select('PRAGMA page_size').single.values.single as int;
    final pageCount = db.select('PRAGMA page_count').single.values.single as int;
    final freelistCount =
        db.select('PRAGMA freelist_count').single.values.single as int;
    final bodies = ArticleBodies(db).storageStats();
    return {
      'dbBytes': _fileLengthOrZero(path),
      'walBytes': _fileLengthOrZero('$path-wal'),
      'shmBytes': _fileLengthOrZero('$path-shm'),
      'pageSize': pageSize,
      'pageCount': pageCount,
      'freelistCount': freelistCount,
      'freelistBytes': freelistCount * pageSize,
      'articleObjects': bodies.toJson(),
    };
  } finally {
    backend.close();
  }
}

/// 离线将内容库中存量明文正文无损压缩为 BLOB（须在停服后执行）。
Map<String, Object> compressContentBodies(
  String path, {
  bool vacuum = false,
  int batchSize = 200,
}) {
  final dbBytesBefore = _fileLengthOrZero(path);
  final backend = openContentDatabase(path);
  late final BodyBatchConvertResult result;
  try {
    result = ArticleBodies(
      backend.database,
    ).compressExisting(batchSize: batchSize);
    if (vacuum) {
      backend.database.execute('VACUUM');
    }
    checkpointContentDatabase(backend);
  } finally {
    backend.close();
  }
  return {
    ...result.toJson(),
    'vacuumed': vacuum,
    'dbBytesBefore': dbBytesBefore,
    'dbBytesAfter': _fileLengthOrZero(path),
    'walBytesAfter': _fileLengthOrZero('$path-wal'),
  };
}

/// 离线将内容库中压缩正文还原为明文 TEXT（回滚旧版前停服执行）。
Map<String, Object> decompressContentBodies(
  String path, {
  bool vacuum = false,
  int batchSize = 200,
}) {
  final dbBytesBefore = _fileLengthOrZero(path);
  final backend = openContentDatabase(path);
  late final BodyBatchConvertResult result;
  try {
    result = ArticleBodies(
      backend.database,
    ).decompressExisting(batchSize: batchSize);
    if (vacuum) {
      backend.database.execute('VACUUM');
    }
    checkpointContentDatabase(backend);
  } finally {
    backend.close();
  }
  return {
    ...result.toJson(),
    'vacuumed': vacuum,
    'dbBytesBefore': dbBytesBefore,
    'dbBytesAfter': _fileLengthOrZero(path),
    'walBytesAfter': _fileLengthOrZero('$path-wal'),
  };
}
