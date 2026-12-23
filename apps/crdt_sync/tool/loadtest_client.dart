import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:folinel_crdt/folinel_crdt.dart';

const _allowedLoadtestHost = '72.18.200.218';
const _allowedLoadtestPort = 18843;
const _localLoopbackHost = '127.0.0.1';
const _gzipThresholdBytes = 1024;
const _syntheticMarkdownBytes = 20 * 1024;
const _localCompactionThreshold = 256;

final _uuidV4Pattern = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);

/// 压测场景：仅保持双设备 SSE 空闲连接，或执行完整原生 CRDT 混合读写同步。
enum LoadTestScenario {
  idle,
  mixed;

  static LoadTestScenario parse(String value) => switch (value) {
    'idle' => LoadTestScenario.idle,
    'mixed' => LoadTestScenario.mixed,
    _ => throw FormatException('不支持的 scenario：$value（仅允许 idle 或 mixed）'),
  };
}

/// 压测账号配置（来自 0600 凭据文件；令牌仅留在内存，不写入任何日志或报告）。
final class LoadTestAccount {
  const LoadTestAccount({
    required this.userId,
    required this.libraryId,
    required this.bearerA,
    required this.bearerB,
  });

  final String userId;
  final String libraryId;
  final String bearerA;
  final String bearerB;

  String bearerForDevice(int index) => index == 0 ? bearerA : bearerB;

  @override
  String toString() =>
      'LoadTestAccount(userId: $userId, libraryId: ${libraryId.substring(0, min(8, libraryId.length))}...)';
}

/// 压测运行参数。
final class LoadTestConfig {
  const LoadTestConfig({
    required this.accountsPath,
    required this.baseUri,
    required this.users,
    required this.steadySeconds,
    required this.intervalSeconds,
    required this.rampSeconds,
    required this.reportPath,
    required this.scenario,
    required this.runId,
    this.caPath,
    this.maxInflight = 16,
    this.connectConcurrency = 8,
    this.progressInterval = const Duration(seconds: 30),
    this.sseWakeTimeout = const Duration(seconds: 10),
    this.httpTimeout = const Duration(seconds: 15),
    this.sseConnectTimeout = const Duration(seconds: 15),
    this.maxRetries = 5,
    this.retryBaseDelay = const Duration(milliseconds: 100),
    this.reconnectRatio = 0.05,
    this.extensionCheckEvery = 20,
    this.randomSeed,
  });

  final String accountsPath;
  final String? caPath;
  final Uri baseUri;
  final int users;
  final int steadySeconds;
  final double intervalSeconds;
  final double rampSeconds;
  final String reportPath;
  final LoadTestScenario scenario;
  final String runId;
  final int maxInflight;
  final int connectConcurrency;
  final Duration progressInterval;
  final Duration sseWakeTimeout;
  final Duration httpTimeout;
  final Duration sseConnectTimeout;
  final int maxRetries;
  final Duration retryBaseDelay;
  final double reconnectRatio;
  final int extensionCheckEvery;
  final int? randomSeed;
}

