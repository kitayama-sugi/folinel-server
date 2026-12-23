import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:crdt_sync/crdt_sync.dart';
import 'package:crdt_sync/src/database.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;
import 'package:test/test.dart';

class _SseSession {
  _SseSession(this.client, this.statusCode, this.subscription);

  final http.Client client;
  final int statusCode;
  final StreamSubscription<String>? subscription;

  static Future<_SseSession> open(
    Uri baseUri,
    String bearer, {
    void Function()? onUpdate,
    String? clientId,
  }) async {
    final client = http.Client();
    final request = http.Request(
      'GET',
      baseUri.resolve('/api/v1/account/library/crdt/events'),
    )..headers[HttpHeaders.authorizationHeader] = bearer;
    request.headers[syncProtocolHeader] = syncProtocolVersion;
    if (clientId != null) request.headers[syncClientHeader] = clientId;
    try {
      final response = await client
          .send(request)
          .timeout(const Duration(seconds: 3));
      if (response.statusCode != HttpStatus.ok) {
        await response.stream.drain<void>();
        return _SseSession(client, response.statusCode, null);
      }
      final connected = Completer<void>();
      final subscription = response.stream
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            if (!connected.isCompleted) connected.complete();
            if (line == 'event: update') onUpdate?.call();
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

  Future<void> startServer({
    int maxDocuments = 64,
    int maxBytes = 96 * 1024 * 1024,
    int maxGlobalSse = 512,
    SqliteSynchronous sqliteSynchronous = defaultSqliteSynchronous,
    int sqliteBusyTimeoutMs = defaultSqliteBusyTimeoutMs,
    Authorize? authorize,
  }) async {
    server = await CrdtServer.open(
      '${tempDir.path}/crdt.sqlite',
      authUri: Uri.parse('http://127.0.0.1:1/unused'),
      port: 0,
      authorize:
          authorize ?? (token) async => token == bearer ? libraryId : null,
      maxCachedDocuments: maxDocuments,
      maxCachedBytes: maxBytes,
      maxGlobalSse: maxGlobalSse,
      sqliteSynchronous: sqliteSynchronous,
      sqliteBusyTimeoutMs: sqliteBusyTimeoutMs,
    );
    baseUri = Uri.parse('http://127.0.0.1:${server.port}');
  }

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('folinel_crdt_server_');
    initializeContentDatabase('${tempDir.path}/crdt.sqlite');
    await startServer();
  });

  tearDown(() async {
    await server.close();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  test('超过文档数量预算时优先回收最久未访问的库', () async {
    await server.close();
    await startServer(
      maxDocuments: 2,
      authorize: (token) async => token.substring(7),
    );
    Future<void> access(String id) async {
      final response = await http.post(
        baseUri.resolve('/api/v1/account/library/crdt/pull'),
        headers: {
          HttpHeaders.authorizationHeader: 'Bearer $id',
          syncProtocolHeader: syncProtocolVersion,
        },
        body: jsonEncode(encodePullRequest(versionVector: VersionVector({}))),
      );
      expect(response.statusCode, 200);
    }

    for (final id in ['a', 'b', 'a', 'c', 'a']) {
      await access(id);
    }
    expect(server.metrics['idleDocuments'], 2);
    expect(server.metrics['cacheMisses'], 3);
    await access('b');
    expect(server.metrics['cacheMisses'], 4);
  });

  test('健康检查与鉴权正常，首版同步协议接受 v1 并拒绝其他或缺失版本', () async {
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

    expect(syncProtocolVersion, '1');
    final accepted = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/pull'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: '1',
      },
      body: jsonEncode(encodePullRequest(versionVector: VersionVector({}))),
    );
    expect(accepted.statusCode, HttpStatus.ok);
    expect(accepted.headers[syncProtocolHeader], '1');

    for (final version in ['2', '999', null]) {
      final badVersion = await http.post(
        baseUri.resolve('/api/v1/account/library/crdt/pull'),
        headers: {
          HttpHeaders.authorizationHeader: bearer,
          HttpHeaders.contentTypeHeader: 'application/json',
          syncProtocolHeader: ?version,
        },
        body: jsonEncode(encodePullRequest(versionVector: VersionVector({}))),
      );
      expect(badVersion.statusCode, HttpStatus.upgradeRequired);
      expect(jsonDecode(badVersion.body), {
        'error': 'UNSUPPORTED_SYNC_VERSION',
      });
    }
  });

  test('正文缺失拒绝提交，上传后重试同一批文章和问答，重启后仍可读取', () async {
    Future<http.Response> post(String path, Map<String, Object?> data) =>
        http.post(
          baseUri.resolve('/api/v1/account/library/crdt/$path'),
          headers: {
            HttpHeaders.authorizationHeader: bearer,
            HttpHeaders.contentTypeHeader: 'application/json',
            syncProtocolHeader: syncProtocolVersion,
          },
          body: utf8.encode(jsonEncode(data)),
        );
    const text = '## 同步测试';
    final key = articleBodyKey(text, shared: false);
    final document = CRDTDocument(documentId: libraryId);
    addTearDown(document.dispose);
    libraryHandler(document).dispatchAll([
      rowEvent('library_entries', ['entry'], {'id': 'entry'}, 1, create: true),
      rowEvent(
        'content_bodies',
        ['entry'],
        {'entry_id': 'entry', 'body_key': key},
        1,
        create: true,
      ),
      rowEvent(
        'ai_conversations',
        ['thread'],
        {'id': 'thread', 'scope_entry_id': 'entry'},
        1,
        create: true,
      ),
      rowEvent(
        'ai_messages',
        ['reply'],
        {'id': 'reply', 'conversation_id': 'thread', 'body_key': key},
        1,
        create: true,
      ),
    ]);
    final push = encodePushRequest(changes: document.exportChanges());
    final missing = await post('push', push);
    expect(missing.statusCode, HttpStatus.conflict);
    expect(jsonDecode(missing.body), {'missingBody': key});
    final put = await post('body/put', {'key': key, 'markdown': text});
    expect(put.statusCode, HttpStatus.ok);
    expect(
      (await post('body/get', {'key': key})).statusCode,
      HttpStatus.notFound,
    );
    final retry = await post('push', push);
    expect(retry.statusCode, HttpStatus.ok);
    expect(jsonDecode(retry.body)['changed'], isTrue);
    await server.close();
    await startServer();
    final get = await post('body/get', {'key': key});
    expect(get.statusCode, HttpStatus.ok);
    expect(jsonDecode(utf8.decode(get.bodyBytes)), {
      'key': key,
      'markdown': text,
    });
    final pull = await post(
      'pull',
      encodePullRequest(versionVector: VersionVector({})),
    );
    expect(pull.statusCode, HttpStatus.ok);
    final payload = decodePullResponse(
      jsonDecode(pull.body) as Map<String, Object?>,
    );
    final replica = CRDTDocument(documentId: libraryId);
    addTearDown(replica.dispose);
    final handler = libraryHandler(replica);
    replica.import(snapshot: payload.snapshot, changes: payload.changes);
    expect(handler.value[rowKey('ai_messages', ['reply'])]['body_key'][2], key);
  });

