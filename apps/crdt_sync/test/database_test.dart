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
}
