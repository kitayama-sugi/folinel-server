import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;

typedef Authorize = Future<String?> Function(String bearer);

const _maxBodyBytes = 32 * 1024 * 1024;
const _maxGlobalSse = 512;
const _maxAccountSse = 16;
const _idleDuration = Duration(minutes: 10);
const _keepaliveInterval = Duration(seconds: 25);
const _defaultAuthCacheTtl = Duration(minutes: 3);
const _maxAuthCacheEntries = 2048;

/// 官方 CRDT HTTP + SSE 服务端：
/// /push 和 /pull 负责数据同步，/events 通过 SSE 推送轻量更新通知。
class CrdtServer {
  CrdtServer._(this._backend, this._store, this._sse, this._http, this._client);

  final CRDTSqlite _backend;
  final _DocumentStore _store;
  final _SseHub _sse;
  final HttpServer _http;
  final http.Client? _client;

  int get port => _http.port;

  static Future<CrdtServer> open(
    String path, {
    required Uri authUri,
    int port = 8790,
    Authorize? authorize,
    Duration authCacheTtl = _defaultAuthCacheTtl,
  }) async {
    final backend = CRDTSqlite.open(path);
    final store = _DocumentStore(backend);
    final sse = _SseHub();
    final client = authorize == null ? http.Client() : null;
    final authCache = <String, ({String libraryId, DateTime expiresAt})>{};

    Future<String?> verify(String bearer) async {
      if (!RegExp(r'^Bearer \S+$', caseSensitive: false).hasMatch(bearer)) {
        return null;
      }
      final now = DateTime.now();
      final cached = authCache[bearer];
      if (cached != null) {
        if (cached.expiresAt.isAfter(now)) return cached.libraryId;
        authCache.remove(bearer);
      }
      String? libraryId;
      if (authorize != null) {
        libraryId = await authorize(bearer);
      } else {
        final response = await client!
            .get(authUri, headers: {'authorization': bearer})
            .timeout(const Duration(seconds: 5));
        if (response.statusCode == 401 || response.statusCode == 403) {
          return null;
        }
        if (response.statusCode != 200) {
          throw const HttpException('身份服务暂不可用');
        }
        final data = jsonDecode(response.body) as Map;
        final id = (data['data'] as Map)['libraryId'] as String;
        if (!RegExp(r'^[a-f0-9]{64}$').hasMatch(id)) {
          throw const FormatException('无效内容库身份');
        }
        libraryId = id;
      }
      if (libraryId != null && authCacheTtl > Duration.zero) {
        if (authCache.length >= _maxAuthCacheEntries) {
          authCache.remove(authCache.keys.first);
        }
        authCache[bearer] = (
          libraryId: libraryId,
          expiresAt: now.add(authCacheTtl),
        );
      }
      return libraryId;
    }

    try {
      final listener = await HttpServer.bind(
        InternetAddress.loopbackIPv4,
        port,
      );
      final server = CrdtServer._(backend, store, sse, listener, client);
      listener.listen((request) => unawaited(server._handle(request, verify)));
      return server;
    } catch (_) {
      await sse.close();
      await store.close();
      backend.close();
      client?.close();
      rethrow;
    }
  }

  Future<void> _handle(HttpRequest request, Authorize verify) async {
    try {
      final path = request.uri.path;
      if (path == '/health' && request.method == 'GET') {
        await _writeJson(request.response, HttpStatus.ok, {
          'data': {'status': 'ok'},
        });
        return;
      }
      if (request.uri.hasQuery) {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
        return;
      }
      if (path != '/api/v1/account/library/crdt/push' &&
          path != '/api/v1/account/library/crdt/pull' &&
          path != '/api/v1/account/library/crdt/events') {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
        return;
      }
      final version = request.headers.value(syncProtocolHeader);
      if (version != null && version != syncProtocolVersion) {
        await _writeJson(request.response, HttpStatus.upgradeRequired, {
          'error': 'UNSUPPORTED_SYNC_VERSION',
        });
        return;
      }
      final bearer =
          request.headers.value(HttpHeaders.authorizationHeader) ?? '';
      final libraryId = await verify(bearer);
      if (libraryId == null) {
        request.response.statusCode = HttpStatus.unauthorized;
        await request.response.close();
        return;
      }

      if (path == '/api/v1/account/library/crdt/push' &&
          request.method == 'POST') {
        await _handlePush(request, libraryId);
        return;
      }
      if (path == '/api/v1/account/library/crdt/pull' &&
          request.method == 'POST') {
        await _handlePull(request, libraryId);
        return;
      }
      if (path == '/api/v1/account/library/crdt/events' &&
          request.method == 'GET') {
        await _handleEvents(request, libraryId);
        return;
      }
      request.response.statusCode = HttpStatus.methodNotAllowed;
      await request.response.close();
    } on _PayloadTooLarge {
      await _safeStatus(request.response, HttpStatus.requestEntityTooLarge);
    } on FormatException {
      await _safeStatus(request.response, HttpStatus.badRequest);
    } catch (_) {
      await _safeStatus(request.response, HttpStatus.serviceUnavailable);
    }
  }