  test('扩展与原生副本双向同步笔记、想法和删除，重试不覆盖新编辑', () async {
    Future<Map<String, dynamic>> post(String path, Map payload) async {
      final result = await http.post(
        baseUri.resolve('/api/v1/account/library/crdt/$path'),
        headers: {
          HttpHeaders.authorizationHeader: bearer,
          syncProtocolHeader: syncProtocolVersion,
        },
        body: utf8.encode(jsonEncode(payload)),
      );
      expect(result.statusCode, 200, reason: path);
      return jsonDecode(utf8.decode(result.bodyBytes));
    }

    Future<Map> write(String type, int time, Map values) => post('extension', {
      'operation': {'type': type, 'time': time, 'entry': 'entry', ...values},
    });
    const url = 'https://example.org/article';
    const text = '标注';
    final key = articleBodyKey(text, shared: false);
    await post('body/put', {'key': key, 'markdown': text});
    final save = {
      'key': key,
      'url': url,
      'title': '示例',
      'kind': 'article',
      'summary': text,
      'author': '',
      'revision': '1',
      'resultJson': jsonEncode({'schemaVersion': 1, 'canonicalUrl': url}),
    };
    await write('save', 100, save);
    final anchors = [
      {'block': 0, 'text': text, 'start': 0, 'end': 2},
    ];
    final mark = {
      'quote': text,
      'anchors': anchors,
      'color': 'green',
      'writer': 'browser',
    };
    await write('add', 101, mark);
    await write('thought', 102, {...mark, 'text': '想法'});
    await write('note', 103, {'text': '原笔记'});
    final replica = CRDTDocument(documentId: libraryId);
    addTearDown(replica.dispose);
    final handler = libraryHandler(replica);
    Future<void> pull() async {
      final page = decodePullResponse(
        await post(
          'pull',
          encodePullRequest(versionVector: replica.getVersionVector()),
        ),
      );
      replica.import(snapshot: page.snapshot, changes: page.changes);
    }

    await pull();
    final note = rowKey('article_notes', ['entry']);
    expect(visibleRow(handler.value, note)?['body'], '原笔记');
    final id = selectionKey('entry', text, anchors);
    expect(
      visibleRow(handler.value, rowKey('annotations', [id]))?['color'],
      'green',
    );
    final before = replica.getVersionVector();
    handler.dispatchAll([
      rowEvent(
        'article_notes',
        ['entry'],
        {'body': '手机笔记', 'edited_micros': 200},
        200,
      ),
      rowEvent(
        'thought_texts',
        [id, 'phone'],
        {
          'annotation_id': id,
          'writer': 'phone',
          'edited_micros': 200,
          'body': '手机想法',
        },
        200,
        create: true,
      ),
    ]);
    await post(
      'push',
      encodePushRequest(changes: replica.exportChangesNewerThan(before)),
    );
    await server.close();
    await startServer();
    expect((await write('note', 103, {'text': '原笔记'}))['changed'], false);
    final response = await post('extension', {});
    final article = response['articles'].single;
    expect(article['note']['body'], '手机笔记');
    expect(article['marks'].single['note'], '手机想法');
    expect(
      await post('extension', {'version': response['version']}),
      isNot(contains('articles')),
    );
    await write('unhighlight', 201, mark);
    await write('flag', 202, {'field': 'is_read', 'value': true});
    await write('position', 203, {
      'block': 0,
      'text': text,
      'fraction': 0.3,
      'progress': 0.4,
    });
    final web = await post('extension', {'reader': true});
    expect(web['folders'], isEmpty);
    final item = web['articles'].single;
    expect(item['marks'].single['has_highlight'], 0);
    expect(item['marks'].single['note'], '手机想法');
    expect(item['entry']['is_read'], 1);
    expect(item['position']['progress'], 0.4);
    final other = {
      ...mark,
      'anchors': [
        {...anchors.first, 'block': 1},
      ],
    };
    await write('writeThought', 204, {...other, 'text': '独立想法'});
    await pull();
    final otherId = selectionKey('entry', text, other['anchors'] as List);
    final annotation = rowKey('annotations', [otherId]);
    expect(visibleRow(handler.value, annotation)?['has_highlight'], 0);
    await write('highlight', 205, {...other, 'style': 'wavy'});
    await write('writeThought', 206, {...other, 'text': ''});
    await pull();
    expect(visibleRow(handler.value, annotation)?['style'], 'wavy');
    expect(visibleRow(handler.value, annotation)?['has_highlight'], 1);
    await write('delete', 300, {});
    await pull();
    expect(visibleRows(handler.value), isEmpty);
    expect((await post('extension', {}))['articles'], isEmpty);
    expect((await write('save', 100, save))['changed'], false);
    await write('save', 400, save);
    await write('note', 401, {'text': '重新收藏'});
    expect((await write('delete', 300, {}))['changed'], false);
    expect(
      (await post('extension', {}))['articles'].single['note']['body'],
      '重新收藏',
    );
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

  group('HTTP 推拉和持久化', () {
    CRDTDocument device() {
      final doc = CRDTDocument(documentId: libraryId);
      addTearDown(doc.dispose);
      libraryHandler(doc);
      return doc;
    }

    Future<http.Response> request(
      String path,
      Map<String, Object?> body, {
      String? clientId,
    }) => http.post(
      baseUri.resolve('/api/v1/account/library/crdt/$path'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: syncProtocolVersion,
        syncClientHeader: ?clientId,
      },
      body: jsonEncode(body),
    );

    Future<Map<String, Object?>> post(
      String path,
      Map<String, Object?> body,
    ) async {
      final response = await request(path, body);
      expect(response.statusCode, HttpStatus.ok);
      return jsonDecode(response.body) as Map<String, Object?>;
    }

    Future<void> push(List<Change> changes) async {
      final result = decodePushResponse(
        await post('push', encodePushRequest(changes: changes)),
      );
      expect(result.changed, isTrue);
    }

    Future<
      ({Snapshot? snapshot, List<Change> changes, VersionVector versionVector})
    >
    pull(CRDTDocument doc) async {
      final result = decodePullResponse(
        await post(
          'pull',
          encodePullRequest(versionVector: doc.getVersionVector()),
        ),
      );
      expect(
        doc.import(snapshot: result.snapshot, changes: result.changes),
        isNonNegative,
      );
      return result;
    }

    void addFolders(CRDTDocument doc, int first, int last) {
      final handler = libraryHandler(doc);
      // 每次 dispatch 单独提交一次变更，经过正式的 500 条自动压缩阈值。
      for (var i = first; i <= last; i++) {
        handler.dispatch(
          rowEvent('folders', ['f$i'], {'name': 'f$i'}, i, create: true),
        );
      }
    }

    test('提交只跳过唯一的上传连接；旧版、无效和重复标识仍通知所有连接', () async {
      const sender = 'c75bfba0-f322-4567-a136-343231f4c0ae';
      const other = 'bfe642d9-af3e-4bc6-a224-9c4f217ae889';
      final received = <int>[];
      Future<void> listen(String? id) async {
        final index = received.length;
        received.add(0);
        final session = await _SseSession.open(
          baseUri,
          bearer,
          clientId: id,
          onUpdate: () => received[index]++,
        );
        addTearDown(session.close);
        expect(session.statusCode, 200);
      }

      await listen(sender);
      await listen(other);
      await listen(null);
      await listen('invalid');
      final source = device();
      var index = 0;
      Future<void> commit(String? id, List<int> expected) async {
        final before = source.getVersionVector();
        index++;
        addFolders(source, index, index);
        final response = await request(
          'push',
          encodePushRequest(changes: source.exportChangesNewerThan(before)),
          clientId: id,
        );
        expect(response.statusCode, 200);
        for (
          var retry = 0;
          retry < 100 && !equals(expected).matches(received, {});
          retry++
        ) {
          await Future<void>.delayed(const Duration(milliseconds: 10));
        }
        expect(received, expected);
      }

      await commit(sender, [0, 1, 1, 1]);
      await commit(other, [1, 1, 2, 2]);
      await commit(null, [2, 2, 3, 3]);
      await commit('invalid', [3, 3, 4, 4]);
      await listen(sender);
      await commit(sender, [4, 4, 5, 5, 1]);
    });

    test('超出字节预算的文档写完即卸载，重读仍可见，指标不含身份或内容', () async {
      await server.close();
      await startServer(maxBytes: 1);
      final source = device();
      addFolders(source, 1, 2);
      await push(source.exportChanges());
      expect(server.metrics['idleDocuments'], 0);
      expect((await pull(device())).changes, hasLength(2));
      expect(server.metrics['idleBytesEstimated'], 0);
      expect(server.metrics['cacheMisses'], 2);
      expect(server.metrics['deltaPages'], 1);
      expect(server.metrics['deltaJsonBytes'], isPositive);
      expect(server.metrics['syncRequests'], 2);
      expect(server.metrics.values, everyElement(isA<int>()));
    });

    test('快照和文档合计超预算时，五片连续下载只加载一次，不超缓存上限', () async {
      final source = device();
      libraryHandler(source).dispatch(
        rowEvent(
          'folders',
          ['big'],
          {'name': 'a' * (3 * 1024 * 1024)},
          1,
          create: true,
        ),
      );
      source.takeSnapshot();
      final snapshot = source.snapshot!;
      await post('push', encodePushRequest(changes: [], snapshot: snapshot));
      await server.close();
      const budget = 4 * 1024 * 1024;
      await startServer(maxBytes: budget);
      final incoming = SyncAssembly();
      for (var index = 0; index < 5; index++) {
        final page = await post(
          'pull',
          encodePullRequest(
            versionVector: VersionVector({}),
            paged: true,
            cursor: incoming.cursor,
          ),
        );
        final data = incoming.add(page['chunk'] as Map<String, Object?>);
        if (index == 4) {
          expect(Snapshot.fromBytes(data!).id, snapshot.id);
        } else {
          expect(data, isNull);
        }
        expect(server.metrics['idleBytesEstimated'], lessThanOrEqualTo(budget));
      }
      expect(server.metrics['cacheMisses'], 1);
      expect(server.metrics['idleBytesEstimated'], 0);
    });

    test('只剩续传快照时替换快照，旧游标从新快照首片恢复', () async {
      await server.close();
      await startServer(maxBytes: 1500 * 1024);
      final source = device();
      libraryHandler(source).dispatch(
        rowEvent(
          'folders',
          ['big'],
          {'name': 'a' * syncPageBytes},
          1,
          create: true,
        ),
      );
      final incoming = SyncAssembly();
      Future<Map<String, Object?>> fragment() async {
        final page = await post(
          'pull',
          encodePullRequest(
            versionVector: VersionVector({}),
            paged: true,
            cursor: incoming.cursor,
          ),
        );
        return page['chunk'] as Map<String, Object?>;
      }

      await post(
        'push',
        encodePushRequest(changes: [], snapshot: source.takeSnapshot()),
      );
      final first = await fragment();
      expect(incoming.add(first), isNull);
      addFolders(source, 2, 2);
      final next = source.takeSnapshot();
      await post('push', encodePushRequest(changes: [], snapshot: next));
      final replacement = await fragment();
      expect(replacement['offset'], 0);
      expect(replacement['digest'], isNot(first['digest']));
      incoming.clear();
      expect(incoming.add(replacement), isNull);
      expect(Snapshot.fromBytes(incoming.add(await fragment())!).id, next.id);
    });

    test('第 501 条只更新阅读进度，跨快照和重启仍只拉一次增量', () async {
      final phone = device();
      final reader = device();
      final handler = libraryHandler(phone);
      for (var i = 1; i <= 100; i++) {
        handler.dispatch(
          rowEvent(
            'content_bodies',
            ['id$i'],
            {'text': 'x' * (100 * 1024)},
            i,
            create: true,
          ),
        );
      }
      void advance(int i) => handler.dispatch(
        rowEvent(
          'reading_positions',
          ['id1'],
          {'offset': i},
          i,
          create: i == 101,
        ),
      );
      for (var i = 101; i <= 500; i++) {
        advance(i);
      }
      final initial = phone.exportChanges();
      expect(reader.importChanges(initial), 500);
      await push(initial);
      final before = reader.getVersionVector();
      advance(501);
      final update = phone.exportChangesNewerThan(before);
      await push(update);

      final response = await request(
        'pull',
        encodePullRequest(versionVector: before, paged: true),
      );
      expect(response.statusCode, HttpStatus.ok);
      expect(response.bodyBytes.length, lessThan(1024));
      final page = jsonDecode(response.body) as Map<String, Object?>;
      expect(page['more'], isFalse);
      final delta = decodePullResponse(page);
      expect(delta.changes, update);
      expect(phone.exportChangesNewerThan(delta.versionVector), isEmpty);
      final retry = await post('push', encodePushRequest(changes: update));
      expect(decodePushResponse(retry).changed, isFalse);

      await server.close();
      await startServer();
      final incremental = await pull(reader);
      expect(incremental.snapshot, isNull);
      expect(incremental.changes, update);
      final key = rowKey('reading_positions', ['id1']);
      expect(visibleRows(libraryHandler(reader).value)[key]?['offset'], 501);
      expect((await pull(reader)).changes, isEmpty);
    });

    test('触发压缩的是迟到的离线变更时，已追平的设备只拉该变更', () async {
      final offline = device();
      final online = device();
      addFolders(offline, 1, 1);
      addFolders(online, 2, 501);
      await push(online.exportChanges());
      await push(offline.exportChanges());
      final result = await pull(online);
      expect(result.snapshot, isNull);
      expect(result.changes, offline.exportChanges());
      expect(visibleRows(libraryHandler(online).value), hasLength(501));
    });

    test('大正文超过保留预算时折入快照，后续小变更仍可单独拉取', () async {
      final phone = device();
      final reader = device();
      addFolders(phone, 1, 499);
      final text = 'x' * (4 * 1024 * 1024);
      libraryHandler(phone).dispatch(
        rowEvent('content_bodies', ['big'], {'text': text}, 500, create: true),
      );
      expect(reader.importChanges(phone.exportChanges()), 500);
      addFolders(phone, 501, 501);
      await push(phone.exportChanges());
      await server.close();
      await startServer();

      final incremental = await pull(reader);
      expect(incremental.snapshot, isNull);
      expect(incremental.changes, hasLength(1));
      final fresh = device();
      final recovery = await pull(fresh);
      expect(recovery.snapshot, isNotNull);
      expect(recovery.changes, incremental.changes);
      final rows = visibleRows(libraryHandler(fresh).value);
      expect(rows[rowKey('content_bodies', ['big'])]?['text'], text);
      expect(rows, hasLength(501));
    });

    test('跨作者保留 128 条增量，缺少任一作者的快照前置版本时补快照', () async {
      final phone = device();
      final desktop = device();
      final recent = device();
      final behind = device();
      addFolders(phone, 1, 372);
      await push(phone.exportChanges());
      await pull(behind);
      await pull(desktop);
      addFolders(desktop, 373, 373);
      await push(desktop.exportChangesNewerThan(phone.getVersionVector()));
      await pull(recent);
      await pull(phone);
      libraryHandler(recent)
          .dispatch(rowEvent('folders', ['f1'], {'name': '离线修改'}, 1000));
      addFolders(phone, 374, 437);
      await push(phone.exportChangesNewerThan(desktop.getVersionVector()));
      await pull(desktop);
      addFolders(desktop, 438, 501);
      await push(desktop.exportChangesNewerThan(phone.getVersionVector()));
      await server.close();
      await startServer();

      final delta = await pull(recent);
      expect(delta.snapshot, isNull);
      expect(delta.changes, hasLength(128));
      final recovery = await pull(behind);
      expect(recovery.snapshot, isNotNull);
      expect(
        visibleRows(libraryHandler(behind).value),
        visibleRows(libraryHandler(desktop).value),
      );
      final local = recent.exportChangesNewerThan(delta.versionVector);
      expect(local, hasLength(1));
      await push(local);
      await pull(behind);
      expect(
        visibleRows(libraryHandler(behind).value),
        visibleRows(libraryHandler(recent).value),
      );
    });

    test('增量分页仅从已应用版本继续，旧客户端仍一次获取全部', () async {
      final source = device();
      addFolders(source, 1, 400);
      await push(source.exportChanges());
      final target = device();
      final first = await post(
        'pull',
        encodePullRequest(
          versionVector: target.getVersionVector(),
          paged: true,
        ),
      );
      expect(first['more'], true);
      final page = decodePullResponse(first);
      expect(target.importChanges(page.changes), page.changes.length);
      expect(page.changes.length, lessThan(400));
      final next = await post(
        'pull',
        encodePullRequest(
          versionVector: target.getVersionVector(),
          paged: true,
        ),
      );
      expect(next['more'], false);
      final rest = decodePullResponse(next);
      expect(target.importChanges(rest.changes), rest.changes.length);
      expect(visibleRows(libraryHandler(target).value).length, 400);
      expect((await pull(device())).changes, hasLength(400));
    });

    test('大变更上传可续传，最后一片前不发布；压缩后分片补快照并继续追增量', () async {
      final source = device();
      libraryHandler(source).dispatch(
        rowEvent(
          'folders',
          ['big'],
          {'name': 'x' * (syncPageBytes * 2)},
          1,
          create: true,
        ),
      );
      final pages = changeBatches(source.exportChanges()).toList();
      expect(pages.length, greaterThan(2));
      for (final page in pages.take(pages.length - 1)) {
        expect(jsonEncode(page).length, lessThanOrEqualTo(syncPageBytes));
        expect((await post('push', page))['nextOffset'], isPositive);
      }
      expect((await pull(device())).changes, isEmpty);
      expect(
        server.metrics['uploadBytes'],
        (pages.last['chunk'] as Map)['offset'],
      );
      expect(
        (await post('push', pages.first))['nextOffset'],
        (pages.last['chunk'] as Map)['offset'],
      );
      expect(
        decodePushResponse(await post('push', pages.last)).changed,
        isTrue,
      );
      expect(server.metrics['uploadBytes'], 0);
      final before = source.getVersionVector();
      addFolders(source, 1, 500);
      await push(source.exportChangesNewerThan(before));
      final after = source.getVersionVector();
      addFolders(source, 501, 502);
      await push(source.exportChangesNewerThan(after));
      final target = device();
      final incoming = SyncAssembly();
      var count = 0;
      while (true) {
        final page = await post(
          'pull',
          encodePullRequest(
            versionVector: target.getVersionVector(),
            paged: true,
            cursor: incoming.cursor,
          ),
        );
        expect(jsonEncode(page).length, lessThanOrEqualTo(syncPageBytes));
        if (page['chunk'] == null) {
          final rest = decodePullResponse(page);
          // 快照之后有保留的 128 条和刚写入的两条，断点恢复不能丢失任何一条。
          expect(target.importChanges(rest.changes), 128 + 2);
          expect(rest.changes.newerThan(after), hasLength(2));
          break;
        }
        count++;
        if (count == 1) {
          await server.close();
          await startServer();
        }
        final bytes = incoming.add(page['chunk'] as Map<String, Object?>);
        if (bytes != null) {
          expect(target.importSnapshot(Snapshot.fromBytes(bytes)), isTrue);
        }
      }
      expect(count, greaterThan(2));
      expect(server.metrics['snapshotPages'], count - 1);
      expect(server.metrics['snapshotJsonBytes'], isPositive);
      expect(visibleRows(libraryHandler(target).value).length, 503);
    });

    CRDTSqlite openTestDatabase() {
      final db = CRDTSqlite.open('${tempDir.path}/crdt.sqlite');
      addTearDown(db.close);
      return db;
    }

    test('写入失败不确认、不通知、不暴露内存变更；重试仅通知一次，重启后仍可读', () async {
      final phone = device();
      addFolders(phone, 1, 1);
      await push(phone.exportChanges());
      final before = phone.getVersionVector();
      addFolders(phone, 2, 3);
      final body = encodePushRequest(
        changes: phone.exportChangesNewerThan(before),
      );
      final updated = Completer<void>();
      var notifications = 0;
      final session = await _SseSession.open(
        baseUri,
        bearer,
        onUpdate: () {
          notifications++;
          if (!updated.isCompleted) updated.complete();
        },
      );
      addTearDown(session.close);
      final db = openTestDatabase();
      // 让批次的第二条写入失败，第一条也必须回滚。
      db.database.execute('''
        CREATE TRIGGER fail_batch BEFORE INSERT ON changes
        WHEN (SELECT count(*) FROM changes) = 2
        BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END
      ''');
      for (var i = 0; i < 2; i++) {
        final failed = await request('push', body);
        expect(failed.statusCode, HttpStatus.serviceUnavailable);
        expect(failed.body, isEmpty);
        final observer = device();
        final result = await pull(observer);
        expect(visibleRows(libraryHandler(observer).value), hasLength(1));
        expect(
          phone.exportChangesNewerThan(result.versionVector),
          hasLength(2),
        );
      }
      expect(notifications, 0);
      db.database.execute('DROP TRIGGER fail_batch');
      expect(decodePushResponse(await post('push', body)).changed, isTrue);
      await updated.future.timeout(const Duration(seconds: 3));
      expect(decodePushResponse(await post('push', body)).changed, isFalse);
      await server.close();
      await startServer();
      final reopened = device();
      await pull(reopened);
      expect(
        visibleRows(libraryHandler(reopened).value),
        visibleRows(libraryHandler(phone).value),
      );
      expect(notifications, 1);
    });

    test('缺少前置变更时整批拒绝，补齐后重试才保存', () async {
      final phone = device();
      addFolders(phone, 1, 3);
      final changes = phone.exportChanges();
      final failed = await request(
        'push',
        encodePushRequest(changes: [changes.first, changes.last]),
      );
      expect(failed.statusCode, HttpStatus.badRequest);
      expect((await pull(device())).changes, isEmpty);
      await push(changes);
      expect((await pull(device())).changes, hasLength(3));
    });

    test('压缩时快照写入失败，重启后只保留之前已确认的记录，重试可再次压缩', () async {
      final phone = device();
      addFolders(phone, 1, 1);
      await push(phone.exportChanges());
      final before = phone.getVersionVector();
      addFolders(phone, 2, 501);
      final pending = phone.exportChangesNewerThan(before);
      final db = openTestDatabase();
      db.database.execute('''
        CREATE TRIGGER fail_snapshot BEFORE INSERT ON snapshots
        BEGIN SELECT RAISE(ABORT, '模拟快照写入失败'); END
      ''');
      final failed = await request('push', encodePushRequest(changes: pending));
      expect(failed.statusCode, HttpStatus.serviceUnavailable);
      db.database.execute('DROP TRIGGER fail_snapshot');
      await server.close();
      await startServer();
      final observer = device();
      await pull(observer);
      expect(visibleRows(libraryHandler(observer).value), hasLength(1));
      await push(pending);
      expect((await pull(observer)).snapshot, isNotNull);
      expect(visibleRows(libraryHandler(observer).value), hasLength(501));
    });

    test('自动压缩保留的增量写入失败时快照也回滚，重启后可以重试', () async {
      final phone = device();
      final reader = device();
      addFolders(phone, 1, 500);
      await push(phone.exportChanges());
      await pull(reader);
      addFolders(phone, 501, 501);
      final update = phone.exportChangesNewerThan(reader.getVersionVector());
      final db = openTestDatabase();
      db.database.execute('''
        CREATE TRIGGER fail_retained BEFORE INSERT ON changes
        WHEN EXISTS (SELECT 1 FROM snapshots)
        BEGIN SELECT RAISE(ABORT, '模拟保留增量写入失败'); END
      ''');
      final failed = await request('push', encodePushRequest(changes: update));
      expect(failed.statusCode, HttpStatus.serviceUnavailable);
      db.database.execute('DROP TRIGGER fail_retained');
      await server.close();
      await startServer();
      expect((await pull(reader)).changes, isEmpty);
      final initial = await pull(device());
      expect(initial.snapshot, isNull);
      expect(initial.changes, hasLength(500));
      await push(update);
      expect((await pull(reader)).changes, update);
    });

    test('快照与后续增量必须一起提交，增量失败不能替换原快照', () async {
      final phone = device();
      addFolders(phone, 1, 1);
      final first = phone.takeSnapshot();
      await post('push', encodePushRequest(snapshot: first, changes: []));
      addFolders(phone, 2, 2);
      final second = phone.takeSnapshot();
      addFolders(phone, 3, 3);
      final body = encodePushRequest(
        snapshot: second,
        changes: phone.exportChanges(),
      );
      final db = openTestDatabase();
      db.database.execute('''
        CREATE TRIGGER fail_tail BEFORE INSERT ON changes
        BEGIN SELECT RAISE(ABORT, '模拟增量写入失败'); END
      ''');
      expect(
        (await request('push', body)).statusCode,
        HttpStatus.serviceUnavailable,
      );
      expect((await pull(device())).snapshot?.id, first.id);
      db.database.execute('DROP TRIGGER fail_tail');
      expect(decodePushResponse(await post('push', body)).changed, isTrue);
      await server.close();
      await startServer();
      final observer = device();
      expect((await pull(observer)).snapshot?.id, second.id);
      expect(visibleRows(libraryHandler(observer).value), hasLength(3));
    });

    test('重试携带旧快照和重复变更时仍保存新增量，保留其他设备已提交的记录', () async {
      final phone = device();
      final tablet = device();
      addFolders(phone, 1, 1);
      final first = phone.takeSnapshot();
      await post('push', encodePushRequest(snapshot: first, changes: []));
      await pull(tablet);
      addFolders(tablet, 2, 2);
      await push(tablet.exportChanges());
      addFolders(phone, 3, 3);
      final second = phone.takeSnapshot();
      await post('push', encodePushRequest(snapshot: second, changes: []));
      addFolders(tablet, 4, 4);
      final changes = tablet.exportChanges();
      final retry = encodePushRequest(
        snapshot: first,
        changes: [...changes, ...changes],
      );
      expect(decodePushResponse(await post('push', retry)).changed, isTrue);
      expect(decodePushResponse(await post('push', retry)).changed, isFalse);
      await server.close();
      await startServer();
      final observer = device();
      final result = await pull(observer);
      expect(result.snapshot?.id, second.id);
      expect(result.changes, hasLength(2));
      expect(visibleRows(libraryHandler(observer).value), hasLength(4));
    });

    test('WAL 模式下只读事务不阻塞提交，写锁冲突回滚且释放后可重试', () async {
      await server.close();
      await startServer(sqliteBusyTimeoutMs: 50);
      final phone = device();
      addFolders(phone, 1, 1);
      await push(phone.exportChanges());
      addFolders(phone, 2, 2);
      final body = encodePushRequest(changes: phone.exportChanges());
      final db = openTestDatabase();
      // WAL 模式下并发只读事务不应阻塞写入
      db.database.execute('BEGIN');
      try {
        db.database.select('SELECT count(*) FROM changes');
        expect(decodePushResponse(await post('push', body)).changed, isTrue);
      } finally {
        db.database.execute('ROLLBACK');
      }
      // 并发写锁（BEGIN IMMEDIATE）冲突时回滚，释放锁后重试成功
      addFolders(phone, 3, 3);
      final third = encodePushRequest(changes: phone.exportChanges());
      db.database.execute('BEGIN IMMEDIATE');
      try {
        expect(
          (await request('push', third)).statusCode,
          HttpStatus.serviceUnavailable,
        );
      } finally {
        db.database.execute('ROLLBACK');
      }
      final observer = device();
      await pull(observer);
      expect(visibleRows(libraryHandler(observer).value), hasLength(2));
      expect(decodePushResponse(await post('push', third)).changed, isTrue);
      expect(db.changeStorageForDocument(libraryId).count, 3);
    });

    test('已有一条记录的设备补齐 501 条，追平后只拉增量', () async {
      final phone = device();
      final tablet = device();
      addFolders(phone, 1, 1);
      await push(phone.exportChanges());
      final initial = await pull(tablet);
      expect(initial.snapshot, isNull);
      expect(visibleRows(libraryHandler(tablet).value), hasLength(1));

      addFolders(phone, 2, 501);
      await push(phone.exportChangesNewerThan(initial.versionVector));
      final recovered = await pull(tablet);
      expect(recovered.snapshot, isNotNull);
      expect(
        visibleRows(libraryHandler(tablet).value),
        visibleRows(libraryHandler(phone).value),
      );

      addFolders(phone, 502, 502);
      await push(phone.exportChangesNewerThan(recovered.versionVector));
      final incremental = await pull(tablet);
      expect(incremental.snapshot, isNull);
      expect(incremental.changes, hasLength(1));
      expect(visibleRows(libraryHandler(tablet).value), hasLength(502));
      final repeated = await pull(tablet);
      expect(repeated.snapshot, isNull);
      expect(repeated.changes, isEmpty);
    });

    test('跨两次压缩并重启后，补齐其他作者的快照和增量，离线修改仍可上传', () async {
      final phone = device();
      final tablet = device();
      final desktop = device();
      addFolders(phone, 1, 501);
      await push(phone.exportChanges());
      final first = await pull(tablet);
      expect(first.snapshot, isNotNull);
      await pull(desktop);
      libraryHandler(tablet)
          .dispatch(rowEvent('folders', ['f1'], {'name': '离线编辑'}, 2000));

      addFolders(desktop, 502, 1002);
      await push(desktop.exportChangesNewerThan(first.versionVector));
      final beforeTail = desktop.getVersionVector();
      addFolders(desktop, 1003, 1003);
      await push(desktop.exportChangesNewerThan(beforeTail));
      await server.close();
      await startServer();

      final result = await pull(tablet);
      expect(result.snapshot, isNotNull);
      expect(result.snapshot!.id, isNot(first.snapshot!.id));
      expect(result.changes, hasLength(128 + 1));
      expect(result.changes.newerThan(beforeTail), hasLength(1));
      final rows = visibleRows(libraryHandler(tablet).value);
      expect(rows, hasLength(1003));
      expect(rows[rowKey('folders', ['f1'])]?['name'], '离线编辑');
      final pending = tablet.exportChangesNewerThan(result.versionVector);
      expect(pending, hasLength(1));
      await push(pending);
      expect((await pull(desktop)).snapshot, isNull);
      expect(visibleRows(libraryHandler(desktop).value), rows);
    });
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

  test('可配置全局 SSE 上限生效并记录 sseMaxGlobal 与 sseRejected 指标', () async {
    await server.close();
    expect(
      () => startServer(maxGlobalSse: 0),
      throwsRangeError,
    );
    await startServer(
      maxGlobalSse: 2,
      authorize: (token) async => token.substring(7),
    );
    expect(server.metrics['sseMaxGlobal'], 2);
    expect(server.metrics['sseRejected'], 0);

    final s1 = await _SseSession.open(baseUri, 'Bearer user-1');
    final s2 = await _SseSession.open(baseUri, 'Bearer user-2');
    final s3 = await _SseSession.open(baseUri, 'Bearer user-3');
    try {
      expect(s1.statusCode, HttpStatus.ok);
      expect(s2.statusCode, HttpStatus.ok);
      expect(s3.statusCode, HttpStatus.tooManyRequests);
      expect(server.metrics['sseActive'], 2);
      expect(server.metrics['sseRejected'], 1);

      await s1.close();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      final s4 = await _SseSession.open(baseUri, 'Bearer user-4');
      try {
        expect(s4.statusCode, HttpStatus.ok);
        expect(server.metrics['sseActive'], 2);
      } finally {
        await s4.close();
      }
    } finally {
      await s1.close();
      await s2.close();
      await s3.close();
    }
  });

  test('扩展端点支持新建与编辑文件夹/标签，并按 x-folinel-sync-client 跳过自通知', () async {
    const senderClient = '11111111-2222-4333-8444-555555555555';
    const otherClient = '66666666-7777-4888-9999-aaaaaaaaaaaa';
    var senderEvents = 0;
    var otherEvents = 0;
    final senderSse = await _SseSession.open(
      baseUri,
      bearer,
      clientId: senderClient,
      onUpdate: () => senderEvents++,
    );
    final otherSse = await _SseSession.open(
      baseUri,
      bearer,
      clientId: otherClient,
      onUpdate: () => otherEvents++,
    );
    addTearDown(senderSse.close);
    addTearDown(otherSse.close);

    Future<http.Response> postRaw(
      String path,
      Map<String, Object?> body, {
      String? clientId = senderClient,
    }) => http.post(
      baseUri.resolve('/api/v1/account/library/crdt/$path'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: syncProtocolVersion,
        syncClientHeader: ?clientId,
      },
      body: jsonEncode(body),
    );

    Future<Map<String, dynamic>> postOk(
      String path,
      Map<String, Object?> body, {
      String? clientId = senderClient,
    }) async {
      final response = await postRaw(path, body, clientId: clientId);
      expect(response.statusCode, HttpStatus.ok, reason: path);
      return jsonDecode(utf8.decode(response.bodyBytes))
          as Map<String, dynamic>;
    }

    const url = 'https://example.org/collections';
    const body = '收藏测试正文';
    final key = articleBodyKey(body, shared: false);
    await postOk('body/put', {'key': key, 'markdown': body});
    await postOk('extension', {
      'operation': {
        'type': 'save',
        'entry': 'entry-1',
        'time': 1000000,
        'url': url,
        'title': '集合测试',
        'author': '',
        'summary': body,
        'cover': null,
        'kind': 'article',
        'revision': 'r1',
        'key': key,
        'resultJson': jsonEncode({'schemaVersion': 1, 'canonicalUrl': url}),
        'refresh': false,
      },
    });

    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folderCreate',
          'id': 'folder-root',
          'name': '  阅读清单  ',
          'time': 2000000,
        },
      }))['changed'],
      true,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folderCreate',
          'id': 'folder-child',
          'parentId': 'folder-root',
          'name': '前端',
          'time': 3000000,
        },
      }))['changed'],
      true,
    );
    // 幂等重放不会再次写入
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folderCreate',
          'id': 'folder-root',
          'name': '阅读清单',
          'time': 2000000,
        },
      }))['changed'],
      false,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'tagCreate',
          'id': 'tag-1',
          'name': '精选',
          'time': 4000000,
        },
      }))['changed'],
      true,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folder',
          'entry': 'entry-1',
          'folder': 'folder-child',
          'time': 5000000,
        },
      }))['changed'],
      true,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'tag',
          'entry': 'entry-1',
          'tag': 'tag-1',
          'enabled': true,
          'time': 6000000,
        },
      }))['changed'],
      true,
    );

    final snapshot = await postOk('extension', {'reader': true});
    expect(
      snapshot['folders'],
      unorderedEquals([
        {
          'id': 'folder-root',
          'parent_id': null,
          'name': '阅读清单',
          'created_at': 2,
        },
        {
          'id': 'folder-child',
          'parent_id': 'folder-root',
          'name': '前端',
          'created_at': 3,
        },
      ]),
    );
    expect(snapshot['tags'], [
      {'id': 'tag-1', 'name': '精选', 'created_at': 4},
    ]);
    expect(snapshot['entry_folders'], [
      {'entry_id': 'entry-1', 'folder_id': 'folder-child'},
    ]);
    expect(snapshot['entry_tags'], [
      {'entry_id': 'entry-1', 'tag_id': 'tag-1'},
    ]);

    // 较旧的清空操作不覆盖更新的归属
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folder',
          'entry': 'entry-1',
          'folder': null,
          'time': 4500000,
        },
      }))['changed'],
      false,
    );
    // 移出文件夹并取消标签，随后再次重新绑定
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folder',
          'entry': 'entry-1',
          'folder': null,
          'time': 7000000,
        },
      }))['changed'],
      true,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'tag',
          'entry': 'entry-1',
          'tag': 'tag-1',
          'enabled': false,
          'time': 7100000,
        },
      }))['changed'],
      true,
    );
    var cleared = await postOk('extension', {'reader': true});
    expect(cleared['entry_folders'], isEmpty);
    expect(cleared['entry_tags'], isEmpty);

    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'folder',
          'entry': 'entry-1',
          'folder': 'folder-root',
          'time': 8000000,
        },
      }))['changed'],
      true,
    );
    expect(
      (await postOk('extension', {
        'operation': {
          'type': 'tag',
          'entry': 'entry-1',
          'tag': 'tag-1',
          'enabled': true,
          'time': 8100000,
        },
      }))['changed'],
      true,
    );
    var restored = await postOk('extension', {'reader': true});
    expect(restored['entry_folders'], [
      {'entry_id': 'entry-1', 'folder_id': 'folder-root'},
    ]);
    expect(restored['entry_tags'], [
      {'entry_id': 'entry-1', 'tag_id': 'tag-1'},
    ]);

    // 非法输入返回 400
    expect(
      (await postRaw('extension', {
        'operation': {
          'type': 'folderCreate',
          'id': 'bad-folder',
          'name': '   ',
          'time': 9000000,
        },
      })).statusCode,
      HttpStatus.badRequest,
    );
    expect(
      (await postRaw('extension', {
        'operation': {
          'type': 'tag',
          'entry': 'entry-1',
          'tag': 'tag-1',
          'enabled': 'yes',
          'time': 9000001,
        },
      })).statusCode,
      HttpStatus.badRequest,
    );

    // 删除文章时，关联归属不再出现在 reader 投影中
    await postOk('extension', {
      'operation': {'type': 'delete', 'entry': 'entry-1', 'time': 9500000},
    });
    final afterDelete = await postOk('extension', {'reader': true});
    expect(afterDelete['entry_folders'], isEmpty);
    expect(afterDelete['entry_tags'], isEmpty);

    // 确认 SSE 通知仅发给其他客户端，发送方自身被跳过
    for (var i = 0; i < 50 && otherEvents == 0; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(otherEvents, greaterThan(0));
    expect(senderEvents, 0);
  });

  test('DB 写入延迟指标覆盖 body/put 与 push，并在 takeMetricsSnapshot 后重置窗口', () async {
    expect(server.metrics['dbWriteCount'], 0);
    expect(server.metrics['dbWriteWindowCount'], 0);
    expect(server.metrics['dbWriteWindowMaxUs'], 0);
    expect(server.metrics['dbWriteWindowP95Us'], 0);

    const markdown = '写入耗时监控测试正文';
    final key = articleBodyKey(markdown, shared: false);
    final putRes = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/body/put'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: syncProtocolVersion,
      },
      body: jsonEncode({'key': key, 'markdown': markdown}),
    );
    expect(putRes.statusCode, HttpStatus.ok);
    expect(server.metrics['dbWriteCount'], 1);
    expect(server.metrics['dbWriteWindowCount'], 1);

    final doc = CRDTDocument(documentId: libraryId);
    addTearDown(doc.dispose);
    libraryHandler(doc).dispatch(
      rowEvent('folders', ['f-metric'], {'name': 'Metrics'}, 1, create: true),
    );
    final pushRes = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/push'),
      headers: {
        HttpHeaders.authorizationHeader: bearer,
        HttpHeaders.contentTypeHeader: 'application/json',
        syncProtocolHeader: syncProtocolVersion,
      },
      body: jsonEncode(encodePushRequest(changes: doc.exportChanges())),
    );
    expect(pushRes.statusCode, HttpStatus.ok);

    final snapshot = server.takeMetricsSnapshot();
    expect(snapshot['dbWriteCount'], 2);
    expect(snapshot['dbWriteWindowCount'], 2);
    expect(snapshot['dbWriteElapsedUs'], greaterThanOrEqualTo(0));
    expect(snapshot['dbWriteWindowMaxUs'], greaterThanOrEqualTo(snapshot['dbWriteWindowP95Us']!));
    expect(snapshot.values, everyElement(isA<int>()));

    // 快照后窗口清零，累计计数保留
    expect(server.metrics['dbWriteCount'], 2);
    expect(server.metrics['dbWriteWindowCount'], 0);
    expect(server.metrics['dbWriteWindowMaxUs'], 0);
    expect(server.metrics['dbWriteWindowP95Us'], 0);
  });

  test('HTTP 正文接口透明压缩落盘、兼容读取并统计压缩与去重指标', () async {
    final longMarkdown = List.generate(
      40,
      (i) => '## 章节 $i\n\n这是一篇通过 HTTP body/put 上传并自动无损压缩存储的测试文章内容。\n',
    ).join();
    final key = articleBodyKey(longMarkdown, shared: false);
    final headers = {
      HttpHeaders.authorizationHeader: bearer,
      HttpHeaders.contentTypeHeader: 'application/json',
      syncProtocolHeader: syncProtocolVersion,
    };

    final put1 = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/body/put'),
      headers: headers,
      body: jsonEncode({'key': key, 'markdown': longMarkdown}),
    );
    expect(put1.statusCode, HttpStatus.ok);

    // 重复上传同一正文命中去重
    final put2 = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/body/put'),
      headers: headers,
      body: jsonEncode({'key': key, 'markdown': longMarkdown}),
    );
    expect(put2.statusCode, HttpStatus.ok);

    // 发布引用后再通过 HTTP 读取
    final doc = CRDTDocument(documentId: libraryId);
    addTearDown(doc.dispose);
    libraryHandler(doc).dispatch(
      rowEvent('content_bodies', ['a-compress'], {'body_key': key}, 1, create: true),
    );
    final pushRes = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/push'),
      headers: headers,
      body: jsonEncode(encodePushRequest(changes: doc.exportChanges())),
    );
    expect(pushRes.statusCode, HttpStatus.ok);

    final getRes = await http.post(
      baseUri.resolve('/api/v1/account/library/crdt/body/get'),
      headers: headers,
      body: jsonEncode({'key': key}),
    );
    expect(getRes.statusCode, HttpStatus.ok);
    final body = jsonDecode(getRes.body) as Map<String, Object?>;
    expect(body['key'], key);
    expect(body['markdown'], longMarkdown);

    expect(server.metrics['bodyPutCount'], 2);
    expect(server.metrics['bodyPutDedupHits'], 1);
    expect(server.metrics['bodyPutRawBytes'], utf8.encode(longMarkdown).length);
    expect(
      server.metrics['bodyPutStoredBytes'],
      lessThan(server.metrics['bodyPutRawBytes']!),
    );
    expect(server.metrics['bodyReadCount'], 1);
  });
}