/// 生成符合服务端校验规则的小写 RFC4122 UUID v4。
String generateUuidV4([Random? random]) {
  final rng = random ?? Random.secure();
  final bytes = Uint8List(16);
  for (var i = 0; i < 16; i++) {
    bytes[i] = rng.nextInt(256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = StringBuffer();
  for (var i = 0; i < 16; i++) {
    if (i == 4 || i == 6 || i == 8 || i == 10) hex.write('-');
    hex.write(bytes[i].toRadixString(16).padLeft(2, '0'));
  }
  return hex.toString();
}

/// 严格校验压测目标地址：仅允许隔离压测主机 72.18.200.218:18843 或本地 127.0.0.1 非 443 端口。
Uri validateBaseUri(String raw, {String? caPath}) {
  final uri = Uri.tryParse(raw.trim());
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
    throw const FormatException('--base 不是合法 URL');
  }
  if (uri.hasQuery || uri.hasFragment || uri.userInfo.isNotEmpty) {
    throw const FormatException('--base 不得包含查询参数、片段或用户信息');
  }
  if (uri.path.isNotEmpty && uri.path != '/') {
    throw const FormatException('--base 不得包含额外路径');
  }
  final scheme = uri.scheme.toLowerCase();
  if (scheme != 'http' && scheme != 'https') {
    throw const FormatException('--base 仅支持 https 或本地 http');
  }
  if (uri.port == 443 || (!uri.hasPort && scheme == 'https')) {
    throw const FormatException('拒绝连接 443 正式端口');
  }
  if (uri.host == _allowedLoadtestHost) {
    if (scheme != 'https' || uri.port != _allowedLoadtestPort) {
      throw const FormatException('远端压测地址必须为 https://72.18.200.218:18843');
    }
  } else if (uri.host == _localLoopbackHost) {
    if (!uri.hasPort || uri.port <= 0 || uri.port == 443) {
      throw const FormatException('本地测试地址必须指定非 443 端口');
    }
  } else {
    throw FormatException(
      '拒绝未授权的目标主机：${uri.host}（仅允许 72.18.200.218:18843 或 127.0.0.1 本地测试端口）',
    );
  }
  if (scheme == 'https') {
    if (caPath == null || caPath.trim().isEmpty) {
      throw const FormatException('HTTPS 目标必须通过 --ca 指定独立 CA 根证书文件');
    }
  }
  return Uri(scheme: scheme, host: uri.host, port: uri.port);
}

/// 解析命令行参数（不依赖传递包 args）。
LoadTestConfig parseLoadTestArgs(List<String> args) {
  final values = <String, String>{};
  var i = 0;
  while (i < args.length) {
    final token = args[i];
    if (token == '--help' || token == '-h') {
      throw const FormatException('USAGE');
    }
    if (!token.startsWith('--')) {
      throw FormatException('未知位置参数：$token');
    }
    final eq = token.indexOf('=');
    late final String key;
    late final String value;
    if (eq > 2) {
      key = token.substring(2, eq);
      value = token.substring(eq + 1);
      i += 1;
    } else {
      key = token.substring(2);
      if (i + 1 >= args.length) {
        throw FormatException('参数 --$key 缺少取值');
      }
      value = args[i + 1];
      i += 2;
    }
    const allowed = {
      'accounts',
      'ca',
      'base',
      'users',
      'seconds',
      'interval',
      'ramp-seconds',
      'report',
      'scenario',
      'run-id',
      'max-inflight',
      'connect-concurrency',
      'progress-seconds',
      'reconnect-ratio',
    };
    if (!allowed.contains(key)) {
      throw FormatException('不支持的参数：--$key');
    }
    values[key] = value;
  }

  String requiredString(String key) {
    final value = values[key]?.trim();
    if (value == null || value.isEmpty) {
      throw FormatException('缺少必填参数：--$key');
    }
    return value;
  }

  int parsePositiveInt(String key, {int? defaultValue}) {
    final raw = values[key];
    if (raw == null) {
      if (defaultValue != null) return defaultValue;
      throw FormatException('缺少必填参数：--$key');
    }
    final parsed = int.tryParse(raw);
    if (parsed == null || parsed <= 0) {
      throw FormatException('--$key 必须为正整数');
    }
    return parsed;
  }

  double parseDouble(
    String key, {
    double? defaultValue,
    bool allowZero = false,
  }) {
    final raw = values[key];
    if (raw == null) {
      if (defaultValue != null) return defaultValue;
      throw FormatException('缺少必填参数：--$key');
    }
    final parsed = double.tryParse(raw);
    if (parsed == null ||
        parsed.isNaN ||
        parsed.isInfinite ||
        (allowZero ? parsed < 0 : parsed <= 0)) {
      throw FormatException(allowZero ? '--$key 必须为非负数字' : '--$key 必须为正数');
    }
    return parsed;
  }

  final accountsPath = requiredString('accounts');
  final caPath = values['ca']?.trim();
  final baseUri = validateBaseUri(requiredString('base'), caPath: caPath);
  final users = parsePositiveInt('users');
  final steadySeconds = parsePositiveInt('seconds');
  final scenario = LoadTestScenario.parse(requiredString('scenario'));
  final intervalSeconds = parseDouble(
    'interval',
    defaultValue: scenario == LoadTestScenario.idle ? 60.0 : null,
  );
  final rampSeconds = parseDouble(
    'ramp-seconds',
    defaultValue: 0.0,
    allowZero: true,
  );
  final reportPath = requiredString('report');
  final runId = (values['run-id']?.trim().isNotEmpty == true)
      ? values['run-id']!.trim()
      : 'run-${DateTime.now().toUtc().millisecondsSinceEpoch}';
  final maxInflight = parsePositiveInt('max-inflight', defaultValue: 16);
  final connectConcurrency = parsePositiveInt(
    'connect-concurrency',
    defaultValue: 8,
  );
  final progressSeconds = parsePositiveInt(
    'progress-seconds',
    defaultValue: 30,
  );
  final reconnectRatio = parseDouble(
    'reconnect-ratio',
    defaultValue: 0.05,
    allowZero: true,
  );
  if (reconnectRatio > 1.0) {
    throw const FormatException('--reconnect-ratio 必须位于 [0, 1]');
  }

  return LoadTestConfig(
    accountsPath: accountsPath,
    caPath: (caPath == null || caPath.isEmpty) ? null : caPath,
    baseUri: baseUri,
    users: users,
    steadySeconds: steadySeconds,
    intervalSeconds: intervalSeconds,
    rampSeconds: rampSeconds,
    reportPath: reportPath,
    scenario: scenario,
    runId: runId,
    maxInflight: maxInflight,
    connectConcurrency: connectConcurrency,
    progressInterval: Duration(seconds: progressSeconds),
    reconnectRatio: reconnectRatio,
  );
}

String loadTestUsage() =>
    '用法：dart run tool/loadtest.dart '
    '--accounts <path> [--ca <root.crt>] --base <https://72.18.200.218:18843> '
    '--users <N> --seconds <S> --interval <sec> --ramp-seconds <sec> '
    '--report <report.json> --scenario <idle|mixed> --run-id <id> '
    '[--max-inflight 16] [--connect-concurrency 8]';

String _normalizeBearer(String token) {
  final trimmed = token.trim();
  if (trimmed.isEmpty) {
    throw const FormatException('账号 bearer 令牌为空');
  }
  return trimmed.startsWith('Bearer ') ? trimmed : 'Bearer $trimmed';
}

/// 读取压测账号凭据 JSON 数组，校验每个账号至少拥有两个独立会话令牌。
List<LoadTestAccount> loadAccountsFile(String path, {required int limit}) {
  final file = File(path);
  if (!file.existsSync()) {
    throw const FormatException('账号凭据文件不存在');
  }
  final decoded = jsonDecode(file.readAsStringSync());
  if (decoded is! List) {
    throw const FormatException('账号凭据文件必须为 JSON 数组');
  }
  if (decoded.length < limit) {
    throw FormatException('账号凭据数量不足：需要 $limit 个，实际仅 ${decoded.length} 个');
  }
  final accounts = <LoadTestAccount>[];
  final seenUsers = <String>{};
  for (var i = 0; i < limit; i++) {
    final item = decoded[i];
    if (item is! Map) {
      throw FormatException('第 $i 项账号格式无效');
    }
    final userId = item['userId'];
    final libraryId = item['libraryId'];
    final bearers = item['bearers'];
    if (userId is! String || userId.trim().isEmpty) {
      throw FormatException('第 $i 项账号缺少有效 userId');
    }
    if (libraryId is! String || libraryId.trim().isEmpty) {
      throw FormatException('第 $i 项账号缺少有效 libraryId');
    }
    if (!seenUsers.add(userId)) {
      throw FormatException('账号列表包含重复 userId：$userId');
    }
    if (bearers is! List || bearers.length < 2) {
      throw FormatException('第 $i 项账号必须提供至少 2 个独立会话 bearer');
    }
    final rawA = bearers[0];
    final rawB = bearers[1];
    if (rawA is! String || rawB is! String) {
      throw FormatException('第 $i 项账号 bearer 类型无效');
    }
    final bearerA = _normalizeBearer(rawA);
    final bearerB = _normalizeBearer(rawB);
    if (bearerA == bearerB) {
      throw FormatException('第 $i 项账号的两个会话 bearer 必须独立不同');
    }
    accounts.add(
      LoadTestAccount(
        userId: userId.trim(),
        libraryId: libraryId.trim(),
        bearerA: bearerA,
        bearerB: bearerB,
      ),
    );
  }
  return accounts;
}

/// 固定桶内存有界直方图（微秒输入，毫秒输出，O(1) 空间支持千万级样本）。
///
/// - 桶 0..63：0..16ms 线性分桶（步长 250us）
/// - 组 1..18：16ms..4194s 按 2 倍指数分组，每组 16 个线性子桶（相对误差 <= 3.125%）
/// - 末桶：溢出桶（>= 4194.304s）
final class LatencyHistogram {
  static const int _linearBuckets = 64;
  static const int _linearStepUs = 250;
  static const int _linearMaxUs = _linearBuckets * _linearStepUs; // 16_000 us
  static const int _expGroups = 18;
  static const int _subBuckets = 16;
  static const int bucketCount = _linearBuckets + _expGroups * _subBuckets + 1;

  final Uint64List _buckets = Uint64List(bucketCount);
  int _count = 0;
  int _sumUs = 0;
  int _minUs = 0;
  int _maxUs = 0;

  int get count => _count;
  int get minUs => _minUs;
  int get maxUs => _maxUs;

  void recordMicros(int micros) {
    final value = micros < 0 ? 0 : micros;
    if (_count == 0) {
      _minUs = value;
      _maxUs = value;
    } else {
      if (value < _minUs) _minUs = value;
      if (value > _maxUs) _maxUs = value;
    }
    _count++;
    _sumUs += value;
    _buckets[_bucketFor(value)]++;
  }

  int _bucketFor(int us) {
    if (us < _linearMaxUs) {
      return us ~/ _linearStepUs;
    }
    var group = 0;
    var low = _linearMaxUs;
    while (group < _expGroups) {
      final high = low << 1;
      if (us < high) {
        final step = (high - low) ~/ _subBuckets;
        final sub = (us - low) ~/ step;
        return _linearBuckets + group * _subBuckets + sub;
      }
      low = high;
      group++;
    }
    return bucketCount - 1;
  }

  (int, int) _bucketBoundsUs(int index) {
    if (index < _linearBuckets) {
      final low = index * _linearStepUs;
      return (low, low + _linearStepUs);
    }
    if (index == bucketCount - 1) {
      final low = _linearMaxUs << _expGroups;
      return (low, max(low, _maxUs));
    }
    final offset = index - _linearBuckets;
    final group = offset ~/ _subBuckets;
    final sub = offset % _subBuckets;
    final groupLow = _linearMaxUs << group;
    final step = groupLow ~/ _subBuckets;
    final low = groupLow + sub * step;
    return (low, low + step);
  }

  /// 计算分位值（毫秒），按桶内线性插值并钳制在真实 [min, max]。
  double percentileMs(double quantile) {
    if (_count == 0) return 0.0;
    final q = quantile.clamp(0.0, 1.0);
    if (q == 0.0) return _roundMs(_minUs / 1000.0);
    if (q == 1.0) return _roundMs(_maxUs / 1000.0);
    final rank = q * _count;
    var cumulative = 0;
    for (var i = 0; i < bucketCount; i++) {
      final freq = _buckets[i];
      if (freq == 0) continue;
      final next = cumulative + freq;
      if (next >= rank) {
        final (low, high) = _bucketBoundsUs(i);
        final fraction = (rank - cumulative) / freq;
        final estimateUs = (low + (high - low) * fraction).clamp(
          _minUs.toDouble(),
          _maxUs.toDouble(),
        );
        return _roundMs(estimateUs / 1000.0);
      }
      cumulative = next;
    }
    return _roundMs(_maxUs / 1000.0);
  }

  Map<String, Object?> toJson() => {
    'count': _count,
    'min': _count == 0 ? 0.0 : _roundMs(_minUs / 1000.0),
    'max': _count == 0 ? 0.0 : _roundMs(_maxUs / 1000.0),
    'mean': _count == 0 ? 0.0 : _roundMs(_sumUs / _count / 1000.0),
    'p50': percentileMs(0.50),
    'p95': percentileMs(0.95),
    'p99': percentileMs(0.99),
  };

  static double _roundMs(double value) => (value * 100).round() / 100;
}

/// 异步信号量，用于限制本机 HTTP 在途并发数与建连并发数。
final class AsyncSemaphore {
  AsyncSemaphore(this.limit) : assert(limit > 0);

  final int limit;
  int _inUse = 0;
  final List<Completer<void>> _waiters = [];

  int get inUse => _inUse;

  Future<T> run<T>(Future<T> Function() action) async {
    await acquire();
    try {
      return await action();
    } finally {
      release();
    }
  }

  Future<void> acquire() {
    if (_inUse < limit) {
      _inUse++;
      return Future<void>.value();
    }
    final completer = Completer<void>();
    _waiters.add(completer);
    return completer.future;
  }

  void release() {
    if (_waiters.isNotEmpty) {
      final next = _waiters.removeAt(0);
      next.complete();
      return;
    }
    if (_inUse > 0) _inUse--;
  }
}

final class EndpointStats {
  int attempts = 0;
  int attemptFailures = 0;
  int finalFailures = 0;
  int retries = 0;
  final Map<String, int> statusDistribution = {};
  final LatencyHistogram latency = LatencyHistogram();

  void recordAttempt(String statusKey, int elapsedUs, {required bool ok}) {
    attempts++;
    if (!ok) attemptFailures++;
    statusDistribution[statusKey] = (statusDistribution[statusKey] ?? 0) + 1;
    latency.recordMicros(elapsedUs);
  }

  Map<String, Object?> toJson() => {
    'attempts': attempts,
    'attemptFailures': attemptFailures,
    'finalFailures': finalFailures,
    'retries': retries,
    'statusDistribution': Map<String, int>.of(statusDistribution),
    'latencyMs': latency.toJson(),
  };
}

final class OperationTypeStats {
  int total = 0;
  int succeeded = 0;
  int failed = 0;

  Map<String, Object?> toJson() => {
    'total': total,
    'succeeded': succeeded,
    'failed': failed,
  };
}

/// 压测全量聚合指标（零原始响应体、零令牌、零异常堆栈，内存有界）。
final class LoadTestStats {
  int httpAttempts = 0;
  int httpAttemptFailures = 0;
  int httpFinalFailures = 0;
  int httpRetries = 0;
  int steadyHttpAttempts = 0;
  final Map<String, int> httpStatusDistribution = {};
  final LatencyHistogram httpLatency = LatencyHistogram();
  final Map<String, EndpointStats> endpoints = {};

  int sseConnectAttempts = 0;
  int sseReady = 0;
  int sseConnectFailures = 0;
  int sseActive = 0;
  int sseDrillDisconnected = 0;
  int ssePeakActive = 0;
  int sseUnexpectedDisconnects = 0;
  int sseReconnectAttempts = 0;
  int sseReconnectSuccesses = 0;
  int sseReconnectFailures = 0;
  int sseNotificationsReceived = 0;
  int sseMissedNotifications = 0;
  final Map<String, int> sseStatusDistribution = {};
  final LatencyHistogram sseConnectLatency = LatencyHistogram();

  final successfulOperationAccounts = <int>{};
  int operationsTotal = 0;
  int operationsSucceeded = 0;
  int operationsFailed = 0;
  final Map<String, OperationTypeStats> operationsByType = {};

  int consistencyChecks = 0;
  int consistencyFailures = 0;
  int bodyChecks = 0;
  int bodyFailures = 0;
  int extensionSnapshotChecks = 0;
  int extensionSnapshotFailures = 0;
  final Map<String, int> consistencyFailureReasons = {};

  final LatencyHistogram e2eSyncLatency = LatencyHistogram();

  int reconnectDrillTargetAccounts = 0;
  int reconnectDrillAttemptedAccounts = 0;
  int reconnectDrillDisconnectedDevices = 0;
  int reconnectDrillReconnectedDevices = 0;
  int reconnectDrillRecoveredAccounts = 0;
  int reconnectDrillFailedAccounts = 0;
  int reconnectDrillConsistencyChecks = 0;
  int reconnectDrillConsistencyFailures = 0;

  bool inSteadyPhase = false;

  EndpointStats _endpoint(String name) =>
      endpoints.putIfAbsent(name, EndpointStats.new);

  void recordHttpAttempt({
    required String endpoint,
    required String statusKey,
    required int elapsedUs,
    required bool ok,
  }) {
    httpAttempts++;
    if (inSteadyPhase) steadyHttpAttempts++;
    if (!ok) httpAttemptFailures++;
    httpStatusDistribution[statusKey] =
        (httpStatusDistribution[statusKey] ?? 0) + 1;
    httpLatency.recordMicros(elapsedUs);
    _endpoint(endpoint).recordAttempt(statusKey, elapsedUs, ok: ok);
  }

  void recordHttpRetry(String endpoint) {
    httpRetries++;
    _endpoint(endpoint).retries++;
  }

  void recordHttpFinalFailure(String endpoint) {
    httpFinalFailures++;
    _endpoint(endpoint).finalFailures++;
  }

  void recordSseReady({required int elapsedUs, required bool isReconnect}) {
    sseConnectLatency.recordMicros(elapsedUs);
    sseStatusDistribution['200'] = (sseStatusDistribution['200'] ?? 0) + 1;
    sseReady++;
    if (isReconnect) sseReconnectSuccesses++;
    sseActive++;
    if (sseActive > ssePeakActive) ssePeakActive = sseActive;
  }

  void recordSseConnectFailure({
    required String statusKey,
    required int elapsedUs,
    required bool isReconnect,
  }) {
    sseConnectLatency.recordMicros(elapsedUs);
    sseStatusDistribution[statusKey] =
        (sseStatusDistribution[statusKey] ?? 0) + 1;
    sseConnectFailures++;
    if (isReconnect) sseReconnectFailures++;
  }

  void recordSseClosed({required bool unexpected}) {
    if (sseActive > 0) sseActive--;
    if (unexpected) sseUnexpectedDisconnects++;
  }

  void recordOperation(String type, {required bool ok}) {
    operationsTotal++;
    final bucket = operationsByType.putIfAbsent(type, OperationTypeStats.new);
    bucket.total++;
    if (ok) {
      operationsSucceeded++;
      bucket.succeeded++;
    } else {
      operationsFailed++;
      bucket.failed++;
    }
  }

  void recordConsistency({required bool ok, String? reason}) {
    consistencyChecks++;
    if (!ok) {
      consistencyFailures++;
      final key = reason ?? 'mismatch';
      consistencyFailureReasons[key] =
          (consistencyFailureReasons[key] ?? 0) + 1;
    }
  }

  void recordBodyCheck({required bool ok, String? reason}) {
    bodyChecks++;
    if (!ok) {
      bodyFailures++;
      final key = reason ?? 'body_mismatch';
      consistencyFailureReasons[key] =
          (consistencyFailureReasons[key] ?? 0) + 1;
    }
  }
}

bool isRetryableLoadtestTransportError(Object error) {
  if (error is HandshakeException) {
    // Dart 官方 TLS 层明确报告的握手 EOF；不放宽证书校验失败。
    return error.message == 'Connection terminated during handshake';
  }
  return error is TimeoutException ||
      error is SocketException ||
      error is HttpException;
}

/// 将任意异常归类为安全的固定错误标签，避免原始错误文本或正文/凭据外泄。
String classifyError(Object error) {
  if (error is TimeoutException) return 'timeout';
  if (error is HandshakeException || error is TlsException) return 'tls_error';
  if (error is SocketException) return 'socket_error';
  if (error is HttpException) return 'http_error';
  if (error is FormatException) return 'format_error';
  if (error is _ClientStoppedException) return 'client_stopped';
  return 'unknown_error';
}

final class _ClientStoppedException implements Exception {
  const _ClientStoppedException();
}

final class _HttpFailureException implements Exception {
  const _HttpFailureException(this.statusCode, this.category);
  final int? statusCode;
  final String category;
}

/// 生成恰好 20 KiB（20480 UTF-8 字节）的合成私有 Markdown 正文及对应首段引文锚点。
({
  String markdown,
  String firstBlock,
  String quote,
  List<Map<String, Object?>> anchors,
})
buildSyntheticMarkdown({
  required String runId,
  required int accountIndex,
  required int articleSeq,
  int targetBytes = _syntheticMarkdownBytes,
}) {
  final firstBlock =
      'Synthetic Folinel CRDT loadtest block for run $runId account $accountIndex article $articleSeq with deterministic UTF-8 content.';
  final quote = firstBlock.substring(0, 48);
  final anchors = <Map<String, Object?>>[
    {'block': 0, 'start': 0, 'end': quote.length, 'text': firstBlock},
  ];
  final buffer = StringBuffer()
    ..writeln('# Loadtest Article $articleSeq ($runId)')
    ..writeln()
    ..writeln(firstBlock)
    ..writeln();
  const line =
      'Folinel native CRDT synchronization verification paragraph with markdown formatting, **bold**, _italic_, and `inline_code` tokens.\n';
  var section = 1;
  while (utf8.encode(buffer.toString()).length < targetBytes) {
    buffer
      ..writeln('## Section $section')
      ..write(line)
      ..writeln();
    section++;
  }
  final encoded = utf8.encode(buffer.toString());
  final trimmed = encoded.length == targetBytes
      ? utf8.decode(encoded)
      : utf8.decode(encoded.sublist(0, targetBytes));
  return (
    markdown: trimmed,
    firstBlock: firstBlock,
    quote: quote,
    anchors: anchors,
  );
}

/// 单篇文章的完整压测生命周期状态（在 A/B 设备之间串行推进）。
final class SyntheticArticleState {
  SyntheticArticleState({
    required this.entryId,
    required this.canonicalUrl,
    required this.bodyKey,
    required this.markdown,
    required this.title,
    required this.firstBlock,
    required this.quote,
    required this.anchors,
    required this.annotationId,
  });

  final String entryId;
  final String canonicalUrl;
  final String bodyKey;
  final String markdown;
  String title;
  final String firstBlock;
  final String quote;
  final List<Map<String, Object?>> anchors;
  final String annotationId;

  bool highlightCreated = false;
  bool highlightVisible = false;
  String highlightColor = 'yellow';
  String highlightStyle = 'background';
  String latestThought = '';
  String articleNote = '';
  bool noteCreated = false;
  int stepIndex = 0;
}

/// 根据配置创建真实证书校验的 SecurityContext（绝不跳过证书验证）。
SecurityContext? createVerifiedSecurityContext(LoadTestConfig config) {
  if (config.baseUri.scheme != 'https') return null;
  final caPath = config.caPath;
  if (caPath == null || caPath.isEmpty) {
    throw const FormatException('HTTPS 目标缺少 --ca 根证书路径');
  }
  final file = File(caPath);
  if (!file.existsSync()) {
    throw const FormatException('指定的 CA 根证书文件不存在');
  }
  final context = SecurityContext(withTrustedRoots: false);
  context.setTrustedCertificates(caPath);
  return context;
}

/// 共享的压测 HTTP/SSE 传输层（单 Isolate 异步 IO；不设置 badCertificateCallback）。
final class LoadTestTransport {
  LoadTestTransport(this.config, this.stats, this._random) {
    final context = createVerifiedSecurityContext(config);
    apiClient = HttpClient(context: context)
      ..maxConnectionsPerHost = config.maxInflight + 4
      ..idleTimeout = const Duration(seconds: 15)
      ..connectionTimeout = config.httpTimeout;
    // SSE 专用 HttpClient 不限同主机连接数，以便单 Isolate 维持 2000+ 长连接。
    sseClient = HttpClient(context: context)
      ..maxConnectionsPerHost = null
      ..idleTimeout = const Duration(seconds: 15)
      ..connectionTimeout = config.sseConnectTimeout;
    inflightSemaphore = AsyncSemaphore(config.maxInflight);
    connectSemaphore = AsyncSemaphore(config.connectConcurrency);
  }

  final LoadTestConfig config;
  final LoadTestStats stats;
  final Random _random;
  late final HttpClient apiClient;
  late final HttpClient sseClient;
  late final AsyncSemaphore inflightSemaphore;
  late final AsyncSemaphore connectSemaphore;

  bool _stopped = false;
  final Completer<void> _stopCompleter = Completer<void>();

  bool get isStopped => _stopped;
  Future<void> get onStop => _stopCompleter.future;

  void stop() {
    if (_stopped) return;
    _stopped = true;
    if (!_stopCompleter.isCompleted) _stopCompleter.complete();
  }

  Future<void> sleep(Duration duration) async {
    if (_stopped || duration <= Duration.zero) return;
    await Future.any<void>([Future<void>.delayed(duration), onStop]);
  }

  void close() {
    stop();
    apiClient.close(force: true);
    sseClient.close(force: true);
  }

  Duration _retryDelay(int attempt, HttpHeaders? headers) {
    final retryAfter = headers?.value(HttpHeaders.retryAfterHeader);
    if (retryAfter != null) {
      final seconds = int.tryParse(retryAfter.trim());
      if (seconds != null && seconds > 0) {
        return Duration(milliseconds: min(seconds * 1000, 5000));
      }
    }
    final baseMs = config.retryBaseDelay.inMilliseconds;
    final expMs = min(baseMs * (1 << min(attempt, 6)), 4000);
    final jitterMs = (expMs * (0.5 + _random.nextDouble() * 0.5)).round();
    return Duration(milliseconds: max(10, jitterMs));
  }

  static bool _isRetryableStatus(int statusCode) =>
      statusCode == HttpStatus.tooManyRequests ||
      statusCode == HttpStatus.internalServerError ||
      statusCode == HttpStatus.badGateway ||
      statusCode == HttpStatus.serviceUnavailable ||
      statusCode == HttpStatus.gatewayTimeout;

  Future<({int statusCode, Map<String, Object?>? json})> getHealth() async {
    for (var attempt = 0; ; attempt++) {
      if (_stopped) throw const _ClientStoppedException();
      try {
        final result = await inflightSemaphore.run(() async {
          final watch = Stopwatch()..start();
          HttpClientRequest? request;
          try {
            request = await apiClient
                .getUrl(config.baseUri.resolve('/health'))
                .timeout(config.httpTimeout);
            final response = await request.close().timeout(config.httpTimeout);
            final bodyBytes = await _readBoundedBytes(response);
            watch.stop();
            stats.recordHttpAttempt(
              endpoint: 'health',
              statusKey: '${response.statusCode}',
              elapsedUs: watch.elapsedMicroseconds,
              ok: response.statusCode == HttpStatus.ok,
            );
            final decoded = response.statusCode == HttpStatus.ok
                ? jsonDecode(utf8.decode(bodyBytes))
                : null;
            return (
              statusCode: response.statusCode,
              json: decoded is Map<String, Object?> ? decoded : null,
            );
          } catch (error) {
            request?.abort();
            watch.stop();
            stats.recordHttpAttempt(
              endpoint: 'health',
              statusKey: classifyError(error),
              elapsedUs: watch.elapsedMicroseconds,
              ok: false,
            );
            rethrow;
          }
        });
        if (result.statusCode != HttpStatus.ok) {
          if (_isRetryableStatus(result.statusCode) &&
              attempt < config.maxRetries &&
              !_stopped) {
            stats.recordHttpRetry('health');
            await sleep(_retryDelay(attempt, null));
            continue;
          }
          stats.recordHttpFinalFailure('health');
        }
        return result;
      } catch (error) {
        if (_stopped) throw const _ClientStoppedException();
        if (isRetryableLoadtestTransportError(error) &&
            attempt < config.maxRetries) {
          stats.recordHttpRetry('health');
          await sleep(_retryDelay(attempt, null));
          continue;
        }
        stats.recordHttpFinalFailure('health');
        throw _HttpFailureException(null, classifyError(error));
      }
    }
  }

  /// 带本机并发限制、gzip 压缩以及 429/5xx 随机退避重试的 JSON POST 请求。
  Future<({int statusCode, Map<String, Object?>? json})> postJson({
    required String endpointName,
    required String path,
    required String bearer,
    required String clientId,
    required Map<String, Object?> payload,
    bool alwaysGzip = false,
    bool allowConflict = false,
  }) async {
    final rawBytes = utf8.encode(jsonEncode(payload));
    final useGzip = alwaysGzip || rawBytes.length >= _gzipThresholdBytes;
    final bodyBytes = useGzip ? gzip.encode(rawBytes) : rawBytes;

    for (var attempt = 0; ; attempt++) {
      if (_stopped) throw const _ClientStoppedException();
      final result = await inflightSemaphore
          .run<
            ({
              int? statusCode,
              Map<String, Object?>? json,
              bool retryable,
              HttpHeaders? headers,
              String category,
            })
          >(() async {
            if (_stopped) throw const _ClientStoppedException();
            final watch = Stopwatch()..start();
            HttpClientRequest? request;
            try {
              request = await apiClient
                  .postUrl(config.baseUri.resolve(path))
                  .timeout(config.httpTimeout);
              request.headers.set(HttpHeaders.authorizationHeader, bearer);
              request.headers.set(
                HttpHeaders.contentTypeHeader,
                'application/json',
              );
              request.headers.set(syncProtocolHeader, syncProtocolVersion);
              request.headers.set(syncClientHeader, clientId);
              if (useGzip) {
                request.headers.set(HttpHeaders.contentEncodingHeader, 'gzip');
              }
              request.add(bodyBytes);
              final response = await request.close().timeout(
                config.httpTimeout,
              );
              final respBytes = await _readBoundedBytes(response);
              watch.stop();
              final status = response.statusCode;
              final ok =
                  status >= 200 && status < 300 ||
                  (allowConflict && status == HttpStatus.conflict);
              stats.recordHttpAttempt(
                endpoint: endpointName,
                statusKey: '$status',
                elapsedUs: watch.elapsedMicroseconds,
                ok: ok,
              );
              Map<String, Object?>? decoded;
              if (respBytes.isNotEmpty) {
                try {
                  final raw = jsonDecode(utf8.decode(respBytes));
                  if (raw is Map) {
                    decoded = raw.cast<String, Object?>();
                  }
                } catch (_) {
                  if (ok) {
                    return (
                      statusCode: status,
                      json: null,
                      retryable: false,
                      headers: response.headers,
                      category: 'format_error',
                    );
                  }
                }
              }
              return (
                statusCode: status,
                json: decoded,
                retryable: _isRetryableStatus(status),
                headers: response.headers,
                category: '$status',
              );
            } catch (error) {
              watch.stop();
              try {
                request?.abort();
              } catch (_) {}
              if (_stopped || error is _ClientStoppedException) {
                throw const _ClientStoppedException();
              }
              final cat = classifyError(error);
              stats.recordHttpAttempt(
                endpoint: endpointName,
                statusKey: cat,
                elapsedUs: watch.elapsedMicroseconds,
                ok: false,
              );
              final retryable = isRetryableLoadtestTransportError(error);
              return (
                statusCode: null,
                json: null,
                retryable: retryable,
                headers: null,
                category: cat,
              );
            }
          });

      final status = result.statusCode;
      if (status != null &&
          ((status >= 200 && status < 300) ||
              (allowConflict && status == HttpStatus.conflict))) {
        if (result.category == 'format_error') {
          stats.recordHttpFinalFailure(endpointName);
          throw const _HttpFailureException(200, 'format_error');
        }
        return (statusCode: status, json: result.json);
      }

      if (result.retryable && attempt < config.maxRetries && !_stopped) {
        stats.recordHttpRetry(endpointName);
        await sleep(_retryDelay(attempt, result.headers));
        continue;
      }

      stats.recordHttpFinalFailure(endpointName);
      throw _HttpFailureException(status, result.category);
    }
  }

  Future<Uint8List> _readBoundedBytes(HttpClientResponse response) async {
    final builder = BytesBuilder(copy: false);
    await for (final chunk in response.timeout(config.httpTimeout)) {
      builder.add(chunk);
    }
    return builder.takeBytes();
  }
}

final class _VersionWaiter {
  _VersionWaiter(this.target, this.completer);
  final VersionVector target;
  final Completer<void> completer;
}

/// 纯内存原生 CRDT 虚拟设备（每账号两台，各自独立 PeerId、Bearer 和 UUID v4 syncClientId）。
final class CrdtDeviceClient {
  CrdtDeviceClient({
    required this.account,
    required this.deviceIndex,
    required this.transport,
    required Random random,
  }) : syncClientId = generateUuidV4(random),
       _doc = CRDTDocument(
         documentId: account.libraryId,
         peerId: PeerId.generate(),
       ) {
    assert(_uuidV4Pattern.hasMatch(syncClientId));
    _handler = libraryHandler(_doc);
  }

  final LoadTestAccount account;
  final int deviceIndex;
  final LoadTestTransport transport;
  final String syncClientId;

  CRDTDocument _doc;
  late CRDTAggregateHandler<LibraryState, LibraryEvent> _handler;
  VersionVector? _serverVersion;
  final SyncAssembly _incoming = SyncAssembly();
  final Map<String, String> _knownBodies = {};

  bool _pullInProgress = false;
  bool _pullAgain = false;
  Future<void>? _activePull;
  final List<_VersionWaiter> _versionWaiters = [];

  HttpClientRequest? _sseRequest;
  StreamSubscription<String>? _sseSub;
  bool _sseReady = false;
  bool _sseIntentionalClose = false;
  bool _sseReconnectScheduled = false;
  int _sseNotificationCount = 0;
  bool _disposed = false;

  String get bearer => account.bearerForDevice(deviceIndex);
  CRDTDocument get document => _doc;
  CRDTAggregateHandler<LibraryState, LibraryEvent> get handler => _handler;
  PeerId get peerId => _doc.peerId;
  bool get isSseReady => _sseReady;
  int get sseNotificationCount => _sseNotificationCount;

  bool hasVersion(VersionVector target) =>
      _doc.getVersionVector().isStrictlyNewerOrEqualThan(target);

  /// 本地写入一组行事件（全部写入聚合为一条官方 CRDT Change）。
  VersionVector applyLocalEvents(List<LibraryEvent> events) {
    _handler.dispatchAll(events);
    return _doc.getVersionVector();
  }

  /// 缓存当前活跃正文用于 409 missingBody 补传；文章删除后应释放。
  void rememberBody(String key, String markdown) {
    _knownBodies[key] = markdown;
  }

  void forgetBody(String key) {
    _knownBodies.remove(key);
  }

  /// 上传私有 Markdown 正文（body/put，强制 gzip）。
  Future<String> putBody(String markdown) async {
    final key = articleBodyKey(markdown, shared: false);
    final res = await transport.postJson(
      endpointName: 'body_put',
      path: '/api/v1/account/library/crdt/body/put',
      bearer: bearer,
      clientId: syncClientId,
      payload: {'key': key, 'markdown': markdown},
      alwaysGzip: true,
    );
    if (res.json?['key'] != key) {
      throw const FormatException('body/put 响应键不匹配');
    }
    return key;
  }

  /// 拉取并校验 Markdown 正文（body/get，核对摘要与共享前缀）。
  Future<String?> getBody(String key) async {
    final res = await transport.postJson(
      endpointName: 'body_get',
      path: '/api/v1/account/library/crdt/body/get',
      bearer: bearer,
      clientId: syncClientId,
      payload: {'key': key},
      alwaysGzip: true,
    );
    final markdown = res.json?['markdown'];
    if (markdown is! String) return null;
    final expectedKey = articleBodyKey(markdown, shared: key.startsWith('s1:'));
    if (expectedKey != key) {
      throw const FormatException('body/get 正文摘要校验失败');
    }
    return markdown;
  }

  /// 只读查询扩展快照接口，仅作抽样一致性补充，不用于替代原生同步。
  Future<Map<String, Object?>?> readExtensionSnapshot() async {
    final res = await transport.postJson(
      endpointName: 'extension_snapshot',
      path: '/api/v1/account/library/crdt/extension',
      bearer: bearer,
      clientId: syncClientId,
      payload: const {},
    );
    return res.json;
  }

  /// 使用官方 CRDT 分页编码推送本地增量（支持分片续传和 409 missingBody 补传）。
  Future<VersionVector> pushPending() async {
    final pending = _doc.exportChangesNewerThan(
      _serverVersion ?? VersionVector({}),
    );
    if (pending.isEmpty) return _doc.getVersionVector();

    for (var missingRetry = 0; missingRetry < 2; missingRetry++) {
      var needReupload = false;
      var resumeAt = 0;
      for (final page in changeBatches(pending, chunks: true)) {
        if (_disposed || transport.isStopped) {
          throw const _ClientStoppedException();
        }
        final chunk = page['chunk'] as Map<String, Object?>?;
        if (chunk != null && (chunk['offset'] as int) < resumeAt) continue;
        final res = await transport.postJson(
          endpointName: 'push',
          path: '/api/v1/account/library/crdt/push',
          bearer: bearer,
          clientId: syncClientId,
          payload: page,
          allowConflict: true,
        );
        if (res.statusCode == HttpStatus.conflict) {
          final missing = checkedBodyKey(res.json?['missingBody']);
          final known = _knownBodies[missing];
          if (known == null || missingRetry > 0) {
            throw const _HttpFailureException(409, 'missing_body');
          }
          await putBody(known);
          needReupload = true;
          break;
        }
        final json = res.json;
        if (json == null) throw const FormatException('push 响应缺少 JSON');
        final next = json['nextOffset'];
        if (chunk != null && next is int) {
          if (next <= (chunk['offset'] as int) ||
              next >= (chunk['total'] as int) ||
              next % syncChunkBytes != 0) {
            throw const FormatException('分片续传偏移无效');
          }
          resumeAt = next;
          continue;
        }
        resumeAt = 0;
        final decoded = decodePushResponse(json);
        _serverVersion =
            _serverVersion?.merged(decoded.versionVector) ??
            decoded.versionVector;
      }
      if (!needReupload) break;
    }

    final confirmed = _serverVersion;
    if (confirmed == null || pending.newerThan(confirmed).isNotEmpty) {
      throw const FormatException('本地变更推送未确认');
    }
    return _doc.getVersionVector();
  }

  /// 串行执行原生分页拉取（同一设备绝不并发 pull；并发触发自动合并为一次续拉）。
  Future<void> pull() {
    if (_disposed || transport.isStopped) return Future<void>.value();
    if (_pullInProgress) {
      _pullAgain = true;
      return _activePull ?? Future<void>.value();
    }
    _pullInProgress = true;
    final future = _runPullLoop();
    _activePull = future;
    return future;
  }

  Future<void> _runPullLoop() async {
    try {
      do {
        _pullAgain = false;
        await _pullPagesOnce();
        _resolveVersionWaiters();
      } while (_pullAgain && !_disposed && !transport.isStopped);
    } finally {
      _pullInProgress = false;
      _activePull = null;
    }
  }

  Future<void> _pullPagesOnce() async {
    while (!_disposed && !transport.isStopped) {
      final before = _doc.getVersionVector();
      final res = await transport.postJson(
        endpointName: 'pull',
        path: '/api/v1/account/library/crdt/pull',
        bearer: bearer,
        clientId: syncClientId,
        payload: encodePullRequest(
          versionVector: before,
          paged: true,
          cursor: _incoming.cursor,
        ),
      );
      final json = res.json;
      if (json == null) throw const FormatException('pull 响应缺少 JSON');

      final chunk = json['chunk'];
      if (chunk is Map) {
        final typedChunk = chunk.cast<String, Object?>();
        if (typedChunk['offset'] == 0) _incoming.clear();
        final bytes = _incoming.add(typedChunk);
        if (bytes == null) continue;
        final isSnapshot = typedChunk['kind'] == 'snapshot';
        _applyRemote(
          snapshot: isSnapshot ? Snapshot.fromBytes(bytes) : null,
          changes: isSnapshot ? const [] : [Change.fromBytes(bytes)],
        );
      } else {
        _incoming.clear();
        final payload = decodePullResponse(json);
        if (payload.snapshot != null || payload.changes.isNotEmpty) {
          _applyRemote(snapshot: payload.snapshot, changes: payload.changes);
        }
        if (json['more'] != true) {
          if (!_doc.getVersionVector().isStrictlyNewerOrEqualThan(
            payload.versionVector,
          )) {
            throw const FormatException('拉取结束后版本向量落后于服务端');
          }
          _serverVersion =
              _serverVersion?.merged(payload.versionVector) ??
              payload.versionVector;
          return;
        }
      }
      if (before.isStrictlyNewerOrEqualThan(_doc.getVersionVector())) {
        throw const FormatException('分页拉取未推进本地版本向量');
      }
    }
  }

  void _applyRemote({Snapshot? snapshot, required List<Change> changes}) {
    if (snapshot != null && _doc.snapshot?.id != snapshot.id) {
      if (!_doc.getVersionVector().isStrictlyNewerOrEqualThan(
        snapshot.versionVector,
      )) {
        final next = rebaseLibrary(_doc, snapshot);
        _doc.dispose();
        _doc = next;
        _handler = libraryHandler(_doc);
      }
    }
    if (changes.isEmpty) return;
    final pending = <OperationId, Change>{
      for (final change in changes.newerThan(_doc.getVersionVector()))
        change.id: change,
    }.values.toList();
    if (pending.isEmpty) return;
    final applied = _doc.importChanges(pending);
    if (applied != pending.length) {
      throw const FormatException('远端同步变更导入不完整');
    }
  }

  /// 全部本地变更都已提交至服务端且日志超过阈值时，安全重建快照裁剪历史，保持 2000 副本内存平稳。
  void compactLocalHistoryIfIdle({int threshold = _localCompactionThreshold}) {
    if (_disposed || _pullInProgress) return;
    final serverVersion = _serverVersion;
    if (serverVersion == null) return;
    final changes = _doc.exportChanges();
    if (changes.length <= threshold) return;
    if (_doc.exportChangesNewerThan(serverVersion).isNotEmpty) return;

    final before = _doc.getVersionVector();
    final compacted = CRDTDocument(
      documentId: _doc.documentId,
      peerId: _doc.peerId,
    );
    try {
      libraryHandler(compacted);
      final applied = compacted.import(
        snapshot: _doc.snapshot,
        changes: changes,
      );
      if (applied != changes.length) {
        compacted.dispose();
        return;
      }
      compacted.takeSnapshot();
      final after = compacted.getVersionVector();
      if (!before.isStrictlyNewerOrEqualThan(after) ||
          !after.isStrictlyNewerOrEqualThan(before)) {
        compacted.dispose();
        return;
      }
      _doc.dispose();
      _doc = compacted;
      _handler = libraryHandler(_doc);
    } catch (_) {
      compacted.dispose();
    }
  }

  /// 等待本地文档同步至不低于目标版本（由 SSE 唤醒的 pull 推进）。
  Future<bool> waitForVersion(VersionVector target, Duration timeout) async {
    if (hasVersion(target)) return true;
    final completer = Completer<void>();
    final waiter = _VersionWaiter(target, completer);
    _versionWaiters.add(waiter);
    try {
      await Future.any<void>([
        completer.future,
        Future<void>.delayed(timeout),
        transport.onStop,
      ]);
      return hasVersion(target);
    } finally {
      _versionWaiters.remove(waiter);
    }
  }

  void _resolveVersionWaiters() {
    if (_versionWaiters.isEmpty) return;
    final current = _doc.getVersionVector();
    for (var i = _versionWaiters.length - 1; i >= 0; i--) {
      final waiter = _versionWaiters[i];
      if (current.isStrictlyNewerOrEqualThan(waiter.target)) {
        _versionWaiters.removeAt(i);
        if (!waiter.completer.isCompleted) waiter.completer.complete();
      }
    }
  }

  /// 建立 SSE 长连接，仅在收到服务端首帧（如 `: connected`）后计为 ready。
  Future<bool> connectSse({bool isReconnect = false}) =>
      _connectSse(isReconnect: isReconnect, attempt: 0);

  Future<bool> _connectSse({
    required bool isReconnect,
    required int attempt,
  }) async {
    if (_disposed || transport.isStopped) return false;
    await disconnectSse(intentional: true);
    _sseIntentionalClose = false;
    transport.stats.sseConnectAttempts++;
    if (isReconnect) transport.stats.sseReconnectAttempts++;

    final watch = Stopwatch()..start();
    HttpClientRequest? request;
    StreamSubscription<String>? sub;
    try {
      request = await transport.sseClient
          .getUrl(
            transport.config.baseUri.resolve(
              '/api/v1/account/library/crdt/events',
            ),
          )
          .timeout(transport.config.sseConnectTimeout);
      _sseRequest = request;
      request.headers.set(HttpHeaders.authorizationHeader, bearer);
      request.headers.set(syncProtocolHeader, syncProtocolVersion);
      request.headers.set(syncClientHeader, syncClientId);
      request.headers.set(HttpHeaders.acceptHeader, 'text/event-stream');
      final response = await request.close().timeout(
        transport.config.sseConnectTimeout,
      );
      _sseRequest = null;

      if (response.statusCode != HttpStatus.ok) {
        watch.stop();
        try {
          await response.drain<void>().timeout(const Duration(seconds: 2));
        } catch (_) {}
        transport.stats.recordSseConnectFailure(
          statusKey: '${response.statusCode}',
          elapsedUs: watch.elapsedMicroseconds,
          isReconnect: isReconnect,
        );
        return false;
      }

      final ready = Completer<bool>();
      sub = response
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen(
            (line) {
              if (!_sseReady &&
                  (line == ': connected' || line == 'event: update')) {
                _sseReady = true;
                watch.stop();
                transport.stats.recordSseReady(
                  elapsedUs: watch.elapsedMicroseconds,
                  isReconnect: isReconnect,
                );
                if (!ready.isCompleted) ready.complete(true);
              }
              if (line == 'event: update') {
                _sseNotificationCount++;
                transport.stats.sseNotificationsReceived++;
                unawaited(_handleSseUpdate());
              }
            },
            onError: (Object _) {
              if (!ready.isCompleted) ready.complete(false);
              _onSseClosed();
            },
            onDone: () {
              if (!ready.isCompleted) ready.complete(false);
              _onSseClosed();
            },
            cancelOnError: true,
          );
      _sseSub = sub;

      final becameReady = await ready.future.timeout(
        transport.config.sseConnectTimeout,
        onTimeout: () => false,
      );
      if (!becameReady) {
        watch.stop();
        final wasReady = _sseReady;
        await disconnectSse(intentional: true);
        if (!wasReady) {
          transport.stats.recordSseConnectFailure(
            statusKey: 'sse_no_ready_frame',
            elapsedUs: watch.elapsedMicroseconds,
            isReconnect: isReconnect,
          );
        }
        return false;
      }
      return true;
    } catch (error) {
      watch.stop();
      try {
        request?.abort();
      } catch (_) {}
      _sseRequest = null;
      await sub?.cancel();
      if (identical(_sseSub, sub)) _sseSub = null;
      final cat = classifyError(error);
      transport.stats.recordSseConnectFailure(
        statusKey: cat,
        elapsedUs: watch.elapsedMicroseconds,
        isReconnect: isReconnect,
      );
      // 初次连接最多补试两次；保留每次失败统计，不重试证书错误。
      if (!isReconnect &&
          attempt < 2 &&
          !_disposed &&
          !transport.isStopped &&
          isRetryableLoadtestTransportError(error)) {
        await transport.sleep(Duration(milliseconds: 500 * (1 << attempt)));
        return _connectSse(isReconnect: false, attempt: attempt + 1);
      }
      return false;
    }
  }

  Future<void> _handleSseUpdate() async {
    if (_disposed || transport.isStopped) return;
    try {
      await pull();
    } catch (_) {
      // 拉取失败已由 transport 计入 HTTP 指标；业务操作或一致性校验也会显式计入失败。
    }
  }

  void _onSseClosed() {
    final wasReady = _sseReady;
    _sseReady = false;
    _sseSub = null;
    if (!wasReady) return;
    final unexpected =
        !_sseIntentionalClose && !_disposed && !transport.isStopped;
    transport.stats.recordSseClosed(unexpected: unexpected);
    if (unexpected && !_sseReconnectScheduled) {
      _sseReconnectScheduled = true;
      unawaited(_reconnectUnexpectedDrop());
    }
  }

  Future<void> _reconnectUnexpectedDrop() async {
    try {
      for (var attempt = 0; attempt < 3; attempt++) {
        if (_disposed || transport.isStopped || _sseIntentionalClose) return;
        await transport.sleep(Duration(milliseconds: 500 * (1 << attempt)));
        if (_disposed || transport.isStopped || _sseIntentionalClose) return;
        final ok = await transport.connectSemaphore.run(
          () => connectSse(isReconnect: true),
        );
        if (ok) {
          try {
            await pull();
          } catch (_) {}
          return;
        }
      }
    } finally {
      _sseReconnectScheduled = false;
    }
  }

  Future<void> disconnectSse({required bool intentional}) async {
    _sseIntentionalClose = intentional;
    final req = _sseRequest;
    _sseRequest = null;
    if (req != null) {
      try {
        req.abort();
      } catch (_) {}
    }
    final sub = _sseSub;
    _sseSub = null;
    final wasReady = _sseReady;
    _sseReady = false;
    if (sub != null) {
      try {
        await sub.cancel().timeout(const Duration(seconds: 2));
      } catch (_) {}
    }
    if (wasReady) {
      transport.stats.recordSseClosed(unexpected: !intentional);
    }
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    await disconnectSse(intentional: true);
    for (final waiter in _versionWaiters) {
      if (!waiter.completer.isCompleted) waiter.completer.complete();
    }
    _versionWaiters.clear();
    _knownBodies.clear();
    _doc.dispose();
  }
}

/// 计算单条批注在原生投影层的最新想法文本（按 edited_micros DESC, writer DESC）。
String resolveLatestThought(
  Map<String, Map<String, dynamic>> rows,
  String annotationId,
) {
  Map<String, dynamic>? latest;
  for (final entry in rows.entries) {
    if (!entry.key.startsWith('["thought_texts",')) continue;
    final row = entry.value;
    if (row['annotation_id'] != annotationId) continue;
    if (latest == null) {
      latest = row;
      continue;
    }
    final curMicros = row['edited_micros'] as int? ?? 0;
    final oldMicros = latest['edited_micros'] as int? ?? 0;
    if (curMicros > oldMicros ||
        (curMicros == oldMicros &&
            (row['writer'] as String? ?? '').compareTo(
                  latest['writer'] as String? ?? '',
                ) >
                0)) {
      latest = row;
    }
  }
  if (latest != null) return latest['body'] as String? ?? '';
  final ann = rows[rowKey('annotations', [annotationId])];
  return ann?['note'] as String? ?? '';
}

/// 深度比对两个 JSON 兼容对象是否完全等价。
bool deepEquals(Object? a, Object? b) {
  if (identical(a, b)) return true;
  if (a is Map && b is Map) {
    if (a.length != b.length) return false;
    for (final key in a.keys) {
      if (!b.containsKey(key) || !deepEquals(a[key], b[key])) return false;
    }
    return true;
  }
  if (a is List && b is List) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!deepEquals(a[i], b[i])) return false;
    }
    return true;
  }
  return a == b;
}

