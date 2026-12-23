import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crdt_sync/src/loadtest_client.dart';

Future<void> main(List<String> args) async {
  late final LoadTestConfig config;
  try {
    config = parseLoadTestArgs(args);
  } on FormatException catch (error) {
    if (error.message == 'USAGE') {
      stderr.writeln(loadTestUsage());
      exitCode = 0;
      return;
    }
    stderr.writeln(
      jsonEncode({
        'type': 'error',
        'code': 'invalid_arguments',
        'message': error.message,
        'usage': loadTestUsage(),
      }),
    );
    exitCode = 2;
    return;
  }

  // 预先验证账号文件与 CA 证书，避免进入运行态后抛未归类异常。
  late final List<LoadTestAccount> accounts;
  try {
    createVerifiedSecurityContext(config);
    accounts = loadAccountsFile(config.accountsPath, limit: config.users);
  } on FormatException catch (error) {
    stderr.writeln(
      jsonEncode({
        'type': 'error',
        'code': 'invalid_configuration',
        'message': error.message,
      }),
    );
    exitCode = 2;
    return;
  } catch (error) {
    stderr.writeln(
      jsonEncode({
        'type': 'error',
        'code': classifyError(error),
        'message': '初始化压测配置或证书失败',
      }),
    );
    exitCode = 2;
    return;
  }

  final runner = LoadTestRunner(
    config,
    accounts: accounts,
    onProgress: (progress) {
      stderr.writeln(jsonEncode(progress));
    },
  );

  final signalSubs = <StreamSubscription<ProcessSignal>>[];
  void attachSignal(ProcessSignal signal, String reason) {
    try {
      signalSubs.add(
        signal.watch().listen((_) {
          runner.requestStop(reason: reason);
        }),
      );
    } catch (_) {
      // 部分受限运行环境不支持监听某类信号，忽略即可。
    }
  }

  attachSignal(ProcessSignal.sigint, 'sigint');
  attachSignal(ProcessSignal.sigterm, 'sigterm');

  try {
    final report = await runner.run();
    stdout.writeln(const JsonEncoder.withIndent('  ').convert(report));

    final status = report['status'] as Map<String, Object?>? ?? const {};
    final consistency =
        report['consistency'] as Map<String, Object?>? ?? const {};
    final drill = report['reconnectDrill'] as Map<String, Object?>? ?? const {};

    final aborted = status['aborted'] == true;
    final hasConsistencyError =
        (consistency['failures'] as int? ?? 0) > 0 ||
        (consistency['bodyFailures'] as int? ?? 0) > 0 ||
        (consistency['extensionSnapshotFailures'] as int? ?? 0) > 0 ||
        (drill['consistencyFailures'] as int? ?? 0) > 0;
    exitCode = (aborted || hasConsistencyError) ? 1 : 0;
  } catch (error) {
    stderr.writeln(
      jsonEncode({
        'type': 'error',
        'code': classifyError(error),
        'message': '压测执行异常终止',
      }),
    );
    exitCode = 1;
  } finally {
    for (final sub in signalSubs) {
      await sub.cancel();
    }
    await stdout.flush();
    await stderr.flush();
  }
  // 所有业务清理、信号取消和输出刷新已完成；强制结束残留平台网络句柄。
  exit(exitCode);
}
