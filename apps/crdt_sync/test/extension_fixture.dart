import 'dart:io';

import 'package:crdt_sync/crdt_sync.dart';
import 'package:crdt_sync/src/database.dart';

// 仅供相邻浏览器项目的 Playwright 集成测试。随机回环端口和一次性空库。
Future<void> main() async {
  final directory = await Directory.systemTemp.createTemp('lateron-extension-');
  final path = '${directory.path}/content.sqlite';
  try {
    initializeContentDatabase(path);
    final server = await CrdtServer.open(
      path,
      port: 0,
      authUri: Uri.parse('http://127.0.0.1:1/unused'),
      authorize: (token) async =>
          token == 'Bearer test-only-a' ? 'a' * 64 : null,
    );
    try {
      stdout.writeln('PORT=${server.port}');
      await stdin.drain<void>();
    } finally {
      await server.close();
    }
  } finally {
    await directory.delete(recursive: true);
  }
}
