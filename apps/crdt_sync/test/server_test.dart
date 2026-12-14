import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_sync/crdt_sync.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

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
      final folder =
          visibleRows(handlerB.value)[rowKey('folders', ['folder-1'])];
      expect(folder?['name'], 'Inbox');
    } finally {
      await sseSub.cancel();
      sseClient.close();
      docA.dispose();
      docB.dispose();
    }
  });
}