/// 单个压测账号的双设备协调器（同账号操作严格串行、A/B 交替写入、双端一致性校验）。
final class AccountWorker {
  AccountWorker({
    required this.index,
    required this.account,
    required this.transport,
    required this.random,
  }) : deviceA = CrdtDeviceClient(
         account: account,
         deviceIndex: 0,
         transport: transport,
         random: random,
       ),
       deviceB = CrdtDeviceClient(
         account: account,
         deviceIndex: 1,
         transport: transport,
         random: random,
       );

  final int index;
  final LoadTestAccount account;
  final LoadTestTransport transport;
  final Random random;
  final CrdtDeviceClient deviceA;
  final CrdtDeviceClient deviceB;

  int _lastSavedMicros = 0;
  int _nextDeviceIndex = 0;
  int _articleSeq = 0;
  int _opSeq = 0;
  SyntheticArticleState? _activeArticle;
  Future<void> _serialChain = Future<void>.value();

  int _nextSavedMicros() {
    final now = DateTime.now().microsecondsSinceEpoch;
    _lastSavedMicros = now > _lastSavedMicros ? now : _lastSavedMicros + 1;
    return _lastSavedMicros;
  }

  /// 同账号所有写操作、重连演练均进入串行队列，避免同账号并发覆盖互相干扰。
  Future<T> runSerialized<T>(Future<T> Function() action) {
    final completer = Completer<T>();
    _serialChain = _serialChain.then((_) async {
      try {
        completer.complete(await action());
      } catch (error, stackTrace) {
        completer.completeError(error, stackTrace);
      }
    });
    return completer.future;
  }

