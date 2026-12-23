import 'dart:io';

import 'package:crdt_sync/src/article_bodies.dart';
import 'package:crdt_sync/src/database.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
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

  test('inspectContentDatabaseStorage 只读统计，compress/decompressContentBodies 支持 VACUUM 缩容与回滚', () {
    initializeContentDatabase(path);
    // 模拟历史未压缩数据：写入 40 篇约 10KB 明文正文
    final seeded = <(String, String)>[];
    final rawDb = sqlite3.open(path);
    try {
      for (var i = 0; i < 40; i++) {
        final text = List.generate(
          120,
          (j) => '文章 $i 段落 $j：正文压缩与 VACUUM 缩容端到端验证样本文本。\n',
        ).join();
        final key = articleBodyKey(text, shared: false);
        rawDb.execute('INSERT INTO article_objects VALUES (?,?,?)', [
          'lib-1',
          key,
          text,
        ]);
        rawDb.execute('INSERT INTO article_grants VALUES (?,?,?,NULL)', [
          'lib-1',
          key,
          'lib-1',
        ]);
        seeded.add((key, text));
      }
    } finally {
      rawDb.close();
    }

    final bytesBeforeInspect = File(path).readAsBytesSync();
    final statsBefore = inspectContentDatabaseStorage(path);
    expect(File(path).readAsBytesSync(), bytesBeforeInspect);
    final objBefore = statsBefore['articleObjects'] as Map<String, int>;
    expect(objBefore['totalRows'], 40);
    expect(objBefore['plaintextRows'], 40);
    expect(objBefore['compressedRows'], 0);

    final compressed = compressContentBodies(path, vacuum: true, batchSize: 15);
    expect(compressed['converted'], 40);
    expect(compressed['vacuumed'], isTrue);
    expect(compressed['walBytesAfter'], 0);
    expect(
      compressed['dbBytesAfter'] as int,
      lessThan(compressed['dbBytesBefore'] as int),
    );

    final statsAfter = inspectContentDatabaseStorage(path);
    final objAfter = statsAfter['articleObjects'] as Map<String, int>;
    expect(objAfter['compressedRows'], 40);
    expect(objAfter['plaintextRows'], 0);
    expect(objAfter['storedBytes']!, lessThan(objBefore['storedBytes']!));

    // 只读检查与内容读取全部无损
    final verified = openContentDatabase(path, checkOnly: true);
    try {
      final bodies = ArticleBodies(verified.database);
      for (final (key, text) in seeded) {
        expect(bodies.read('lib-1', key), text);
      }
    } finally {
      verified.close();
    }

    // 回滚还原为明文后仍通过只读检查且内容一致
    final decompressed = decompressContentBodies(path, vacuum: true, batchSize: 15);
    expect(decompressed['converted'], 40);
    expect(decompressed['walBytesAfter'], 0);
    final statsRestored = inspectContentDatabaseStorage(path);
    final objRestored = statsRestored['articleObjects'] as Map<String, int>;
    expect(objRestored['compressedRows'], 0);
    expect(objRestored['plaintextRows'], 40);
    openContentDatabase(path, checkOnly: true).close();
  });
}
