import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_sync/crdt_sync.dart';
import 'package:crdt_sync/src/database.dart';
import 'package:crdt_sync/src/loadtest_client.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:test/test.dart';

void main() {
  test('只重试明确的 TLS 建连中断，证书失败不能重试或绕过校验', () {
    expect(
      isRetryableLoadtestTransportError(
        const HandshakeException('Connection terminated during handshake'),
      ),
      isTrue,
    );
    expect(
      isRetryableLoadtestTransportError(
        const HandshakeException('CERTIFICATE_VERIFY_FAILED'),
      ),
      isFalse,
    );
    expect(
      isRetryableLoadtestTransportError(
        const TlsException('certificate mismatch'),
      ),
      isFalse,
    );
    expect(
      isRetryableLoadtestTransportError(TimeoutException('timeout')),
      isTrue,
    );
  });

  for (final recover in [true, false]) {
    test('SSE 初次临时断线最多尝试三次并保留失败统计：恢复=$recover', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      var attempts = 0;
      server.listen((request) async {
        attempts++;
        if (!recover || attempts < 3) {
          final socket = await request.response.detachSocket(
            writeHeaders: false,
          );
          socket.destroy();
          return;
        }
        request.response.headers.contentType = ContentType(
          'text',
          'event-stream',
        );
        request.response.bufferOutput = false;
        request.response.write(': connected\n\n');
        await request.response.flush();
      });
      final config = LoadTestConfig(
        accountsPath: 'unused.json',
        baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
        users: 1,
        steadySeconds: 5,
        intervalSeconds: 1,
        rampSeconds: 0,
        reportPath: 'unused-report.json',
        scenario: LoadTestScenario.mixed,
        runId: 'sse-retry',
      );
      final stats = LoadTestStats();
      final transport = LoadTestTransport(config, stats, Random(7));
      final worker = AccountWorker(
        index: 0,
        transport: transport,
        random: Random(7),
        account: LoadTestAccount(
          userId: 'u1',
          libraryId: '1' * 64,
          bearerA: 'Bearer synthetic-a',
          bearerB: 'Bearer synthetic-b',
        ),
      );
      try {
        expect(await worker.deviceA.connectSse(), recover);
        expect(attempts, 3);
        expect(stats.sseConnectAttempts, 3);
        expect(stats.sseConnectFailures, recover ? 2 : 3);
        expect(stats.sseActive, recover ? 1 : 0);
      } finally {
        await worker.dispose();
        transport.close();
        await server.close(force: true);
      }
    });
  }

  for (final recover in [true, false]) {
    test('健康探针有限重试且只计最终失败：恢复=$recover', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      var attempts = 0;
      server.listen((request) async {
        attempts++;
        request.response.statusCode = recover && attempts == 3 ? 200 : 503;
        request.response.write('{"ok":true}');
        await request.response.close();
      });
      final config = LoadTestConfig(
        accountsPath: 'unused.json',
        baseUri: Uri.parse('http://127.0.0.1:${server.port}'),
        users: 1,
        steadySeconds: 5,
        intervalSeconds: 1,
        rampSeconds: 0,
        reportPath: 'unused-report.json',
        scenario: LoadTestScenario.mixed,
        runId: 'health-retry',
        maxRetries: 2,
      );
      final stats = LoadTestStats();
      final transport = LoadTestTransport(config, stats, Random(7));
      try {
        expect((await transport.getHealth()).statusCode, recover ? 200 : 503);
        expect(attempts, 3);
        expect(stats.httpAttempts, 3);
        expect(stats.httpRetries, 2);
        expect(stats.httpFinalFailures, recover ? 0 : 1);
      } finally {
        transport.close();
        await server.close(force: true);
      }
    });
  }

  group('参数与目标地址安全校验', () {
    test('允许远端隔离压测地址与本地测试端口，拒绝 443 及未授权主机', () {
      expect(
        validateBaseUri(
          'https://72.18.200.218:18843',
          caPath: '/tmp/root.crt',
        ).toString(),
        'https://72.18.200.218:18843',
      );
      expect(
        validateBaseUri('http://127.0.0.1:18843').toString(),
        'http://127.0.0.1:18843',
      );
      expect(
        validateBaseUri(
          'https://127.0.0.1:19443',
          caPath: '/tmp/root.crt',
        ).toString(),
        'https://127.0.0.1:19443',
      );

      // 拒绝正式 443、默认 HTTPS 端口、非目标端口及未授权主机。
      for (final bad in [
        'https://72.18.200.218',
        'https://72.18.200.218:443',
        'https://72.18.200.218:8443',
        'http://72.18.200.218:18843',
        'https://api.whispera.ink',
        'https://api.whispera.ink:443',
        'https://127.0.0.1:443',
        'https://example.com:18843',
        'https://72.18.200.218:18843/api',
      ]) {
        expect(
          () => validateBaseUri(bad, caPath: '/tmp/root.crt'),
          throwsA(isA<FormatException>()),
          reason: '应拒绝非法目标 $bad',
        );
      }

      // HTTPS 必须指定 --ca。
      expect(
        () => validateBaseUri('https://72.18.200.218:18843'),
        throwsA(isA<FormatException>()),
      );
      expect(
        () => validateBaseUri('https://127.0.0.1:19443'),
        throwsA(isA<FormatException>()),
      );
    });

    test('正确解析命令行参数与默认值，并拒绝非法参数', () {
      final config = parseLoadTestArgs([
        '--accounts',
        '/tmp/accounts.json',
        '--ca',
        '/tmp/root.crt',
        '--base',
        'https://72.18.200.218:18843',
        '--users',
        '1000',
        '--seconds',
        '3600',
        '--interval',
        '30',
        '--ramp-seconds',
        '120',
        '--report',
        '/tmp/report.json',
        '--scenario',
        'mixed',
        '--run-id',
        'run-001',
      ]);

      expect(config.accountsPath, '/tmp/accounts.json');
      expect(config.caPath, '/tmp/root.crt');
      expect(config.baseUri.toString(), 'https://72.18.200.218:18843');
      expect(config.users, 1000);
      expect(config.steadySeconds, 3600);
      expect(config.intervalSeconds, 30.0);
      expect(config.rampSeconds, 120.0);
      expect(config.reportPath, '/tmp/report.json');
      expect(config.scenario, LoadTestScenario.mixed);
      expect(config.runId, 'run-001');
      expect(config.maxInflight, 16);
      expect(config.connectConcurrency, 8);
      expect(config.progressInterval, const Duration(seconds: 30));
      expect(config.reconnectRatio, 0.05);

      expect(
        () => parseLoadTestArgs([
          '--accounts=/tmp/a.json',
          '--base=https://api.whispera.ink',
          '--ca=/tmp/root.crt',
          '--users=1',
          '--seconds=10',
          '--report=/tmp/r.json',
          '--scenario=idle',
        ]),
        throwsA(isA<FormatException>()),
      );

      expect(
        () => parseLoadTestArgs(['--unknown-flag', '1']),
        throwsA(isA<FormatException>()),
      );
    });

    test('账号文件解析校验独立双会话与唯一 userId', () async {
      final dir = await Directory.systemTemp.createTemp('crdt_loadtest_acc_');
      try {
        final validFile = File('${dir.path}/valid.json');
        await validFile.writeAsString(
          jsonEncode([
            {
              'userId': 'u-1',
              'libraryId': 'lib-1',
              'bearers': ['tok-a1', 'Bearer tok-b1'],
            },
            {
              'userId': 'u-2',
              'libraryId': 'lib-2',
              'bearers': ['tok-a2', 'tok-b2'],
            },
          ]),
        );
        final accounts = loadAccountsFile(validFile.path, limit: 2);
        expect(accounts, hasLength(2));
        expect(accounts[0].bearerA, 'Bearer tok-a1');
        expect(accounts[0].bearerB, 'Bearer tok-b1');

        final sameBearerFile = File('${dir.path}/same.json');
        await sameBearerFile.writeAsString(
          jsonEncode([
            {
              'userId': 'u-1',
              'libraryId': 'lib-1',
              'bearers': ['same-tok', 'Bearer same-tok'],
            },
          ]),
        );
        expect(
          () => loadAccountsFile(sameBearerFile.path, limit: 1),
          throwsA(isA<FormatException>()),
        );

        final dupUserFile = File('${dir.path}/dup.json');
        await dupUserFile.writeAsString(
          jsonEncode([
            {
              'userId': 'u-1',
              'libraryId': 'lib-1',
              'bearers': ['a1', 'b1'],
            },
            {
              'userId': 'u-1',
              'libraryId': 'lib-2',
              'bearers': ['a2', 'b2'],
            },
          ]),
        );
        expect(
          () => loadAccountsFile(dupUserFile.path, limit: 2),
          throwsA(isA<FormatException>()),
        );
      } finally {
        await dir.delete(recursive: true);
      }
    });

    test('generateUuidV4 生成合法小写 RFC4122 UUID v4', () {
      final pattern = RegExp(
        r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
      );
      final random = Random(42);
      final seen = <String>{};
      for (var i = 0; i < 64; i++) {
        final id = generateUuidV4(random);
        expect(pattern.hasMatch(id), isTrue, reason: '非法 UUID: $id');
        expect(seen.add(id), isTrue);
      }
    });
  });

  group('有界直方图与合成正文统计', () {
    test('LatencyHistogram 以固定桶数准确统计低延迟与高延迟分位值', () {
      final hist = LatencyHistogram();
      // 记录 1..1000ms 共 1000 个样本（跨线性桶和指数桶）。
      for (var ms = 1; ms <= 1000; ms++) {
        hist.recordMicros(ms * 1000);
      }
      final json = hist.toJson();
      expect(json['count'], 1000);
      expect(json['min'], 1.0);
      expect(json['max'], 1000.0);
      expect((json['mean'] as double), closeTo(500.5, 0.1));
      expect((json['p50'] as double), inInclusiveRange(485.0, 515.0));
      expect((json['p95'] as double), inInclusiveRange(920.0, 980.0));
      expect((json['p99'] as double), inInclusiveRange(960.0, 1000.0));
    });

    test('buildSyntheticMarkdown 恰好生成 20 KiB UTF-8 私有正文与有效摘要键', () {
      final synth = buildSyntheticMarkdown(
        runId: 'run-test',
        accountIndex: 3,
        articleSeq: 7,
      );
      expect(utf8.encode(synth.markdown).length, 20 * 1024);
      final key = articleBodyKey(synth.markdown, shared: false);
      expect(key, startsWith('p1:'));
      expect(synth.quote, isNotEmpty);
      expect(synth.anchors, hasLength(1));
    });
  });

  group('本地 CrdtServer 原生同步与压测行为', () {
    late Directory tempDir;
    late CrdtServer server;
    late Uri baseUri;
    late Map<String, String> tokenToLibrary;

    setUp(() async {
      tempDir = await Directory.systemTemp.createTemp('crdt_loadtest_srv_');
      final dbPath = '${tempDir.path}/crdt.sqlite';
      initializeContentDatabase(dbPath);
      tokenToLibrary = {
        'Bearer secret-u1-a':
            '1111111111111111111111111111111111111111111111111111111111111111',
        'Bearer secret-u1-b':
            '1111111111111111111111111111111111111111111111111111111111111111',
        'Bearer secret-u2-a':
            '2222222222222222222222222222222222222222222222222222222222222222',
        'Bearer secret-u2-b':
            '2222222222222222222222222222222222222222222222222222222222222222',
      };
      server = await CrdtServer.open(
        dbPath,
        authUri: Uri.parse('http://127.0.0.1:1/unused'),
        port: 0,
        authorize: (token) async => tokenToLibrary[token],
      );
      baseUri = Uri.parse('http://127.0.0.1:${server.port}');
    });

    tearDown(() async {
      await server.close();
      if (await tempDir.exists()) {
        await tempDir.delete(recursive: true);
      }
    });

    test('主动停止中断正文请求时不能误记为读取或一致性失败', () async {
      final config = LoadTestConfig(
        accountsPath: '${tempDir.path}/unused.json',
        baseUri: baseUri,
        users: 1,
        steadySeconds: 5,
        intervalSeconds: 1,
        rampSeconds: 0,
        reportPath: '${tempDir.path}/report.json',
        scenario: LoadTestScenario.mixed,
        runId: 'cancel-body',
      );
      final stats = LoadTestStats();
      final transport = LoadTestTransport(config, stats, Random(7));
      final worker = AccountWorker(
        index: 0,
        transport: transport,
        random: Random(7),
        account: LoadTestAccount(
          userId: 'u1',
          libraryId: tokenToLibrary['Bearer secret-u1-a']!,
          bearerA: 'Bearer secret-u1-a',
          bearerB: 'Bearer secret-u1-b',
        ),
      );
      try {
        await worker.initialize();
        transport.stop();
        await expectLater(
          worker.verifyPeerBody(worker.deviceB, 'p1:${'0' * 64}', 'synthetic'),
          throwsA(
            predicate<Object>(
              (error) => classifyError(error) == 'client_stopped',
            ),
          ),
        );
        expect(stats.bodyFailures, 0);
        expect(stats.httpFinalFailures, 0);
        expect(stats.operationsFailed, 0);
      } finally {
        await worker.dispose();
        transport.close();
      }
    });

    test('单账号 9 步 A/B 交替全生命周期覆盖正文、文章、划线、想法、笔记、删除与扩展快照校验', () async {
      final account = LoadTestAccount(
        userId: 'u1',
        libraryId: tokenToLibrary['Bearer secret-u1-a']!,
        bearerA: 'Bearer secret-u1-a',
        bearerB: 'Bearer secret-u1-b',
      );
      final config = LoadTestConfig(
        accountsPath: '${tempDir.path}/unused.json',
        baseUri: baseUri,
        users: 1,
        steadySeconds: 5,
        intervalSeconds: 0.5,
        rampSeconds: 0,
        reportPath: '${tempDir.path}/report.json',
        scenario: LoadTestScenario.mixed,
        runId: 'unit-lifecycle',
        extensionCheckEvery: 1,
        randomSeed: 7,
      );
      final stats = LoadTestStats()..inSteadyPhase = true;
      final random = Random(7);
      final transport = LoadTestTransport(config, stats, random);
      final worker = AccountWorker(
        index: 0,
        account: account,
        transport: transport,
        random: random,
      );

      try {
        final init = await worker.initialize();
        expect(init.readyCount, 2);
        expect(init.failedCount, 0);

        // 连续执行 9 步完整生命周期（create -> title -> highlight -> color -> thought x2 -> note -> remove_highlight -> delete）。
        for (var step = 0; step < 9; step++) {
          await worker.executeNextMutation();
        }

        expect(stats.operationsTotal, 9);
        expect(stats.operationsSucceeded, 9);
        expect(stats.operationsFailed, 0);
        expect(
          stats.operationsByType.keys,
          containsAll([
            'create_article',
            'update_title',
            'add_highlight',
            'update_highlight_color',
            'update_thought',
            'update_note',
            'remove_highlight',
            'delete_article',
          ]),
        );
        expect(stats.operationsByType['update_thought']?.succeeded, 2);
        expect(stats.consistencyChecks, 9);
        expect(stats.consistencyFailures, 0);
        expect(stats.bodyChecks, 1);
        expect(stats.bodyFailures, 0);
        expect(stats.extensionSnapshotChecks, 1);
        expect(stats.extensionSnapshotFailures, 0);
        expect(stats.sseNotificationsReceived, greaterThanOrEqualTo(9));
        expect(stats.sseMissedNotifications, 0);
        expect(stats.e2eSyncLatency.count, 9);

        // 文章删除后双端可见视图均为空。
        final rowsA = visibleRows(
          libraryView(worker.deviceA.handler.value).rows,
        );
        final rowsB = visibleRows(
          libraryView(worker.deviceB.handler.value).rows,
        );
        expect(rowsA, isEmpty);
        expect(rowsB, isEmpty);
      } finally {
        await worker.dispose();
        transport.close();
      }
    });

    test('初始化支持从服务端已有 Snapshot 与增量变更变基同步', () async {
      final libId = tokenToLibrary['Bearer secret-u1-a']!;

      // 通过正式 push 接口写入含 Snapshot + 后续 Change 的已有文档。
      final seedDoc = CRDTDocument(documentId: libId);
      final seedHandler = libraryHandler(seedDoc);
      final nowMicros = DateTime.now().microsecondsSinceEpoch;
      seedHandler.dispatchAll([
        rowEvent(
          'library_entries',
          ['pre-entry-1'],
          {
            'id': 'pre-entry-1',
            'canonical_url': 'https://example.invalid/pre-1',
            'title': 'Pre-existing Snapshot Title',
            'kind': 'article',
            'saved_at': nowMicros ~/ 1000000,
            'updated_at': nowMicros ~/ 1000000,
            'is_read': 0,
            'is_starred': 0,
            'is_archived': 0,
          },
          nowMicros,
          create: true,
        ),
      ]);
      final snap = seedDoc.takeSnapshot();
      seedHandler.dispatchAll([
        rowEvent(
          'library_entries',
          ['pre-entry-1'],
          {'title': 'Pre-existing Post-Snapshot Title'},
          nowMicros + 1,
        ),
      ]);
      final postSnapChanges = seedDoc.exportChangesNewerThan(
        snap.versionVector,
      );
      seedDoc.dispose();

      final seedTransport = LoadTestTransport(
        LoadTestConfig(
          accountsPath: '${tempDir.path}/unused.json',
          baseUri: baseUri,
          users: 1,
          steadySeconds: 1,
          intervalSeconds: 1,
          rampSeconds: 0,
          reportPath: '${tempDir.path}/seed_report.json',
          scenario: LoadTestScenario.idle,
          runId: 'seed-snap',
        ),
        LoadTestStats(),
        Random(5),
      );
      try {
        await seedTransport.postJson(
          endpointName: 'push',
          path: '/api/v1/account/library/crdt/push',
          bearer: 'Bearer secret-u1-a',
          clientId: generateUuidV4(Random(5)),
          payload: encodePushRequest(changes: const [], snapshot: snap),
        );
        await seedTransport.postJson(
          endpointName: 'push',
          path: '/api/v1/account/library/crdt/push',
          bearer: 'Bearer secret-u1-a',
          clientId: generateUuidV4(Random(6)),
          payload: encodePushRequest(changes: postSnapChanges),
        );
      } finally {
        seedTransport.close();
      }
      final account = LoadTestAccount(
        userId: 'u1',
        libraryId: libId,
        bearerA: 'Bearer secret-u1-a',
        bearerB: 'Bearer secret-u1-b',
      );
      final config = LoadTestConfig(
        accountsPath: '${tempDir.path}/unused.json',
        baseUri: baseUri,
        users: 1,
        steadySeconds: 3,
        intervalSeconds: 1,
        rampSeconds: 0,
        reportPath: '${tempDir.path}/snap_report.json',
        scenario: LoadTestScenario.idle,
        runId: 'unit-snapshot',
        randomSeed: 11,
      );
      final stats = LoadTestStats();
      final random = Random(11);
      final transport = LoadTestTransport(config, stats, random);
      final worker = AccountWorker(
        index: 0,
        account: account,
        transport: transport,
        random: random,
      );

      try {
        final init = await worker.initialize();
        expect(init.readyCount, 2);
        for (final device in [worker.deviceA, worker.deviceB]) {
          final rows = visibleRows(libraryView(device.handler.value).rows);
          final entry = rows[rowKey('library_entries', ['pre-entry-1'])];
          expect(entry, isNotNull);
          expect(entry!['title'], 'Pre-existing Post-Snapshot Title');
          expect(device.document.snapshot, isNotNull);
        }
      } finally {
        await worker.dispose();
        transport.close();
      }
    });

    test('LoadTestRunner 混合场景、重连演练、进度汇报、报告 schema 与脱敏校验', () async {
      final accountsFile = File('${tempDir.path}/accounts.json');
      await accountsFile.writeAsString(
        jsonEncode([
          {
            'userId': 'u1',
            'libraryId': tokenToLibrary['Bearer secret-u1-a'],
            'bearers': ['secret-u1-a', 'secret-u1-b'],
          },
          {
            'userId': 'u2',
            'libraryId': tokenToLibrary['Bearer secret-u2-a'],
            'bearers': ['secret-u2-a', 'secret-u2-b'],
          },
        ]),
      );
      final reportPath = '${tempDir.path}/runner_report.json';
      final progressEvents = <Map<String, Object?>>[];
      final runner = LoadTestRunner(
        LoadTestConfig(
          accountsPath: accountsFile.path,
          baseUri: baseUri,
          users: 2,
          steadySeconds: 4,
          intervalSeconds: 0.25,
          rampSeconds: 0.2,
          reportPath: reportPath,
          scenario: LoadTestScenario.mixed,
          runId: 'runner-e2e',
          progressInterval: const Duration(seconds: 1),
          reconnectRatio: 0.5,
          extensionCheckEvery: 1,
          randomSeed: 99,
        ),
        onProgress: progressEvents.add,
      );

      final report = await runner.run();
      final reportFile = File(reportPath);
      expect(reportFile.existsSync(), isTrue);

      final rawReport = await reportFile.readAsString();
      // 严禁输出任何 bearer 令牌或 Markdown 正文。
      expect(rawReport, isNot(contains('secret-u1-a')));
      expect(rawReport, isNot(contains('secret-u2-b')));
      expect(rawReport, isNot(contains('Synthetic Folinel CRDT loadtest')));

      for (final p in progressEvents) {
        final rawProgress = jsonEncode(p);
        expect(rawProgress, isNot(contains('secret-u1-a')));
        expect(p['type'], 'progress');
      }
      expect(progressEvents, isNotEmpty);

      final status = report['status'] as Map<String, Object?>;
      final limits = report['limits'] as Map<String, Object?>;
      final sse = report['sse'] as Map<String, Object?>;
      final ops = report['operations'] as Map<String, Object?>;
      final consistency = report['consistency'] as Map<String, Object?>;
      final drill = report['reconnectDrill'] as Map<String, Object?>;
      final httpStats = report['http'] as Map<String, Object?>;

      expect(status['completed'], isTrue);
      expect(status['aborted'], isFalse);
      expect(limits['maxInflightHttp'], 16);
      expect(sse['target'], 4);
      expect(sse['peakActive'], 4);
      expect(sse['activeAtEnd'], 4);
      expect(ops['succeeded'] as int, greaterThan(0));
      expect(ops['failed'], 0);
      expect(consistency['checks'] as int, greaterThan(0));
      expect(consistency['failures'], 0);
      expect(consistency['bodyFailures'], 0);
      expect(consistency['extensionSnapshotFailures'], 0);
      expect(httpStats['finalFailures'], 0);
      expect(drill['enabled'], isTrue);
      expect(drill['targetAccounts'], 1);
      expect(drill['recoveredAccounts'], 1);
      expect(drill['consistencyFailures'], 0);
    });

    test('目标健康检查失败时立即停止，不空跑 steadySeconds', () async {
      final badServer = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      badServer.listen((req) async {
        req.response.statusCode = HttpStatus.serviceUnavailable;
        await req.response.close();
      });
      try {
        final runner = LoadTestRunner(
          LoadTestConfig(
            accountsPath: '${tempDir.path}/unused.json',
            baseUri: Uri.parse('http://127.0.0.1:${badServer.port}'),
            users: 1,
            steadySeconds: 60,
            intervalSeconds: 1,
            rampSeconds: 0,
            reportPath: '${tempDir.path}/abort_report.json',
            scenario: LoadTestScenario.idle,
            runId: 'abort-check',
          ),
          accounts: [
            LoadTestAccount(
              userId: 'u1',
              libraryId: tokenToLibrary['Bearer secret-u1-a']!,
              bearerA: 'Bearer secret-u1-a',
              bearerB: 'Bearer secret-u1-b',
            ),
          ],
        );
        final watch = Stopwatch()..start();
        final report = await runner.run();
        watch.stop();

        expect(watch.elapsed, lessThan(const Duration(seconds: 5)));
        final status = report['status'] as Map<String, Object?>;
        expect(status['aborted'], isTrue);
        expect(status['abortReason'], 'health_check_failed');
      } finally {
        await badServer.close(force: true);
      }
    });
  });

  group('严格 TLS 与独立 CA 证书校验（无 badCertificateCallback）', () {
    test('受信任独立 CA 校验通过，未受信任 CA 触发 tls_error 拒绝连接', () async {
      final dir = await Directory.systemTemp.createTemp('crdt_loadtest_tls_');
      HttpServer? tlsServer;
      try {
        Future<void> openssl(List<String> args) async {
          final result = await Process.run('openssl', args);
          if (result.exitCode != 0) {
            fail('openssl 执行失败：${result.stderr}');
          }
        }

        final caKey = '${dir.path}/ca.key';
        final caCert = '${dir.path}/ca.crt';
        final wrongCaKey = '${dir.path}/wrong_ca.key';
        final wrongCaCert = '${dir.path}/wrong_ca.crt';
        final srvKey = '${dir.path}/srv.key';
        final srvCsr = '${dir.path}/srv.csr';
        final srvCert = '${dir.path}/srv.crt';
        final extFile = '${dir.path}/san.ext';

        await File(extFile).writeAsString(
          'basicConstraints=CA:FALSE\n'
          'subjectAltName=IP:127.0.0.1\n',
        );

        await openssl([
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          caKey,
          '-out',
          caCert,
          '-days',
          '1',
          '-subj',
          '/CN=Folinel-Loadtest-CA',
        ]);
        await openssl([
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          wrongCaKey,
          '-out',
          wrongCaCert,
          '-days',
          '1',
          '-subj',
          '/CN=Other-Untrusted-CA',
        ]);
        await openssl([
          'req',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          srvKey,
          '-out',
          srvCsr,
          '-subj',
          '/CN=127.0.0.1',
        ]);
        await openssl([
          'x509',
          '-req',
          '-in',
          srvCsr,
          '-CA',
          caCert,
          '-CAkey',
          caKey,
          '-CAcreateserial',
          '-out',
          srvCert,
          '-days',
          '1',
          '-extfile',
          extFile,
        ]);

        final serverCtx = SecurityContext()
          ..useCertificateChain(srvCert)
          ..usePrivateKey(srvKey);
        tlsServer = await HttpServer.bindSecure(
          InternetAddress.loopbackIPv4,
          0,
          serverCtx,
        );
        tlsServer.listen((req) async {
          req.response
            ..statusCode = HttpStatus.ok
            ..headers.contentType = ContentType.json
            ..write(jsonEncode({'ok': true}));
          await req.response.close();
        });

        final tlsBase = Uri.parse('https://127.0.0.1:${tlsServer.port}');

        // 1) 使用匹配 CA 校验通过。
        final okStats = LoadTestStats();
        final okTransport = LoadTestTransport(
          LoadTestConfig(
            accountsPath: '${dir.path}/unused.json',
            caPath: caCert,
            baseUri: tlsBase,
            users: 1,
            steadySeconds: 1,
            intervalSeconds: 1,
            rampSeconds: 0,
            reportPath: '${dir.path}/ok.json',
            scenario: LoadTestScenario.idle,
            runId: 'tls-ok',
          ),
          okStats,
          Random(1),
        );
        try {
          final health = await okTransport.getHealth();
          expect(health.statusCode, HttpStatus.ok);
          expect(health.json?['ok'], isTrue);
        } finally {
          okTransport.close();
        }

        // 2) 使用不匹配 CA 严格拒绝并归类为 tls_error。
        final badStats = LoadTestStats();
        final badTransport = LoadTestTransport(
          LoadTestConfig(
            accountsPath: '${dir.path}/unused.json',
            caPath: wrongCaCert,
            baseUri: tlsBase,
            users: 1,
            steadySeconds: 1,
            intervalSeconds: 1,
            rampSeconds: 0,
            reportPath: '${dir.path}/bad.json',
            scenario: LoadTestScenario.idle,
            runId: 'tls-bad',
          ),
          badStats,
          Random(2),
        );
        try {
          await expectLater(badTransport.getHealth(), throwsA(anything));
          expect(badStats.httpStatusDistribution['tls_error'], 1);
        } finally {
          badTransport.close();
        }
      } finally {
        await tlsServer?.close(force: true);
        await dir.delete(recursive: true);
      }
    });
  });
}