  /// 初始化两台设备：原生分页拉取（兼容已有快照）并建立双路 SSE。
  Future<({int readyCount, int failedCount})> initialize() async {
    var ready = 0;
    var failed = 0;
    for (final device in [deviceA, deviceB]) {
      if (transport.isStopped) break;
      final ok = await transport.connectSemaphore.run(() async {
        try {
          await device.pull();
        } catch (_) {
          // 初始 pull 失败已记录在 HTTP 指标，计为该设备建连失败。
          transport.stats.sseConnectAttempts++;
          transport.stats.recordSseConnectFailure(
            statusKey: 'init_pull_failed',
            elapsedUs: 0,
            isReconnect: false,
          );
          return false;
        }
        return device.connectSse(isReconnect: false);
      });
      if (ok) {
        ready++;
      } else {
        failed++;
      }
    }
    return (readyCount: ready, failedCount: failed);
  }

  /// 执行一次交替业务变更并校验对端 SSE 唤醒拉取与最终状态一致性。
  Future<void> executeNextMutation() => runSerialized(() async {
    if (transport.isStopped) return;
    final actor = _nextDeviceIndex == 0 ? deviceA : deviceB;
    final peer = _nextDeviceIndex == 0 ? deviceB : deviceA;
    _nextDeviceIndex = 1 - _nextDeviceIndex;

    final article = _activeArticle;
    final step = article?.stepIndex ?? 0;
    final opType = switch (step) {
      0 => 'create_article',
      1 => 'update_title',
      2 => 'add_highlight',
      3 => 'update_highlight_color',
      4 => 'update_thought',
      5 => 'update_thought',
      6 => 'update_note',
      7 => 'remove_highlight',
      _ => 'delete_article',
    };

    try {
      // 确保操作前操作方已同步对端可见状态，避免上一轮部分失败引发脏起点。
      if (actor.document
          .exportChangesNewerThan(actor._serverVersion ?? VersionVector({}))
          .isNotEmpty) {
        await actor.pushPending();
      }
      if (!actor.hasVersion(peer.document.getVersionVector())) {
        await actor.pull();
      }

      final prevPeerNotifications = peer.sseNotificationCount;
      final e2eWatch = Stopwatch()..start();
      late final VersionVector pushedVersion;
      var checkBodyOnPeer = false;
      var checkExtensionSnapshot = false;
      SyntheticArticleState? deletedArticle;

      switch (step) {
        case 0:
          pushedVersion = await _doCreateArticle(actor);
          checkBodyOnPeer = true;
        case 1:
          pushedVersion = await _doUpdateTitle(actor, article!);
        case 2:
          pushedVersion = await _doAddHighlight(actor, article!);
        case 3:
          pushedVersion = await _doUpdateHighlightColor(actor, article!);
        case 4:
        case 5:
          pushedVersion = await _doUpdateThought(actor, article!, step);
        case 6:
          pushedVersion = await _doUpdateNote(actor, article!);
          _opSeq++;
          checkExtensionSnapshot =
              transport.config.extensionCheckEvery > 0 &&
              ((_opSeq - 1) % transport.config.extensionCheckEvery == 0);
        case 7:
          pushedVersion = await _doRemoveHighlight(actor, article!);
        default:
          deletedArticle = article!;
          pushedVersion = await _doDeleteArticle(actor, article);
      }

      // 等待对端通过 SSE 通知触发原生分页 pull 收敛；超时记录丢通知并做兜底拉取。
      final convergedBySse = await peer.waitForVersion(
        pushedVersion,
        transport.config.sseWakeTimeout,
      );
      if (transport.isStopped) return;
      final gotNotification = peer.sseNotificationCount > prevPeerNotifications;
      if (!convergedBySse || !gotNotification) {
        if (!gotNotification) {
          transport.stats.sseMissedNotifications++;
        }
        await peer.pull();
      }
      e2eWatch.stop();
      transport.stats.e2eSyncLatency.recordMicros(e2eWatch.elapsedMicroseconds);

      if (checkBodyOnPeer && _activeArticle != null) {
        await verifyPeerBody(
          peer,
          _activeArticle!.bodyKey,
          _activeArticle!.markdown,
        );
      }

      _verifyConsistency(
        expectedArticle: deletedArticle == null ? _activeArticle : null,
        deletedEntryId: deletedArticle?.entryId,
      );

      if (checkExtensionSnapshot && _activeArticle != null) {
        await _verifyExtensionSnapshot(peer, _activeArticle!);
      }

      if (deletedArticle != null) {
        deviceA.forgetBody(deletedArticle.bodyKey);
        deviceB.forgetBody(deletedArticle.bodyKey);
        _activeArticle = null;
        deviceA.compactLocalHistoryIfIdle();
        deviceB.compactLocalHistoryIfIdle();
      } else if (_activeArticle != null) {
        _activeArticle!.stepIndex = step + 1;
      }

      transport.stats.recordOperation(opType, ok: true);
      transport.stats.successfulOperationAccounts.add(index);
    } on _ClientStoppedException {
      return;
    } catch (_) {
      transport.stats.recordOperation(opType, ok: false);
      // 失败后保持状态与文档同步；如果创建失败则清理未生效的本地文章引用。
      if (step == 0 && _activeArticle != null) {
        final rows = visibleRows(libraryView(deviceA.handler.value).rows);
        if (rows[rowKey('library_entries', [_activeArticle!.entryId])] ==
            null) {
          _activeArticle = null;
        }
      }
    }
  });

