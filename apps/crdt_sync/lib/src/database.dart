import 'dart:io';

import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:sqlite3/sqlite3.dart';

import 'article_bodies.dart';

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

CRDTSqlite openContentDatabase(String path, {bool checkOnly = false}) {
  if (FileSystemEntity.typeSync(path, followLinks: false) !=
      FileSystemEntityType.file) {
    throw StateError('内容库必须为已存在的普通文件');
  }
  final db = sqlite3.open(
    path,
    mode: checkOnly ? OpenMode.readOnly : OpenMode.readWrite,
  );
  try {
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
    if (checkOnly &&
        db.select('PRAGMA quick_check(1)').single.values.single != 'ok') {
      throw StateError('内容库检查失败');
    }
    return CRDTSqlite.fromDatabase(db);
  } catch (_) {
    db.close();
    rethrow;
  }
}
