import 'package:crdt_sync/src/article_bodies.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:sqlite3/sqlite3.dart';
import 'package:test/test.dart';

void main() {
  test('相同公开正文只存一次，凭完整上传建立各库授权，最后一个引用消失后才回收', () {
    final db = sqlite3.openInMemory();
    addTearDown(db.close);
    ArticleBodies.initialize(db);
    final bodies = ArticleBodies(db);
    const text = '文章\n\n**原文**';
    final key = articleBodyKey(text, shared: true);
    int count() =>
        db.select('SELECT count(*) FROM article_objects').single.values.single
            as int;
    expect(() => bodies.put('a', key, '其他内容'), throwsFormatException);
    bodies.put('a', key, text);
    bodies.publish('a', {key});
    expect(bodies.read('b', key), isNull);
    expect(() => bodies.publish('b', {key}), throwsA(isA<MissingBody>()));
    bodies.put('b', key, text);
    bodies.publish('b', {key});
    expect(count(), 1);
    bodies.publish('a', {});
    expect(bodies.read('a', key), isNull);
    bodies.collect(DateTime.now().add(const Duration(days: 31)));
    expect(bodies.read('b', key), text);
    bodies.publish('b', {});
    bodies.collect(DateTime.now());
    expect(count(), 1);
    bodies.collect(DateTime.now().add(const Duration(days: 31)));
    expect(count(), 0);
    final private = articleBodyKey(text, shared: false);
    bodies.put('a', private, text);
    bodies.put('b', private, text);
    expect(count(), 2);
  });

  test('长正文默认压缩落盘 BLOB、短正文保留 TEXT，兼容历史明文并记录去重与统计', () {
    final db = sqlite3.openInMemory();
    addTearDown(db.close);
    ArticleBodies.initialize(db);
    final bodies = ArticleBodies(db);

    final longText = List.generate(
      30,
      (i) => '第 $i 段：这是一段用于验证 SQLite 无损压缩存储的中文 Markdown 正文内容。\n',
    ).join();
    final longKey = articleBodyKey(longText, shared: true);
    const shortText = '短文本不压缩';
    final shortKey = articleBodyKey(shortText, shared: false);
    final legacyText = List.generate(
      20,
      (i) => '历史明文段落 $i：在压缩功能上线前以 TEXT 写入数据库的正文内容。\n',
    ).join();
    final legacyKey = articleBodyKey(legacyText, shared: false);

    bodies.put('lib-a', longKey, longText);
    bodies.publish('lib-a', {longKey});
    // 另一用户上传同一公开正文应命中去重短路径
    bodies.put('lib-b', longKey, longText);
    bodies.publish('lib-b', {longKey});
    bodies.put('lib-a', shortKey, shortText);
    bodies.publish('lib-a', {longKey, shortKey});

    // 模拟历史版本直接写入的明文 TEXT 行
    db.execute('INSERT INTO article_objects VALUES (?,?,?)', [
      'lib-a',
      legacyKey,
      legacyText,
    ]);
    db.execute('INSERT INTO article_grants VALUES (?,?,?,NULL)', [
      'lib-a',
      legacyKey,
      'lib-a',
    ]);

    expect(
      db.select(
        'SELECT typeof(markdown) FROM article_objects WHERE body_key=?',
        [longKey],
      ).single.values.single,
      'blob',
    );
    expect(
      db.select(
        'SELECT typeof(markdown) FROM article_objects WHERE body_key=?',
        [shortKey],
      ).single.values.single,
      'text',
    );

    expect(bodies.read('lib-a', longKey), longText);
    expect(bodies.read('lib-b', longKey), longText);
    expect(bodies.read('lib-a', shortKey), shortText);
    expect(bodies.read('lib-a', legacyKey), legacyText);

    expect(bodies.putCount, 3);
    expect(bodies.putDedupHits, 1);
    expect(bodies.putStoredBytes, lessThan(bodies.putRawBytes));
    expect(bodies.readCount, 4);

    final statsBefore = bodies.storageStats();
    expect(statsBefore.totalRows, 3);
    expect(statsBefore.compressedRows, 1);
    expect(statsBefore.plaintextRows, 2);
    expect(
      statsBefore.storedBytes,
      statsBefore.compressedStoredBytes + statsBefore.plaintextStoredBytes,
    );
  });

  test('离线批量压缩与回滚还原支持分页（含共享与私有 scope）且幂等无损', () {
    final db = sqlite3.openInMemory();
    addTearDown(db.close);
    ArticleBodies.initialize(db);
    final bodies = ArticleBodies(db);

    final items = <({String scope, String library, String key, String text, bool expectCompress})>[];
    for (var i = 0; i < 5; i++) {
      final shared = i.isEven;
      final library = 'lib-$i';
      final scope = shared ? '' : library;
      final text = i == 2
          ? '短文-$i'
          : List.generate(
              25,
              (j) => '文章 #$i 第 $j 段：用于验证分批游标压缩与无损回滚的正文内容。\n',
            ).join();
      final key = articleBodyKey(text, shared: shared);
      db.execute('INSERT INTO article_objects VALUES (?,?,?)', [scope, key, text]);
      db.execute('INSERT INTO article_grants VALUES (?,?,?,NULL)', [library, key, scope]);
      items.add((
        scope: scope,
        library: library,
        key: key,
        text: text,
        expectCompress: i != 2,
      ));
    }

    final compressed = bodies.compressExisting(batchSize: 2);
    expect(compressed.scanned, 5);
    expect(compressed.converted, 4);
    expect(compressed.skipped, 1);
    expect(compressed.bytesAfter, lessThan(compressed.bytesBefore));

    final statsCompressed = bodies.storageStats();
    expect(statsCompressed.compressedRows, 4);
    expect(statsCompressed.plaintextRows, 1);

    // 再次运行应幂等：仅重扫无法压缩的短文，不再转换任何行
    final compressedAgain = bodies.compressExisting(batchSize: 2);
    expect(compressedAgain.scanned, 1);
    expect(compressedAgain.converted, 0);
    expect(compressedAgain.skipped, 1);

    for (final item in items) {
      expect(bodies.read(item.library, item.key), item.text);
    }

    // 离线回滚还原为明文 TEXT
    final restored = bodies.decompressExisting(batchSize: 2);
    expect(restored.scanned, 4);
    expect(restored.converted, 4);
    expect(restored.bytesAfter, greaterThan(restored.bytesBefore));

    final statsRestored = bodies.storageStats();
    expect(statsRestored.compressedRows, 0);
    expect(statsRestored.plaintextRows, 5);

    for (final item in items) {
      expect(bodies.read(item.library, item.key), item.text);
    }

    expect(() => bodies.compressExisting(batchSize: 0), throwsRangeError);
    expect(() => bodies.decompressExisting(batchSize: 0), throwsRangeError);
  });
}