  Future<VersionVector> _doCreateArticle(CrdtDeviceClient actor) async {
    _articleSeq++;
    final seq = _articleSeq;
    final entryId = generateUuidV4(random);
    final url =
        'https://loadtest.whispera.ink/${transport.config.runId}/u$index/a$seq';
    final synth = buildSyntheticMarkdown(
      runId: transport.config.runId,
      accountIndex: index,
      articleSeq: seq,
    );
    final bodyKey = await actor.putBody(synth.markdown);
    actor.rememberBody(bodyKey, synth.markdown);

    final savedMicros = _nextSavedMicros();
    final nowSec = savedMicros ~/ 1000000;
    final title = 'Loadtest Article #$seq';
    final annId = selectionKey(entryId, synth.quote, synth.anchors);

    actor.applyLocalEvents([
      rowEvent(
        'library_entries',
        [entryId],
        {
          'id': entryId,
          'canonical_url': url,
          'source_identity': null,
          'title': title,
          'summary': 'Synthetic loadtest summary #$seq',
          'author': 'loadtest-u$index',
          'cover_url': null,
          'kind': 'article',
          'saved_at': nowSec,
          'updated_at': nowSec,
          'body_revision': generateUuidV4(random),
          'is_read': 0,
          'is_starred': 0,
          'is_archived': 0,
        },
        savedMicros,
        create: true,
      ),
      rowEvent(
        'content_bodies',
        [entryId],
        {
          'entry_id': entryId,
          'body_key': bodyKey,
          'result_json': jsonEncode({'schemaVersion': 1, 'canonicalUrl': url}),
        },
        savedMicros,
        create: true,
      ),
    ]);

    final version = await actor.pushPending();
    _activeArticle = SyntheticArticleState(
      entryId: entryId,
      canonicalUrl: url,
      bodyKey: bodyKey,
      markdown: synth.markdown,
      title: title,
      firstBlock: synth.firstBlock,
      quote: synth.quote,
      anchors: synth.anchors,
      annotationId: annId,
    );
    return version;
  }

