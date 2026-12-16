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
}
