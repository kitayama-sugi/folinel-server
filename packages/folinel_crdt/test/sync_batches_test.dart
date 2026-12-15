import 'dart:convert';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:test/test.dart';

void main() {
  test('跨作者依赖即使逆序导出，各页也能独立提交，计入 Base64 和 JSON 开销', () {
    final a = CRDTDocument(documentId: 'test');
    final b = CRDTDocument(documentId: 'test');
    final target = CRDTDocument(documentId: 'test');
    for (final doc in [a, b, target]) {
      libraryHandler(doc);
      addTearDown(doc.dispose);
    }
    for (var i = 1; i <= 6; i++) {
      final author = i.isOdd ? a : b;
      final other = i.isOdd ? b : a;
      libraryHandler(
        author,
      ).dispatch(rowEvent('tags', [i], {'text': '文' * 70000}, i, create: true));
      other.importChanges(author.exportChanges());
    }
    final pages = changeBatches(a.exportChanges().reversed.toList()).toList();
    expect(pages.length, greaterThan(1));
    for (final page in pages) {
      expect(
        utf8.encode(jsonEncode(page)).length,
        lessThanOrEqualTo(syncPageBytes),
      );
      final changes = decodePushRequest(page).changes;
      expect(target.importChanges(changes), changes.length);
    }
    expect(visibleRows(libraryHandler(target).value).length, 6);
  });
  test('片段断点必须连续，校验失败不导入', () {
    final blob = SyncBlob('snapshot', utf8.encode('a' * syncPageBytes));
    final incoming = SyncAssembly();
    expect(incoming.add(blob.chunk(0)), isNull);
    final last = blob.chunk(incoming.length);
    expect(() => SyncAssembly().add(last), throwsFormatException);
    expect(
      () => incoming.add({
        ...last,
        'data': base64Encode(
          utf8.encode('b' * (blob.bytes.length - incoming.length)),
        ),
      }),
      throwsFormatException,
    );
  });
}