  Future<void> _handlePush(HttpRequest request, String libraryId) async {
    final json = await _readJsonBody(request);
    final payload = decodePushRequest(json);
    final result = await _store.withDocument(libraryId, (doc) async {
      final before = base64Encode(doc.getVersionVector().toBytes());
      final beforeSnapshot = doc.snapshot?.id;
      doc.import(snapshot: payload.snapshot, changes: payload.changes);
      final after = base64Encode(doc.getVersionVector().toBytes());
      final changed = before != after || beforeSnapshot != doc.snapshot?.id;
      return (versionVector: doc.getVersionVector(), changed: changed);
    });
    if (result.changed) {
      _sse.notify(libraryId);
    }
    await _writeJson(
      request.response,
      HttpStatus.ok,
      encodePushResponse(
        versionVector: result.versionVector,
        changed: result.changed,
      ),
    );
  }

  Future<void> _handlePull(HttpRequest request, String libraryId) async {
    final json = await _readJsonBody(request);
    final clientVector = decodePullRequest(json);
    final result = await _store.withDocument(libraryId, (doc) async {
      final serverVector = doc.getVersionVector();
      final changes = doc.exportChangesNewerThan(clientVector);
      final snapshot = doc.snapshot;
      final includeSnapshot =
          snapshot != null && clientVector.entries.isEmpty;
      return (
        versionVector: serverVector,
        changes: changes,
        snapshot: includeSnapshot ? snapshot : null,
      );
    });
    await _writeJson(
      request.response,
      HttpStatus.ok,
      encodePullResponse(
        versionVector: result.versionVector,
        changes: result.changes,
        snapshot: result.snapshot,
      ),
    );
  }

  Future<void> _handleEvents(HttpRequest request, String libraryId) async {
    if (!_sse.canAccept(libraryId)) {
      request.response.statusCode = HttpStatus.tooManyRequests;
      await request.response.close();
      return;
    }
    final response = request.response;
    response.statusCode = HttpStatus.ok;
    response.bufferOutput = false;
    response.headers.set(HttpHeaders.contentTypeHeader, 'text/event-stream');
    response.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
    response.headers.set('x-accel-buffering', 'no');
    response.headers.set(syncProtocolHeader, syncProtocolVersion);
    response.write(': connected\n\n');
    await response.flush();
    await _sse.attach(libraryId, response);
  }

  Future<Map<String, Object?>> _readJsonBody(HttpRequest request) async {
    final encoding = request.headers.value(HttpHeaders.contentEncodingHeader);
    final Stream<List<int>> stream =
        encoding != null && encoding.toLowerCase().contains('gzip')
        ? gzip.decoder.bind(request)
        : request;
    final builder = BytesBuilder(copy: false);
    await for (final chunk in stream) {
      if (builder.length + chunk.length > _maxBodyBytes) {
        throw const _PayloadTooLarge();
      }
      builder.add(chunk);
    }
    final decoded = jsonDecode(utf8.decode(builder.takeBytes()));
    if (decoded is! Map<String, Object?>) {
      throw const FormatException('请求体必须是 JSON 对象');
    }
    return decoded;
  }

  Future<void> _writeJson(
    HttpResponse response,
    int statusCode,
    Map<String, Object?> body,
  ) async {
    response.statusCode = statusCode;
    response.headers.contentType = ContentType.json;
    response.headers.set(syncProtocolHeader, syncProtocolVersion);
    response.write(jsonEncode(body));
    await response.close();
  }

  Future<void> _safeStatus(HttpResponse response, int statusCode) async {
    try {
      response.statusCode = statusCode;
      await response.close();
    } catch (_) {}
  }

  Future<void> close() async {
    await _http.close(force: true);
    await _sse.close();
    await _store.close();
    _backend.close();
    _client?.close();
  }
}

class _PayloadTooLarge implements Exception {
  const _PayloadTooLarge();
}

