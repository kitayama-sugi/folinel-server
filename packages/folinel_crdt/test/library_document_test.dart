import 'package:crdt_lf/crdt_lf.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:test/test.dart';

void main() {
  CRDTDocument document() => CRDTDocument(documentId: 'owner');
  test('跨三篇传递身份在更换链接和快照重开后仍然收敛，内部索引不投影', () {
    final doc = document(), other = document();
    addTearDown(doc.dispose);
    addTearDown(other.dispose);
    final handler = libraryHandler(doc);
    handler.dispatchAll([
      rowEvent(
        'library_entries',
        ['c'],
        {'canonical_url': 'url-1'},
        10,
        create: true,
      ),
      rowEvent(
        'library_entries',
        ['b'],
        {'canonical_url': 'url-1', 'source_identity': 's'},
        11,
        create: true,
      ),
      rowEvent(
        'library_entries',
        ['a'],
        {'canonical_url': 'url-2', 'source_identity': 's'},
        12,
        create: true,
      ),
      rowEvent('library_entries', ['b'], {'canonical_url': 'url-3'}, 13),
    ]);
    expect(libraryAliases(handler.value), {'c': 'a', 'b': 'a'});
    final copy = libraryHandler(other);
    other.importSnapshot(Snapshot.fromBytes(doc.takeSnapshot().toBytes()));
    expect(libraryAliases(copy.value), {'c': 'a', 'b': 'a'});
    expect(visibleRow(copy.value, rowKey('library_entries', ['b'])), {
      'canonical_url': 'url-3',
      'source_identity': 's',
    });
  });

  test('迟到操作按原操作 ID 找到整个批次的主键，不包含重放的旧行', () {
    final old = document(), latest = document(), target = document();
    for (final doc in [old, latest, target]) {
      addTearDown(doc.dispose);
    }
    libraryHandler(old).dispatchAll([
      rowEvent('tags', ['a'], {'name': 'a'}, 1, create: true),
      rowEvent('tags', ['b'], {'name': 'b'}, 1, create: true),
    ]);
    libraryHandler(
      latest,
    ).dispatch(rowEvent('tags', ['other'], {'name': 'other'}, 2, create: true));
    final changes = old.exportChanges();
    final handler = libraryHandler(target, track: {changes.single.id});
    target.importChanges(latest.exportChanges());
    expect(touchedLibraryKeys(handler.value), isEmpty);
    target.importChanges(changes);
    expect(touchedLibraryKeys(handler.value), {
      rowKey('tags', ['a']),
      rowKey('tags', ['b']),
    });
  });
  test('大批重放后修改单行不改变旧状态，JSON 快照保持可读', () {
    final doc = document();
    addTearDown(doc.dispose);
    final handler = libraryHandler(doc);
    handler.dispatchAll([
      for (var i = 0; i < 10000; i++)
        rowEvent('tags', [i], {'name': 'tag$i'}, 1, create: true),
    ]);
    final before = handler.value;
    final key = rowKey('tags', [1]);
    final codec = const LibraryDefinition().stateCodec;
    expect(codec.decode(codec.encode(before)).length, 10000);
    handler.dispatch(rowEvent('tags', [1], {'name': 'edited'}, 2));
    expect(before[key]['name'][2], 'tag1');
    expect(handler.value[key]['name'][2], 'edited');
    expect(visibleRows(handler.value).length, 10000);
    expect(() => handler.value.clear(), throwsUnsupportedError);
  });
  test('离线较早保存的想法晚上传，仍显示较晚保存的文字；两种顺序收敛', () {
    for (final reverse in [false, true]) {
      final a = document();
      final b = document();
      final server = document();
      for (final doc in [a, b, server]) {
        libraryHandler(doc);
        addTearDown(doc.dispose);
      }
      final seed = rowEvent(
        'annotations',
        ['selection'],
        {'note': ''},
        100,
        create: true,
      );
      libraryHandler(a).dispatch(seed);
      b.importChanges(a.exportChanges());
      libraryHandler(a)
          .dispatch(rowEvent('annotations', ['selection'], {'note': 'A'}, 200));
      libraryHandler(b)
          .dispatch(rowEvent('annotations', ['selection'], {'note': 'B'}, 300));
      for (final doc in reverse ? [a, b] : [b, a]) {
        server.importChanges(doc.exportChanges());
      }
      a.importChanges(server.exportChanges());
      b.importChanges(server.exportChanges());
      expect(
        visibleRows(libraryHandler(a).value),
        visibleRows(libraryHandler(b).value),
      );
      expect(visibleRows(libraryHandler(a).value).values.single['note'], 'B');
    }
  });
  test('同主键离线各建一条只保留一条，独立字段修改互不覆盖', () {
    final a = document();
    final b = document();
    addTearDown(a.dispose);
    addTearDown(b.dispose);
    libraryHandler(a).dispatch(
      rowEvent('annotations', ['same'], {'color': 'red'}, 100, create: true),
    );
    libraryHandler(b).dispatch(
      rowEvent('annotations', ['same'], {'note': 'idea'}, 110, create: true),
    );
    a.importChanges(b.exportChanges());
    b.importChanges(a.exportChanges());
    final rows = visibleRows(libraryHandler(a).value);
    expect(rows.length, 1);
    expect(rows.values.single, {'color': 'red', 'note': 'idea'});
  });
  test('远端删除不被未上传的编辑复活，快照与剩余变化可重开', () {
    final a = document();
    final b = document();
    final reopened = document();
    for (final doc in [a, b, reopened]) {
      libraryHandler(doc);
      addTearDown(doc.dispose);
    }
    libraryHandler(
      a,
    ).dispatch(rowEvent('tags', ['tag'], {'name': 'one'}, 100, create: true));
    b.importChanges(a.exportChanges());
    libraryHandler(a)
        .dispatch(rowEvent('tags', ['tag'], {'name': 'offline'}, 300));
    libraryHandler(b).dispatch(rowEvent('tags', ['tag'], null, 200));
    a.importChanges(b.exportChanges());
    expect(visibleRows(libraryHandler(a).value), isEmpty);
    final snapshot = a.takeSnapshot(pruneHistory: true);
    reopened.importSnapshot(Snapshot.fromBytes(snapshot.toBytes()));
    expect(visibleRows(libraryHandler(reopened).value), isEmpty);
  });
}