  Future<VersionVector> _doUpdateTitle(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    final nextTitle = '${article.title} [updated-d${actor.deviceIndex}]';
    actor.applyLocalEvents([
      rowEvent(
        'library_entries',
        [article.entryId],
        {'title': nextTitle, 'updated_at': savedMicros ~/ 1000000},
        savedMicros,
      ),
    ]);
    final version = await actor.pushPending();
    article.title = nextTitle;
    return version;
  }

  Future<VersionVector> _doAddHighlight(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    actor.applyLocalEvents([
      rowEvent(
        'annotations',
        [article.annotationId],
        {
          'id': article.annotationId,
          'entry_id': article.entryId,
          'body_key': article.bodyKey,
          'quote': article.quote,
          'anchors_json': jsonEncode(article.anchors),
          'style': 'background',
          'color': 'yellow',
          'has_highlight': 1,
          'note': '',
          'created_at': savedMicros ~/ 1000000,
        },
        savedMicros,
        create: true,
      ),
    ]);
    final version = await actor.pushPending();
    article.highlightCreated = true;
    article.highlightVisible = true;
    article.highlightColor = 'yellow';
    article.highlightStyle = 'background';
    return version;
  }

  Future<VersionVector> _doUpdateHighlightColor(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    const nextColor = 'green';
    const nextStyle = 'wavy';
    actor.applyLocalEvents([
      rowEvent(
        'annotations',
        [article.annotationId],
        {'color': nextColor, 'style': nextStyle, 'has_highlight': 1},
        savedMicros,
      ),
    ]);
    final version = await actor.pushPending();
    article.highlightColor = nextColor;
    article.highlightStyle = nextStyle;
    article.highlightVisible = true;
    return version;
  }

  Future<VersionVector> _doUpdateThought(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
    int step,
  ) async {
    final savedMicros = _nextSavedMicros();
    final thought =
        'Thought step $step by device ${actor.deviceIndex} at $savedMicros';
    final writer = actor.peerId.toString();
    actor.applyLocalEvents([
      rowEvent(
        'thought_texts',
        [article.annotationId, writer],
        {
          'annotation_id': article.annotationId,
          'writer': writer,
          'edited_micros': savedMicros,
          'body': thought,
        },
        savedMicros,
        create: true,
      ),
    ]);
    final version = await actor.pushPending();
    article.latestThought = thought;
    return version;
  }

  Future<VersionVector> _doUpdateNote(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    final note = 'Article note by device ${actor.deviceIndex} at $savedMicros';
    actor.applyLocalEvents([
      rowEvent(
        'article_notes',
        [article.entryId],
        {
          'entry_id': article.entryId,
          'body': note,
          'edited_micros': savedMicros,
        },
        savedMicros,
        create: true,
      ),
    ]);
    final version = await actor.pushPending();
    article.articleNote = note;
    article.noteCreated = true;
    return version;
  }

  Future<VersionVector> _doRemoveHighlight(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    final writer = actor.peerId.toString();
    actor.applyLocalEvents([
      rowEvent(
        'annotations',
        [article.annotationId],
        {'has_highlight': 0},
        savedMicros,
      ),
      rowEvent(
        'thought_texts',
        [article.annotationId, writer],
        {
          'annotation_id': article.annotationId,
          'writer': writer,
          'edited_micros': savedMicros,
          'body': '',
        },
        savedMicros,
        create: true,
      ),
    ]);
    final version = await actor.pushPending();
    article.highlightVisible = false;
    article.latestThought = '';
    return version;
  }

  Future<VersionVector> _doDeleteArticle(
    CrdtDeviceClient actor,
    SyntheticArticleState article,
  ) async {
    final savedMicros = _nextSavedMicros();
    final rows = visibleRows(libraryView(actor.handler.value).rows);
    final events = <LibraryEvent>[
      rowEvent('library_entries', [article.entryId], null, savedMicros),
      rowEvent('content_bodies', [article.entryId], null, savedMicros),
    ];
    if (rows.containsKey(rowKey('article_notes', [article.entryId]))) {
      events.add(
        rowEvent('article_notes', [article.entryId], null, savedMicros),
      );
    }
    if (rows.containsKey(rowKey('annotations', [article.annotationId]))) {
      events.add(
        rowEvent('annotations', [article.annotationId], null, savedMicros),
      );
    }
    for (final entry in rows.entries) {
      if (!entry.key.startsWith('["thought_texts",')) continue;
      if (entry.value['annotation_id'] == article.annotationId) {
        final writer = entry.value['writer'];
        if (writer is String) {
          events.add(
            rowEvent(
              'thought_texts',
              [article.annotationId, writer],
              null,
              savedMicros,
            ),
          );
        }
      }
    }
    actor.applyLocalEvents(events);
    return actor.pushPending();
  }

  Future<void> verifyPeerBody(
    CrdtDeviceClient peer,
    String bodyKey,
    String expectedMarkdown,
  ) async {
    try {
      final fetched = await peer.getBody(bodyKey);
      if (fetched == null) {
        transport.stats.recordBodyCheck(ok: false, reason: 'body_not_found');
      } else if (fetched != expectedMarkdown) {
        transport.stats.recordBodyCheck(
          ok: false,
          reason: 'body_content_mismatch',
        );
      } else {
        transport.stats.recordBodyCheck(ok: true);
      }
    } on _ClientStoppedException {
      rethrow;
    } catch (_) {
      if (transport.isStopped) throw const _ClientStoppedException();
      transport.stats.recordBodyCheck(ok: false, reason: 'body_fetch_error');
    }
  }

