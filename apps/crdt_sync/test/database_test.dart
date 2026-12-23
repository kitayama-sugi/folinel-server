import 'dart:io';

import 'package:crdt_sync/src/database.dart';
import 'package:sqlite3/sqlite3.dart';
import 'package:test/test.dart';

void main() {
  late String path;
  setUp(() {
    final directory = Directory.systemTemp.createTempSync('crdt_init_');
    addTearDown(() => directory.deleteSync(recursive: true));
    path = '${directory.path}/data.sqlite';
  });

  test('缺失文件不自动创建，只有显式初始化能新建且不能覆盖', () {
    expect(() => openContentDatabase(path), throwsStateError);
    expect(File(path).existsSync(), isFalse);
    initializeContentDatabase(path);
    expect(
      () => initializeContentDatabase(path),
      throwsA(isA<FileSystemException>()),
    );
    openContentDatabase(path, checkOnly: true).close();
    openContentDatabase(path).close();
    Link('$path.link').createSync(path);
    expect(() => openContentDatabase('$path.link'), throwsStateError);
  });

  for (final sql in [
    'DROP TABLE peers',
    'PRAGMA user_version=0',
    'PRAGMA user_version=99',
  ]) {
    test('异常结构或版本拒绝自动修复：$sql', () {
      initializeContentDatabase(path);
      sqlite3.open(path)
        ..execute(sql)
        ..close();
      final before = File(path).readAsBytesSync();
      expect(
        () => openContentDatabase(path, checkOnly: true),
        throwsStateError,
      );
      expect(() => openContentDatabase(path), throwsStateError);
      expect(File(path).readAsBytesSync(), before);
    });
  }

  test('打开内容库启用 WAL、busy_timeout 与可配置 synchronous，不破坏 checkOnly 兼容', () {
    expect(SqliteSynchronous.parse(null), SqliteSynchronous.normal);
    expect(SqliteSynchronous.parse(''), SqliteSynchronous.normal);
    expect(SqliteSynchronous.parse('normal'), SqliteSynchronous.normal);
    expect(SqliteSynchronous.parse('FULL'), SqliteSynchronous.full);
    expect(() => SqliteSynchronous.parse('OFF'), throwsArgumentError);

    initializeContentDatabase(path);
    final normalDb = openContentDatabase(path);
    try {
      expect(
        (normalDb.database.select('PRAGMA journal_mode').single.values.single
                as String)
            .toLowerCase(),
        'wal',
      );
      // SQLite PRAGMA synchronous: 1=NORMAL, 2=FULL
      expect(
        normalDb.database.select('PRAGMA synchronous').single.values.single,
        1,
      );
      expect(
        normalDb.database.select('PRAGMA busy_timeout').single.values.single,
        defaultSqliteBusyTimeoutMs,
      );
      // 活动 WAL 写入期间 checkOnly 只读检查仍可通过
      normalDb.database.execute(
        "INSERT INTO peers(document_id, peer_id) VALUES ('doc-1', 'peer-1')",
      );
      openContentDatabase(path, checkOnly: true).close();
      checkpointContentDatabase(normalDb);
    } finally {
      normalDb.close();
    }

    // 正常关闭收口后，WAL 模式库仍能通过只读 checkOnly 检查
    openContentDatabase(path, checkOnly: true).close();

    final fullDb = openContentDatabase(
      path,
      synchronous: SqliteSynchronous.full,
      busyTimeoutMs: 1234,
    );
    try {
      expect(
        fullDb.database.select('PRAGMA synchronous').single.values.single,
        2,
      );
      expect(
        fullDb.database.select('PRAGMA busy_timeout').single.values.single,
        1234,
      );
    } finally {
      checkpointContentDatabase(fullDb);
      fullDb.close();
    }
    expect(() => openContentDatabase(path, busyTimeoutMs: -1), throwsRangeError);
  });
}
