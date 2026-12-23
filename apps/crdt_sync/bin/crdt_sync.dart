import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crdt_sync/crdt_sync.dart';
import 'package:crdt_sync/src/database.dart';
import 'package:crdt_sync/src/sse_hub.dart';

Future<void> main(List<String> arguments) async {
  final path = Platform.environment['CRDT_DATABASE_PATH'];
  if (path == null || !path.startsWith('/')) {
    stderr.writeln('请配置绝对路径 CRDT_DATABASE_PATH。');
    exitCode = 78;
    return;
  }
  late final CrdtServer server;
  try {
    if (arguments.isNotEmpty) {
      switch (arguments) {
        case ['init']:
          initializeContentDatabase(path);
        case ['check']:
          openContentDatabase(path, checkOnly: true).close();
        case ['storage-stats']:
          stdout.writeln(jsonEncode(inspectContentDatabaseStorage(path)));
        case ['compress-bodies']:
          stdout.writeln(jsonEncode(compressContentBodies(path)));
        case ['compress-bodies', '--vacuum']:
          stdout.writeln(jsonEncode(compressContentBodies(path, vacuum: true)));
        case ['decompress-bodies']:
          stdout.writeln(jsonEncode(decompressContentBodies(path)));
        case ['decompress-bodies', '--vacuum']:
          stdout.writeln(
            jsonEncode(decompressContentBodies(path, vacuum: true)),
          );
        default:
          stderr.writeln(
            '用法：crdt_sync [init|check|storage-stats|compress-bodies [--vacuum]|decompress-bodies [--vacuum]]',
          );
          exitCode = 64;
      }
      return;
    }
    final maxGlobalSseRaw = Platform.environment['CRDT_MAX_GLOBAL_SSE'];
    final maxGlobalSse = maxGlobalSseRaw == null || maxGlobalSseRaw.isEmpty
        ? defaultMaxGlobalSse
        : int.parse(maxGlobalSseRaw);
    final sqliteSynchronous = SqliteSynchronous.parse(
      Platform.environment['CRDT_SQLITE_SYNCHRONOUS'],
    );
    server = await CrdtServer.open(
      path,
      authUri: Uri.parse(
        Platform.environment['CRDT_AUTH_URL'] ??
            'http://127.0.0.1:8787/api/v1/account/library/crdt-access',
      ),
      port: int.parse(Platform.environment['CRDT_PORT'] ?? '8790'),
      maxGlobalSse: maxGlobalSse,
      sqliteSynchronous: sqliteSynchronous,
    );
  } catch (error) {
    stderr.writeln('CRDT 启动或检查失败（${error.runtimeType}），请核对内容库、版本、权限和端口。');
    exitCode = 78;
    return;
  }
  stdout.writeln('Folinel CRDT 已启动。');
  final timer = Timer.periodic(const Duration(minutes: 1), (_) {
    stdout.writeln(
      jsonEncode({'event': 'crdt_metrics', ...server.takeMetricsSnapshot()}),
    );
  });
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
  timer.cancel();
  for (final signal in signals) {
    await signal.cancel();
  }
  await server.close();
}