  bool _verifyConsistency({
    SyntheticArticleState? expectedArticle,
    String? deletedEntryId,
  }) {
    final rowsA = visibleRows(libraryView(deviceA.handler.value).rows);
    final rowsB = visibleRows(libraryView(deviceB.handler.value).rows);
    if (!deepEquals(rowsA, rowsB)) {
      transport.stats.recordConsistency(ok: false, reason: 'rows_diverged');
      return false;
    }

    if (deletedEntryId != null) {
      if (rowsA.containsKey(rowKey('library_entries', [deletedEntryId])) ||
          rowsA.containsKey(rowKey('content_bodies', [deletedEntryId])) ||
          rowsA.containsKey(rowKey('article_notes', [deletedEntryId]))) {
        transport.stats.recordConsistency(
          ok: false,
          reason: 'deleted_article_still_visible',
        );
        return false;
      }
    }

    if (expectedArticle != null) {
      final entryRow =
          rowsA[rowKey('library_entries', [expectedArticle.entryId])];
      final bodyRow =
          rowsA[rowKey('content_bodies', [expectedArticle.entryId])];
      if (entryRow == null ||
          entryRow['title'] != expectedArticle.title ||
          bodyRow == null ||
          bodyRow['body_key'] != expectedArticle.bodyKey) {
        transport.stats.recordConsistency(
          ok: false,
          reason: 'article_projection_mismatch',
        );
        return false;
      }

      if (expectedArticle.highlightCreated) {
        final annRow =
            rowsA[rowKey('annotations', [expectedArticle.annotationId])];
        if (annRow == null ||
            annRow['color'] != expectedArticle.highlightColor ||
            annRow['style'] != expectedArticle.highlightStyle ||
            annRow['has_highlight'] !=
                (expectedArticle.highlightVisible ? 1 : 0)) {
          transport.stats.recordConsistency(
            ok: false,
            reason: 'highlight_projection_mismatch',
          );
          return false;
        }
        final resolvedThought = resolveLatestThought(
          rowsA,
          expectedArticle.annotationId,
        );
        if (resolvedThought != expectedArticle.latestThought) {
          transport.stats.recordConsistency(
            ok: false,
            reason: 'thought_projection_mismatch',
          );
          return false;
        }
      }

      if (expectedArticle.noteCreated) {
        final noteRow =
            rowsA[rowKey('article_notes', [expectedArticle.entryId])];
        if (noteRow == null || noteRow['body'] != expectedArticle.articleNote) {
          transport.stats.recordConsistency(
            ok: false,
            reason: 'note_projection_mismatch',
          );
          return false;
        }
      }
    }

    transport.stats.recordConsistency(ok: true);
    return true;
  }

  /// 抽样用扩展快照接口作只读交叉校验，验证服务端视图与客户端原生 CRDT 视图一致。
  Future<void> _verifyExtensionSnapshot(
    CrdtDeviceClient device,
    SyntheticArticleState article,
  ) async {
    transport.stats.extensionSnapshotChecks++;
    try {
      final snapshot = await device.readExtensionSnapshot();
      final articles = snapshot?['articles'];
      if (articles is! List) {
        transport.stats.extensionSnapshotFailures++;
        transport.stats.consistencyFailureReasons['extension_snapshot_format'] =
            (transport
                    .stats
                    .consistencyFailureReasons['extension_snapshot_format'] ??
                0) +
            1;
        return;
      }
      Map<String, Object?>? matched;
      for (final item in articles) {
        if (item is Map &&
            item['entry'] is Map &&
            (item['entry'] as Map)['id'] == article.entryId) {
          matched = item.cast<String, Object?>();
          break;
        }
      }
      if (matched == null) {
        transport.stats.extensionSnapshotFailures++;
        transport
                .stats
                .consistencyFailureReasons['extension_snapshot_missing_article'] =
            (transport
                    .stats
                    .consistencyFailureReasons['extension_snapshot_missing_article'] ??
                0) +
            1;
        return;
      }
      final entryMap = (matched['entry'] as Map).cast<String, Object?>();
      final noteMap = matched['note'] as Map?;
      final marks = matched['marks'] as List?;
      final titleOk = entryMap['title'] == article.title;
      final noteOk =
          !article.noteCreated || noteMap?['body'] == article.articleNote;
      final markOk =
          !article.highlightVisible ||
          (marks != null &&
              marks.any(
                (m) =>
                    m is Map &&
                    m['id'] == article.annotationId &&
                    m['color'] == article.highlightColor &&
                    m['note'] == article.latestThought,
              ));
      if (!titleOk || !noteOk || !markOk) {
        transport.stats.extensionSnapshotFailures++;
        transport
                .stats
                .consistencyFailureReasons['extension_snapshot_mismatch'] =
            (transport
                    .stats
                    .consistencyFailureReasons['extension_snapshot_mismatch'] ??
                0) +
            1;
      }
    } catch (_) {
      transport.stats.extensionSnapshotFailures++;
      transport.stats.consistencyFailureReasons['extension_snapshot_error'] =
          (transport
                  .stats
                  .consistencyFailureReasons['extension_snapshot_error'] ??
              0) +
          1;
    }
  }

  /// 5% 账号一次性双设备 SSE 断开重连演练：断开两设备 SSE，短暂等待后重连并核对恢复一致性。
  Future<void> performReconnectDrill({required Duration pause}) =>
      runSerialized(() async {
        if (transport.isStopped) return;
        transport.stats.reconnectDrillAttemptedAccounts++;
        var drillDisconnected = 0;
        try {
          for (final device in [deviceA, deviceB]) {
            await device.disconnectSse(intentional: true);
            drillDisconnected++;
            transport.stats.sseDrillDisconnected++;
            transport.stats.reconnectDrillDisconnectedDevices++;
          }
          await transport.sleep(pause);
          if (transport.isStopped) return;

          var reconnected = 0;
          for (final device in [deviceA, deviceB]) {
            final ok = await transport.connectSemaphore.run(
              () => device.connectSse(isReconnect: true),
            );
            if (ok) {
              reconnected++;
              transport.stats.reconnectDrillReconnectedDevices++;
            }
            if (drillDisconnected > 0) {
              drillDisconnected--;
              if (transport.stats.sseDrillDisconnected > 0) {
                transport.stats.sseDrillDisconnected--;
              }
            }
          }
          if (reconnected != 2) {
            transport.stats.reconnectDrillFailedAccounts++;
            return;
          }

          await deviceA.pull();
          await deviceB.pull();
          transport.stats.reconnectDrillConsistencyChecks++;
          final ok = _verifyConsistency(expectedArticle: _activeArticle);
          if (!ok) {
            transport.stats.reconnectDrillConsistencyFailures++;
            transport.stats.reconnectDrillFailedAccounts++;
            return;
          }
          if (_activeArticle != null) {
            await verifyPeerBody(
              deviceB,
              _activeArticle!.bodyKey,
              _activeArticle!.markdown,
            );
          }
          transport.stats.reconnectDrillRecoveredAccounts++;
        } on _ClientStoppedException {
          return;
        } catch (_) {
          transport.stats.reconnectDrillFailedAccounts++;
        } finally {
          if (drillDisconnected > 0) {
            transport.stats.sseDrillDisconnected = max(
              0,
              transport.stats.sseDrillDisconnected - drillDisconnected,
            );
          }
        }
      });

  Future<void> dispose() async {
    await deviceA.dispose();
    await deviceB.dispose();
  }
}

/// 原生 CRDT 压测执行器：分离启动建连阶段与稳态压测阶段，支持失败快停与优雅停机。
final class LoadTestRunner {
  LoadTestRunner(
    this.config, {
    List<LoadTestAccount>? accounts,
    this.onProgress,
  }) : _preloadedAccounts = accounts;

  final LoadTestConfig config;
  final List<LoadTestAccount>? _preloadedAccounts;
  final void Function(Map<String, Object?> progress)? onProgress;
  LoadTestTransport? _transport;
  bool _stopRequested = false;
  String? _abortReason;

  void requestStop({String reason = 'signal'}) {
    _stopRequested = true;
    _abortReason ??= reason;
    _transport?.stop();
  }

  Future<Map<String, Object?>> run() async {
    final accounts =
        _preloadedAccounts ??
        loadAccountsFile(config.accountsPath, limit: config.users);
    if (accounts.length < config.users) {
      throw FormatException('可用账号不足：需要 ${config.users}，实际 ${accounts.length}');
    }
    final activeAccounts = accounts.take(config.users).toList(growable: false);
    final random = config.randomSeed != null
        ? Random(config.randomSeed)
        : Random();
    final stats = LoadTestStats();
    final transport = LoadTestTransport(config, stats, random);
    _transport = transport;

    final startedAt = DateTime.now().toUtc();
    DateTime? steadyStartedAt;
    final totalWatch = Stopwatch()..start();
    final startupWatch = Stopwatch();
    final steadyWatch = Stopwatch();
    final workers = <AccountWorker>[];
    Timer? progressTimer;
    var sseActiveAtEnd = 0;

    try {
      // 1) 预检健康接口（同时验证 CA 证书与连通性，失败则立刻退出不空跑）。
      try {
        final health = await transport.getHealth();
        if (health.statusCode != HttpStatus.ok) {
          _abort('health_check_failed');
        }
      } catch (_) {
        _abort('health_check_failed');
      }

      if (!_stopRequested) {
        for (var i = 0; i < activeAccounts.length; i++) {
          workers.add(
            AccountWorker(
              index: i,
              account: activeAccounts[i],
              transport: transport,
              random: random,
            ),
          );
        }

        // 2) 启动建连阶段（与 steady duration 分离统计）。
        startupWatch.start();
        await _runStartupRamp(workers, transport, stats);
        startupWatch.stop();

        final targetSse = workers.length * 2;
        final failedSse = targetSse - stats.sseActive;
        final severeStartupFailure =
            stats.sseActive == 0 ||
            failedSse > max(2, (targetSse * 0.2).ceil());
        if (!_stopRequested && severeStartupFailure) {
          _abort('startup_connection_failure');
        }
      }

      // 3) 稳态压测阶段（达到连接目标后独立持续 config.steadySeconds 秒）。
      if (!_stopRequested) {
        steadyStartedAt = DateTime.now().toUtc();
        stats.inSteadyPhase = true;
        steadyWatch.start();

        progressTimer = Timer.periodic(config.progressInterval, (_) {
          _emitProgress(
            stats,
            startupWatch,
            steadyWatch,
            targetSse: workers.length * 2,
          );
        });

        await _runSteadyPhase(workers, transport, stats, random, steadyWatch);
        steadyWatch.stop();
        stats.inSteadyPhase = false;
      }
    } finally {
      sseActiveAtEnd = stats.sseActive;
      progressTimer?.cancel();
      if (steadyWatch.isRunning) steadyWatch.stop();
      totalWatch.stop();
      transport.stop();
      await Future.wait(workers.map((w) => w.dispose()));
      transport.close();
      _transport = null;
    }

    final finishedAt = DateTime.now().toUtc();
    final report = _buildReport(
      stats: stats,
      startedAt: startedAt,
      steadyStartedAt: steadyStartedAt,
      finishedAt: finishedAt,
      startupSeconds: startupWatch.elapsedMicroseconds / 1e6,
      steadyElapsedSeconds: steadyWatch.elapsedMicroseconds / 1e6,
      totalElapsedSeconds: totalWatch.elapsedMicroseconds / 1e6,
      targetSse: config.users * 2,
      sseActiveAtEnd: sseActiveAtEnd,
    );

    await _writeReport(config.reportPath, report);
    return report;
  }

  void _abort(String reason) {
    _stopRequested = true;
    _abortReason ??= reason;
    _transport?.stop();
  }

