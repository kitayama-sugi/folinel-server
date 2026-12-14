import 'dart:async';
import 'dart:io';

import 'package:crdt_sync/crdt_sync.dart';

Future<void> main(List<String> arguments) async {
  final path = Platform.environment['CRDT_DATABASE_PATH'];
  if (path == null || !path.startsWith('/')) {
    stderr.writeln('请配置绝对路径 CRDT_DATABASE_PATH。');
    exitCode = 78;
    return;
  }
  final server = await CrdtServer.open(
    path,
    authUri: Uri.parse(
      Platform.environment['CRDT_AUTH_URL'] ??
          'http://127.0.0.1:8787/api/v1/account/library/crdt-access',
    ),
    port: int.parse(Platform.environment['CRDT_PORT'] ?? '8790'),
  );
  stdout.writeln('Folinel CRDT 已启动。');
  final done = Completer<void>();
  final signals = [
    ProcessSignal.sigint.watch().listen((_) {
      if (!done.isCompleted) done.complete();
    }),
    ProcessSignal.sigterm.watch().listen((_) {
      if (!done.isCompleted) done.complete();
    }),
  ];
  await done.future;
  for (final signal in signals) {
    await signal.cancel();
  }
  await server.close();
}