/// 按 libraryId 串行化文档读写，空闲自动卸载并定期压缩快照。
class _DocumentStore {
  _DocumentStore(this._backend);

  final CRDTSqlite _backend;
  final _entries = <String, _DocumentEntry>{};
  final _queues = <String, Future<void>>{};
  bool _closed = false;

  Future<T> withDocument<T>(
    String libraryId,
    Future<T> Function(CRDTDocument doc) action,
  ) {
    final previous = _queues[libraryId] ?? Future<void>.value();
    final completer = Completer<T>();
    final next = previous.whenComplete(() async {
      if (_closed) {
        completer.completeError(StateError('服务端已关闭'));
        return;
      }
      try {
        final entry = await _open(libraryId);
        entry.touch(() => _evict(libraryId, entry));
        final result = await action(entry.persistent.document);
        await entry.persistent.persistence.flush();
        completer.complete(result);
      } catch (error, stack) {
        completer.completeError(error, stack);
      }
    });
    _queues[libraryId] = next.then((_) {}, onError: (Object _, StackTrace _) {});
    return completer.future;
  }

  Future<_DocumentEntry> _open(String libraryId) async {
    final existing = _entries[libraryId];
    if (existing != null) return existing;
    final persistent = await _backend.openDocument(
      libraryId,
      writeDelay: Duration.zero,
      compactAfter: 500,
    );
    libraryHandler(persistent.document);
    final entry = _DocumentEntry(persistent);
    _entries[libraryId] = entry;
    return entry;
  }

  void _evict(String libraryId, _DocumentEntry entry) {
    if (!identical(_entries[libraryId], entry)) return;
    _entries.remove(libraryId);
    unawaited(entry.close());
  }

  Future<void> close() async {
    _closed = true;
    await Future.wait(_queues.values);
    final entries = _entries.values.toList();
    _entries.clear();
    await Future.wait(entries.map((entry) => entry.close()));
  }
}

class _DocumentEntry {
  _DocumentEntry(this.persistent);

  final PersistentDocument persistent;
  Timer? _idleTimer;

  void touch(void Function() onIdle) {
    _idleTimer?.cancel();
    _idleTimer = Timer(_idleDuration, onIdle);
  }

  Future<void> close() async {
    _idleTimer?.cancel();
    _idleTimer = null;
    await persistent.persistence.dispose();
    persistent.document.dispose();
  }
}

class _SseHub {
  final _clients = <String, Set<_SseClient>>{};
  int _total = 0;
  bool _closed = false;

  bool canAccept(String libraryId) {
    if (_closed || _total >= _maxGlobalSse) return false;
    final accountClients = _clients[libraryId];
    return accountClients == null || accountClients.length < _maxAccountSse;
  }

  Future<void> attach(String libraryId, HttpResponse response) async {
    final client = _SseClient(response);
    _clients.putIfAbsent(libraryId, () => <_SseClient>{}).add(client);
    _total++;
    try {
      await client.done;
    } finally {
      final group = _clients[libraryId];
      if (group != null && group.remove(client)) {
        _total--;
        if (group.isEmpty) _clients.remove(libraryId);
      }
      await client.close();
    }
  }

  void notify(String libraryId) {
    final group = _clients[libraryId];
    if (group == null || group.isEmpty) return;
    for (final client in group.toList()) {
      client.send('event: update\ndata: 1\n\n');
    }
  }

  Future<void> close() async {
    _closed = true;
    final all = [for (final group in _clients.values) ...group];
    _clients.clear();
    _total = 0;
    await Future.wait(all.map((client) => client.close()));
  }
}

class _SseClient {
  _SseClient(this._response) {
    _keepalive = Timer.periodic(_keepaliveInterval, (_) {
      send(': keepalive\n\n');
    });
    unawaited(
      _response.done.whenComplete(() {
        if (!_done.isCompleted) _done.complete();
      }),
    );
  }

  final HttpResponse _response;
  final _done = Completer<void>();
  Timer? _keepalive;
  bool _closed = false;

  Future<void> get done => _done.future;

  void send(String frame) {
    if (_closed) return;
    try {
      _response.write(frame);
      unawaited(
        _response.flush().catchError((Object _) {
          unawaited(close());
        }),
      );
    } catch (_) {
      unawaited(close());
    }
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _keepalive?.cancel();
    _keepalive = null;
    if (!_done.isCompleted) _done.complete();
    try {
      await _response.close();
    } catch (_) {}
  }
}
