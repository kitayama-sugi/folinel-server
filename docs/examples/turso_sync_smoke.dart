import 'dart:io';

import 'package:turso_dart/turso_dart.dart';

// 在新建的临时目录运行。每一步都是独立进程，只使用合成笔记和回环地址。
void main(List<String> args) {
  const actions = {'write', 'push', 'pull'};
  final port = args.length == 2 ? int.tryParse(args.last) : null;
  if (port == null || port < 1 || port > 65535 || !actions.contains(args[0])) {
    stderr.writeln('用法：turso_sync_smoke.dart <write|push|pull> <本地端口>');
    exitCode = 64;
    return;
  }

  final action = args.first;
  final replica = action == 'pull' ? 'B' : 'A';
  final db = connectSync(
    SyncDbConfig(
      'folinel-probe-$replica.db',
      remoteUrl: 'http://127.0.0.1:$port',
      clientName: replica,
      bootstrapIfEmpty: false,
    ),
  );
  final conn = db.connect();
  const expected = '离线批注 🌿';
  if (action == 'write') {
    conn.execute(
      'CREATE TABLE IF NOT EXISTS folinel_probe_note(id TEXT PRIMARY KEY, body TEXT NOT NULL)',
    );
    conn.execute(
      'INSERT INTO folinel_probe_note VALUES (?, ?) ON CONFLICT(id) DO NOTHING',
      params: const Params.positional(['sample', expected]),
    );
    stdout.writeln('A 已将测试批注写入本地。');
    return;
  }

  if (action == 'pull') db.pull();
  final rows = conn.query(
    'SELECT body FROM folinel_probe_note WHERE id = ?',
    params: const Params.positional(['sample']),
  );
  if (rows.length != 1 || rows.single['body'] != expected) {
    throw StateError('副本 $replica 未读到预期的测试批注');
  }
  if (action == 'push') {
    db.push();
    stdout.writeln('A 重开后读到离线批注，推送成功。');
  } else {
    stdout.writeln('B 拉取成功，批注与 A 写入的内容一致。');
  }
}
