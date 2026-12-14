import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_sync/crdt_sync.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _SseSession {
  _SseSession(this.client, this.statusCode, this.subscription);

  final http.Client client;
  final int statusCode;
  final StreamSubscription<String>? subscription;

  static Future<_SseSession> open(Uri baseUri, String bearer) async {
    final client = http.Client();
    final request = http.Request(
      'GET',
      baseUri.resolve('/api/v1/account/library/crdt/events'),
    )..headers[HttpHeaders.authorizationHeader] = bearer;
    try {
      final response = await client
          .send(request)
          .timeout(const Duration(seconds: 3));
      if (response.statusCode != HttpStatus.ok) {
        await response.stream.drain<void>();
        return _SseSession(client, response.statusCode, null);
      }
      final connected = Completer<void>();
      final subscription = response.stream.transform(utf8.decoder).listen((_) {
        if (!connected.isCompleted) connected.complete();
      }, onError: (Object _) {});
      await connected.future.timeout(const Duration(seconds: 3));
      return _SseSession(client, response.statusCode, subscription);
    } catch (_) {
      client.close();
      rethrow;
    }
  }

  Future<void> close() async {
    client.close();
    await subscription?.cancel();
  }
}

void main() {
  late Directory tempDir;
  late CrdtServer server;
  late Uri baseUri;
  const libraryId =
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const bearer = 'Bearer test-token';

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('folinel_crdt_server_');
    server = await CrdtServer.open(
      '${tempDir.path}/crdt.sqlite',
      authUri: Uri.parse('http://127.0.0.1:1/unused'),
      port: 0,
      authorize: (token) async => token == bearer ? libraryId : null,
    );
    baseUri = Uri.parse('http://127.0.0.1:${server.port}');
  });

  tearDown(() async {
    await server.close();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  test('health, auth, and protocol version checks', () async {
    final health = await http.get(baseUri.resolve('/health'));
    expect(health.statusCode, HttpStatus.ok);

    final unauth = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/pull'),
      headers: {
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: syncProtocolVersion,
      },
      body: jsonEncode(encodePullRequest(versionVector: VersionVector({}))),
    );
    expect(unauth.statusCode, HttpStatus.unauthorized);

    final badVersion = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/pull'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: '999',
      },
      body: jsonEncode(encodePullRequest(versionVector: VersionVector({}))),
    );
    expect(badVersion.statusCode, HttpStatus.upgradeRequired);
  });

  test('push, SSE notification, and pull sync between two documents', () async {
    final sseClient = http.Client();
    final sseRequest = http.Request(
      'GET',
      baseUri.resolve('/api/v1/account/library/crdt/events'),
    );
    sseRequest.headers[HttpHeaders.authorizationHeader] = bearer;
    sseRequest.headers[syncProtocolHeader] = syncProtocolVersion;
    final sseResponse = await sseClient.send(sseRequest);
    expect(sseResponse.statusCode, HttpStatus.ok);

    final gotUpdate = Completer<void>();
    final sseSub = sseResponse.stream
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .listen((line) {
          if (line == 'event: update' && !gotUpdate.isCompleted) {
            gotUpdate.complete();
          }
        });

    final docA = CRDTDocument(documentId: libraryId);
    final docB = CRDTDocument(documentId: libraryId);
    try {
      final handlerA = libraryHandler(docA);
      handlerA.dispatchAll([
        rowEvent(
          'folders',
          ['folder-1'],
          {'id': 'folder-1', 'name': 'Inbox'},
          1,
          create: true,
        ),
      ]);

      final pushBody = gzip.encode(
        utf8.encode(
          jsonEncode(encodePushRequest(changes: docA.exportChanges())),
        ),
      );
      final pushRes = await http.post(
        baseUri.resolve('/api/v1/account/library/crdt/push'),
        headers: {
          HttpHeaders.authorizationHeader: bearer,
          HttpHeaders.contentTypeHeader: 'application/json',
          HttpHeaders.contentEncodingHeader: 'gzip',
          syncProtocolHeader: syncProtocolVersion,
        },
        body: pushBody,
      );
      expect(pushRes.statusCode, HttpStatus.ok);
      final pushData = decodePushResponse(
        jsonDecode(pushRes.body) as Map<String, Object?>,
      );
      expect(pushData.changed, isTrue);

      await gotUpdate.future.timeout(const Duration(seconds: 5));

      final pullRes = await http.post(
        baseUri.resolve('/api/v1/account/library/crdt/pull'),
        headers: {
          HttpHeaders.authorizationHeader: bearer,
          HttpHeaders.contentTypeHeader: 'application/json',
          syncProtocolHeader: syncProtocolVersion,
        },
        body: jsonEncode(
          encodePullRequest(versionVector: docB.getVersionVector()),
        ),
      );
      expect(pullRes.statusCode, HttpStatus.ok);
      final pullData = decodePullResponse(
        jsonDecode(pullRes.body) as Map<String, Object?>,
      );
      docB.import(snapshot: pullData.snapshot, changes: pullData.changes);

      final handlerB = libraryHandler(docB);
      final folder = visibleRows(
        handlerB.value,
      )[rowKey('folders', ['folder-1'])];
      expect(folder?['name'], 'Inbox');
    } finally {
      await sseSub.cancel();
      sseClient.close();
      docA.dispose();
      docB.dispose();
    }
  });

  test('重复建立并关闭 SSE 不累积连接名额，保留另一台设备连接', () async {
    final active = await _SseSession.open(baseUri, bearer);
    expect(active.statusCode, HttpStatus.ok);
    try {
      for (var attempt = 0; attempt < 40; attempt++) {
        final session = await _SseSession.open(baseUri, bearer);
        try {
          expect(
            session.statusCode,
            HttpStatus.ok,
            reason: '第 ${attempt + 1} 次连接',
          );
        } finally {
          await session.close();
        }
        // 只等待本机 TCP 关闭；不等待 25 秒心跳或重启服务器。
        await Future<void>.delayed(const Duration(milliseconds: 30));
      }
    } finally {
      await active.close();
    }
  });

  test('16 条活动 SSE 仍受保护，关闭其中一条后立即允许新连接', () async {
    final sessions = <_SseSession>[];
    try {
      for (var i = 0; i < 16; i++) {
        final session = await _SseSession.open(baseUri, bearer);
        sessions.add(session);
        expect(session.statusCode, HttpStatus.ok);
      }
      final rejected = await _SseSession.open(baseUri, bearer);
      try {
        expect(rejected.statusCode, HttpStatus.tooManyRequests);
      } finally {
        await rejected.close();
      }
      await sessions.removeLast().close();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      final replacement = await _SseSession.open(baseUri, bearer);
      sessions.add(replacement);
      expect(replacement.statusCode, HttpStatus.ok);
    } finally {
      await Future.wait(sessions.map((session) => session.close()));
    }
  });

  test('并发建连先保留名额，17 个请求只能建立 16 条活动 SSE', () async {
    final sessions = await Future.wait(
      List.generate(17, (_) => _SseSession.open(baseUri, bearer)),
    );
    try {
      expect(
        sessions.where((session) => session.statusCode == HttpStatus.ok).length,
        16,
      );
      expect(
        sessions
            .where(
              (session) => session.statusCode == HttpStatus.tooManyRequests,
            )
            .length,
        1,
      );
    } finally {
      await Future.wait(sessions.map((session) => session.close()));
    }
  });
}