  Future<void> _runStartupRamp(
    List<AccountWorker> workers,
    LoadTestTransport transport,
    LoadTestStats stats,
  ) async {
    final targetSse = workers.length * 2;
    final maxAllowedFailures = max(2, (targetSse * 0.2).ceil());
    final rampMs = (config.rampSeconds * 1000).round();
    var failedSse = 0;

    final tasks = <Future<void>>[];
    for (var i = 0; i < workers.length; i++) {
      final delayMs = workers.length <= 1 || rampMs <= 0
          ? 0
          : (rampMs * i) ~/ workers.length;
      tasks.add(() async {
        if (delayMs > 0) {
          await transport.sleep(Duration(milliseconds: delayMs));
        }
        if (transport.isStopped) return;
        final result = await workers[i].initialize();
        failedSse += result.failedCount;
        if (failedSse > maxAllowedFailures) {
          _abort('startup_connection_failure');
        }
      }());
    }
    await Future.wait(tasks);
  }

  Future<void> _runSteadyPhase(
    List<AccountWorker> workers,
    LoadTestTransport transport,
    LoadTestStats stats,
    Random random,
    Stopwatch steadyWatch,
  ) async {
    final steadyDuration = Duration(seconds: config.steadySeconds);
    final steadyEndTimer = Timer(steadyDuration, () => transport.stop());

    // 失败快停守护：每 2 秒检查是否出现全部业务失败或大面积 SSE 不可恢复掉线。
    final targetSse = workers.length * 2;
    final guardTimer = Timer.periodic(const Duration(seconds: 2), (_) {
      if (transport.isStopped) return;
      final elapsedSec = steadyWatch.elapsedMilliseconds / 1000.0;
      if (config.scenario == LoadTestScenario.mixed) {
        final opsThreshold = min(20, max(6, workers.length * 2));
        if (stats.operationsTotal >= opsThreshold &&
            stats.operationsSucceeded == 0) {
          _abort('all_operations_failed');
          return;
        }
      }
      if (elapsedSec >= 6.0 &&
          targetSse >= 2 &&
          (stats.sseActive + stats.sseDrillDisconnected) <
              (targetSse * 0.5).floor()) {
        _abort('severe_sse_loss');
      }
    });

    final tasks = <Future<void>>[];

    // 混合压测场景：为每个账号安排带随机初相与抖动的操作循环，避免周期齐发。
    if (config.scenario == LoadTestScenario.mixed) {
      final intervalMs = max(20, (config.intervalSeconds * 1000).round());
      for (final worker in workers) {
        tasks.add(
          _runAccountMutationLoop(worker, transport, random, intervalMs),
        );
      }
    }

    // 5% 账号一次性双设备 SSE 断开重连演练（分散在稳态期 20%..65% 窗口内）。
    final reconnectCount =
        config.reconnectRatio > 0 && config.steadySeconds >= 3
        ? min(workers.length, (workers.length * config.reconnectRatio).ceil())
        : 0;
    stats.reconnectDrillTargetAccounts = reconnectCount;
    if (reconnectCount > 0) {
      final indices = List<int>.generate(workers.length, (i) => i)
        ..shuffle(random);
      final selected = indices.take(reconnectCount).toList(growable: false);
      final minDelayMs = (steadyDuration.inMilliseconds * 0.20).round();
      final maxDelayMs = max(
        minDelayMs + 1,
        (steadyDuration.inMilliseconds * 0.65).round(),
      );
      final pauseMs = min(2000, max(150, steadyDuration.inMilliseconds ~/ 20));
      for (final idx in selected) {
        final fireAtMs =
            minDelayMs + random.nextInt(max(1, maxDelayMs - minDelayMs));
        tasks.add(() async {
          await transport.sleep(Duration(milliseconds: fireAtMs));
          if (transport.isStopped) return;
          await workers[idx].performReconnectDrill(
            pause: Duration(milliseconds: pauseMs),
          );
        }());
      }
    }

    try {
      await Future.any<void>([
        transport.onStop,
        Future<void>.delayed(steadyDuration),
      ]);
      transport.stop();
      await Future.wait(tasks);
    } finally {
      steadyEndTimer.cancel();
      guardTimer.cancel();
    }
  }

  Future<void> _runAccountMutationLoop(
    AccountWorker worker,
    LoadTestTransport transport,
    Random random,
    int intervalMs,
  ) async {
    // 均匀随机初相，将同批次账号分散到整个周期内。
    final initialDelayMs = random.nextInt(max(1, intervalMs));
    await transport.sleep(Duration(milliseconds: initialDelayMs));
    while (!transport.isStopped) {
      await worker.executeNextMutation();
      if (transport.isStopped) break;
      // 每次间隔施加 ±15% 随机抖动，避免长期运行后再次对齐。
      final jitterFactor = 0.85 + random.nextDouble() * 0.30;
      final nextDelayMs = max(20, (intervalMs * jitterFactor).round());
      await transport.sleep(Duration(milliseconds: nextDelayMs));
    }
  }

  void _emitProgress(
    LoadTestStats stats,
    Stopwatch startupWatch,
    Stopwatch steadyWatch, {
    required int targetSse,
  }) {
    final callback = onProgress;
    if (callback == null) return;
    final steadySec = steadyWatch.elapsedMilliseconds / 1000.0;
    callback({
      'type': 'progress',
      'runId': config.runId,
      'timestamp': DateTime.now().toUtc().toIso8601String(),
      'startupSeconds': _round2(startupWatch.elapsedMicroseconds / 1e6),
      'steadyElapsedSeconds': _round2(steadySec),
      'steadyTargetSeconds': config.steadySeconds,
      'sse': {
        'target': targetSse,
        'active': stats.sseActive,
        'peakActive': stats.ssePeakActive,
        'unexpectedDisconnects': stats.sseUnexpectedDisconnects,
        'notificationsReceived': stats.sseNotificationsReceived,
        'missedNotifications': stats.sseMissedNotifications,
      },
      'http': {
        'attempts': stats.httpAttempts,
        'attemptFailures': stats.httpAttemptFailures,
        'finalFailures': stats.httpFinalFailures,
        'actualRps': steadySec > 0
            ? _round2(stats.steadyHttpAttempts / steadySec)
            : 0.0,
      },
      'operations': {
        'total': stats.operationsTotal,
        'succeeded': stats.operationsSucceeded,
        'successfulAccounts': stats.successfulOperationAccounts.length,
        'failed': stats.operationsFailed,
      },
      'consistency': {
        'checks': stats.consistencyChecks,
        'failures': stats.consistencyFailures,
      },
    });
  }

  Map<String, Object?> _buildReport({
    required LoadTestStats stats,
    required DateTime startedAt,
    required DateTime? steadyStartedAt,
    required DateTime finishedAt,
    required double startupSeconds,
    required double steadyElapsedSeconds,
    required double totalElapsedSeconds,
    required int targetSse,
    required int sseActiveAtEnd,
  }) {
    final aborted = _abortReason != null;
    final actualRps = steadyElapsedSeconds > 0
        ? _round2(stats.steadyHttpAttempts / steadyElapsedSeconds)
        : 0.0;
    final totalRps = totalElapsedSeconds > 0
        ? _round2(stats.httpAttempts / totalElapsedSeconds)
        : 0.0;

    return {
      'runId': config.runId,
      'scenario': config.scenario.name,
      'baseUrl': config.baseUri.toString(),
      'config': {
        'users': config.users,
        'targetSseConnections': targetSse,
        'steadySeconds': config.steadySeconds,
        'intervalSeconds': config.intervalSeconds,
        'devicePeriodSeconds': config.intervalSeconds * 2,
        'rampSeconds': config.rampSeconds,
        'reconnectRatio': config.reconnectRatio,
      },
      'limits': {
        'maxInflightHttp': config.maxInflight,
        'connectConcurrency': config.connectConcurrency,
        'note':
            '本机非 SSE HTTP 并发由 maxInflightHttp=${config.maxInflight} 限制，'
            '与服务端全局同步并发槽保持受控匹配；所测吞吐与延迟包含该本机并发上限约束。',
      },
      'timing': {
        'startedAt': startedAt.toIso8601String(),
        'steadyStartedAt': steadyStartedAt?.toIso8601String(),
        'finishedAt': finishedAt.toIso8601String(),
        'startupSeconds': _round2(startupSeconds),
        'steadyElapsedSeconds': _round2(steadyElapsedSeconds),
        'totalElapsedSeconds': _round2(totalElapsedSeconds),
      },
      'status': {
        'completed': !aborted,
        'aborted': aborted,
        'abortReason': _abortReason,
      },
      'http': {
        'attempts': stats.httpAttempts,
        'attemptFailures': stats.httpAttemptFailures,
        'finalFailures': stats.httpFinalFailures,
        'retries': stats.httpRetries,
        'actualRps': actualRps,
        'totalRps': totalRps,
        'statusDistribution': Map<String, int>.of(stats.httpStatusDistribution),
        'latencyMs': stats.httpLatency.toJson(),
        'byEndpoint': {
          for (final entry in stats.endpoints.entries)
            entry.key: entry.value.toJson(),
        },
      },
      'sse': {
        'target': targetSse,
        'connectAttempts': stats.sseConnectAttempts,
        'ready': stats.sseReady,
        'connectFailures': stats.sseConnectFailures,
        'activeAtEnd': sseActiveAtEnd,
        'peakActive': stats.ssePeakActive,
        'unexpectedDisconnects': stats.sseUnexpectedDisconnects,
        'reconnectAttempts': stats.sseReconnectAttempts,
        'reconnectSuccesses': stats.sseReconnectSuccesses,
        'reconnectFailures': stats.sseReconnectFailures,
        'notificationsReceived': stats.sseNotificationsReceived,
        'missedNotifications': stats.sseMissedNotifications,
        'statusDistribution': Map<String, int>.of(stats.sseStatusDistribution),
        'connectLatencyMs': stats.sseConnectLatency.toJson(),
      },
      'operations': {
        'total': stats.operationsTotal,
        'succeeded': stats.operationsSucceeded,
        'successfulAccounts': stats.successfulOperationAccounts.length,
        'failed': stats.operationsFailed,
        'byType': {
          for (final entry in stats.operationsByType.entries)
            entry.key: entry.value.toJson(),
        },
      },
      'consistency': {
        'checks': stats.consistencyChecks,
        'failures': stats.consistencyFailures,
        'bodyChecks': stats.bodyChecks,
        'bodyFailures': stats.bodyFailures,
        'extensionSnapshotChecks': stats.extensionSnapshotChecks,
        'extensionSnapshotFailures': stats.extensionSnapshotFailures,
        'failureReasons': Map<String, int>.of(stats.consistencyFailureReasons),
      },
      'sync': {'e2eLatencyMs': stats.e2eSyncLatency.toJson()},
      'reconnectDrill': {
        'enabled': stats.reconnectDrillTargetAccounts > 0,
        'targetAccounts': stats.reconnectDrillTargetAccounts,
        'attemptedAccounts': stats.reconnectDrillAttemptedAccounts,
        'disconnectedDevices': stats.reconnectDrillDisconnectedDevices,
        'reconnectedDevices': stats.reconnectDrillReconnectedDevices,
        'recoveredAccounts': stats.reconnectDrillRecoveredAccounts,
        'failedAccounts': stats.reconnectDrillFailedAccounts,
        'consistencyChecks': stats.reconnectDrillConsistencyChecks,
        'consistencyFailures': stats.reconnectDrillConsistencyFailures,
      },
    };
  }

  Future<void> _writeReport(String path, Map<String, Object?> report) async {
    final file = File(path);
    final parent = file.parent;
    if (!parent.existsSync()) {
      parent.createSync(recursive: true);
    }
    const encoder = JsonEncoder.withIndent('  ');
    await file.writeAsString('${encoder.convert(report)}\n');
  }

  static double _round2(double value) => (value * 100).round() / 100;
}
