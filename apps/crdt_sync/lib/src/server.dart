import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;

import 'article_bodies.dart';
import 'database.dart';
import 'document_queue.dart';
import 'document_store.dart';
import 'sse_hub.dart';

typedef Authorize = Future<String?> Function(String bearer);

const _maxBodyBytes = 32 * 1024 * 1024;
const _maxInflightBytes = 64 * 1024 * 1024;
const _maxUploadsBytes = 160 * 1024 * 1024;
const _idleDuration = Duration(minutes: 10);
const _defaultAuthCacheTtl = Duration(minutes: 3);
const _maxAuthCacheEntries = 2048;

final _clientIdPattern = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);

String? _syncClientId(HttpRequest request) {
  final values = request.headers[syncClientHeader];
  if (values == null || values.length != 1) return null;
  final id = values.single;
  return id.length == 36 && _clientIdPattern.hasMatch(id) ? id : null;
}

/// 官方 CRDT HTTP + SSE 服务端：
/// /push 和 /pull 负责数据同步，/events 通过 SSE 推送轻量更新通知。
class CrdtServer {
  CrdtServer._(this._backend, this._store, this._sse, this._http, this._client);

  final CRDTSqlite _backend;
  final DocumentStore _store;
  final SseHub _sse;
  final HttpServer _http;
  final http.Client? _client;
  Timer? _bodyGc;
  final _uploads = <(String, String), SyncAssembly>{};
  final _expiry = <(String, String), Timer>{};
  int _uploadBytes = 0;
  int _bodyBytes = 0;
  int _activeSync = 0;
  int _requests = 0;
  int _elapsedUs = 0;
  int _busy = 0;
  int _snapshotPages = 0;
  int _snapshotBytes = 0;
  int _deltaPages = 0;
  int _deltaBytes = 0;

  Map<String, int> get metrics => {
    'rssBytes': ProcessInfo.currentRss,
    'sseActive': _sse.active,
    'sseMaxGlobal': _sse.maxGlobal,
    'sseRejected': _sse.rejected,
    'idleDocuments': _store.idleDocuments,
    'idleBytesEstimated': _store.idleBytesEstimated,
    'cacheMisses': _store.cacheMisses,
    'uploadBytes': _uploadBytes,
    'syncActive': _activeSync,
    'syncRequests': _requests,
    'syncElapsedUs': _elapsedUs,
    'syncBusy': _busy,
    'snapshotPages': _snapshotPages,
    'snapshotJsonBytes': _snapshotBytes,
    'deltaPages': _deltaPages,
    'deltaJsonBytes': _deltaBytes,
    'dbWriteCount': _store.writeLatency.totalCount,
    'dbWriteElapsedUs': _store.writeLatency.totalUs,
    'dbWriteSlowCount': _store.writeLatency.slowCount,
    'dbWriteWindowCount': _store.writeLatency.windowCount,
    'dbWriteWindowSlowCount': _store.writeLatency.windowSlowCount,
    'dbWriteWindowP95Us': _store.writeLatency.windowP95Us,
    'dbWriteWindowMaxUs': _store.writeLatency.windowMaxUs,
    'bodyPutCount': _store.bodies.putCount,
    'bodyPutDedupHits': _store.bodies.putDedupHits,
    'bodyPutRawBytes': _store.bodies.putRawBytes,
    'bodyPutStoredBytes': _store.bodies.putStoredBytes,
    'bodyReadCount': _store.bodies.readCount,
  };

  /// 读取当前周期监控快照并重置窗口写延迟统计，供分钟级 crdt_metrics 日志调用。
  Map<String, int> takeMetricsSnapshot() {
    final snapshot = metrics;
    _store.writeLatency.resetWindow();
    return snapshot;
  }

  int get port => _http.port;

  static Future<CrdtServer> open(
    String path, {
    required Uri authUri,
    int port = 8790,
    Authorize? authorize,
    Duration authCacheTtl = _defaultAuthCacheTtl,
    int maxCachedDocuments = 64,
    int maxCachedBytes = 96 * 1024 * 1024,
    int maxGlobalSse = defaultMaxGlobalSse,
    SqliteSynchronous sqliteSynchronous = defaultSqliteSynchronous,
    int sqliteBusyTimeoutMs = defaultSqliteBusyTimeoutMs,
  }) async {
    if (maxCachedDocuments < 0 || maxCachedBytes < 0) {
      throw ArgumentError('缓存上限不能为负数');
    }
    final sse = SseHub(maxGlobalSse: maxGlobalSse);
    final maxAuthCacheEntries = maxGlobalSse * 2 > _maxAuthCacheEntries
        ? maxGlobalSse * 2
        : _maxAuthCacheEntries;
    final backend = openContentDatabase(
      path,
      synchronous: sqliteSynchronous,
      busyTimeoutMs: sqliteBusyTimeoutMs,
    );
    final store = DocumentStore(backend, maxCachedDocuments, maxCachedBytes);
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
        if (authCache.length >= maxAuthCacheEntries) {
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
      server._bodyGc = Timer.periodic(const Duration(hours: 6), (_) {
        try {
          store.bodies.collect(DateTime.now());
        } catch (_) {
          stderr.writeln('正文回收未完成，将在下次维护时重试。');
        }
      });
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
    Stopwatch? sync;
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
          path != '/api/v1/account/library/crdt/extension' &&
          path != '/api/v1/account/library/crdt/pull' &&
          path != '/api/v1/account/library/crdt/body/put' &&
          path != '/api/v1/account/library/crdt/body/get' &&
          path != '/api/v1/account/library/crdt/events') {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
        return;
      }
      final version = request.headers.value(syncProtocolHeader);
      if (version != syncProtocolVersion) {
        await _writeJson(request.response, HttpStatus.upgradeRequired, {
          'error': 'UNSUPPORTED_SYNC_VERSION',
        });
        return;
      }
      if (request.method == 'POST' && !path.endsWith('/events')) {
        if (_activeSync >= 16) throw const SyncBusy();
        _activeSync++;
        sync = Stopwatch()..start();
      }
      final bearer =
          request.headers.value(HttpHeaders.authorizationHeader) ?? '';
      final libraryId = await verify(bearer);
      if (libraryId == null) {
        request.response.statusCode = HttpStatus.unauthorized;
        await request.response.close();
        return;
      }

      if (path.endsWith('/extension') && request.method == 'POST') {
        final result = await _store.extension(
          libraryId,
          await _readJsonBody(request),
        );
        if (result['changed'] == true) {
          _sse.notify(libraryId, sender: _syncClientId(request));
        }
        await _writeJson(request.response, HttpStatus.ok, result);
        return;
      }
      if (path.contains('/crdt/body/') && request.method == 'POST') {
        final data = await _readJsonBody(request);
        final key = checkedBodyKey(data['key']);
        if (path.endsWith('/put')) {
          final markdown = data['markdown'];
          if (markdown is! String) throw const FormatException('缺少正文');
          final writeWatch = Stopwatch()..start();
          try {
            _store.bodies.put(libraryId, key, markdown);
          } finally {
            _store.writeLatency.record(writeWatch.elapsedMicroseconds);
          }
          await _writeJson(request.response, HttpStatus.ok, {'key': key});
        } else {
          final markdown = _store.bodies.read(libraryId, key);
          if (markdown == null) {
            await _safeStatus(request.response, HttpStatus.notFound);
            return;
          }
          await _writeJson(request.response, HttpStatus.ok, {
            'key': key,
            'markdown': markdown,
          });
        }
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
    } on MissingBody catch (error) {
      await _writeJson(request.response, HttpStatus.conflict, {
        'missingBody': error.key,
      });
    } on SyncBusy {
      _busy++;
      await _safeStatus(request.response, HttpStatus.tooManyRequests);
    } on _PayloadTooLarge {
      await _safeStatus(request.response, HttpStatus.requestEntityTooLarge);
    } on FormatException {
      await _safeStatus(request.response, HttpStatus.badRequest);
    } catch (_) {
      await _safeStatus(request.response, HttpStatus.serviceUnavailable);
    } finally {
      if (sync != null) {
        _activeSync--;
        _requests++;
        _elapsedUs += sync.elapsedMicroseconds;
      }
    }
  }

  Future<void> _handlePush(HttpRequest request, String libraryId) async {
    final json = await _readJsonBody(request);
    final chunk = json['chunk'];
    if (chunk != null) {
      if (chunk is! Map<String, Object?> || json.length != 1) {
        throw const FormatException('分片无效');
      }
      final completed = _acceptChunk(libraryId, chunk);
      if (completed == null) {
        final upload = _uploads[(libraryId, chunk['digest'] as String)]!;
        await _writeJson(request.response, HttpStatus.ok, {
          'nextOffset': upload.length,
        });
        return;
      }
      if (chunk['kind'] == 'snapshot') {
        return _commit(request, libraryId, Snapshot.fromBytes(completed), []);
      }
      return _commit(request, libraryId, null, [Change.fromBytes(completed)]);
    }
    final payload = decodePushRequest(json);
    await _commit(request, libraryId, payload.snapshot, payload.changes);
  }

  // 不预分配声明的总长度；只缓存已收到的字节。断流后可重发首片查询断点。
  Uint8List? _acceptChunk(String libraryId, Map<String, Object?> chunk) {
    final digest = chunk['digest'],
        total = chunk['total'],
        offset = chunk['offset'];
    if (digest is! String || total is! int || offset is! int) {
      throw const FormatException('分片无效');
    }
    if (total > 128 * 1024 * 1024) throw const _PayloadTooLarge();
    final key = (libraryId, digest);
    final upload = _uploads[key] ?? SyncAssembly();
    if (offset >= 0 && offset < upload.length) return null;
    final previous = upload.length;
    if (_uploadBytes + syncChunkBytes > _maxUploadsBytes ||
        (previous == 0 && _uploads.length >= 64)) {
      throw const SyncBusy();
    }
    void remove() {
      _expiry.remove(key)?.cancel();
      _uploadBytes -= _uploads.remove(key)?.length ?? 0;
    }

    try {
      final bytes = upload.add(chunk);
      if (bytes != null) {
        remove();
        return bytes;
      }
      _uploads[key] = upload;
      _expiry.remove(key)?.cancel();
      _expiry[key] = Timer(_idleDuration, remove);
      return null;
    } catch (_) {
      if (upload.length == 0) remove();
      rethrow;
    } finally {
      // 完成或摘要校验失败时，add 已经取走缓冲区。
      _uploadBytes += upload.length - previous;
    }
  }

  Future<void> _commit(
    HttpRequest request,
    String libraryId,
    Snapshot? snapshot,
    List<Change> changes,
  ) async {
    final result = await _store.push(libraryId, snapshot, changes);
    if (result.changed) {
      _sse.notify(libraryId, sender: _syncClientId(request));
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
    final result = await _store.pull(libraryId, json);
    final size = await _writeJson(request.response, HttpStatus.ok, result);
    final chunk = result['chunk'];
    if (result['snapshot'] != null ||
        (chunk is Map && chunk['kind'] == 'snapshot')) {
      _snapshotPages++;
      _snapshotBytes += size;
    } else if (result['chunk'] != null ||
        (result['changes'] as List).isNotEmpty) {
      _deltaPages++;
      _deltaBytes += size;
    }
  }

  Future<void> _handleEvents(HttpRequest request, String libraryId) async {
    final response = request.response;
    final client = _sse.acquire(
      libraryId,
      response,
      clientId: _syncClientId(request),
    );
    if (client == null) {
      request.response.statusCode = HttpStatus.tooManyRequests;
      await request.response.close();
      return;
    }
    try {
      response.statusCode = HttpStatus.ok;
      response.bufferOutput = false;
      response.headers.set(HttpHeaders.contentTypeHeader, 'text/event-stream');
      response.headers.set(
        HttpHeaders.cacheControlHeader,
        'no-cache, no-transform',
      );
      response.headers.set('x-accel-buffering', 'no');
      response.headers.set(syncProtocolHeader, syncProtocolVersion);
      await client.start();
      await client.done;
    } finally {
      await client.close();
    }
  }

  Future<Map<String, Object?>> _readJsonBody(HttpRequest request) async {
    final encoding = request.headers.value(HttpHeaders.contentEncodingHeader);
    final Stream<List<int>> stream =
        encoding != null && encoding.toLowerCase().contains('gzip')
        ? gzip.decoder.bind(request)
        : request;
    final builder = BytesBuilder(copy: false);
    try {
      await for (final chunk in stream.timeout(const Duration(seconds: 30))) {
        if (builder.length + chunk.length > _maxBodyBytes) {
          throw const _PayloadTooLarge();
        }
        if (_bodyBytes + chunk.length > _maxInflightBytes) {
          throw const SyncBusy();
        }
        builder.add(chunk);
        _bodyBytes += chunk.length;
      }
    } finally {
      _bodyBytes -= builder.length;
    }
    final decoded = jsonDecode(utf8.decode(builder.takeBytes()));
    if (decoded is! Map<String, Object?>) {
      throw const FormatException('请求体必须是 JSON 对象');
    }
    return decoded;
  }

  Future<int> _writeJson(
    HttpResponse response,
    int statusCode,
    Map<String, Object?> body,
  ) async {
    response.statusCode = statusCode;
    response.headers.contentType = ContentType.json;
    response.headers.set(syncProtocolHeader, syncProtocolVersion);
    final encoded = utf8.encode(jsonEncode(body));
    response.add(encoded);
    await response.close();
    return encoded.length;
  }

  Future<void> _safeStatus(HttpResponse response, int statusCode) async {
    try {
      response.statusCode = statusCode;
      await response.close();
    } catch (_) {}
  }

  Future<void> close() async {
    _bodyGc?.cancel();
    await _http.close(force: true);
    for (final timer in _expiry.values) {
      timer.cancel();
    }
    _expiry.clear();
    _uploads.clear();
    _uploadBytes = 0;
    await _sse.close();
    await _store.close();
    checkpointContentDatabase(_backend);
    _backend.close();
    _client?.close();
  }
}

class _PayloadTooLarge implements Exception {
  const _PayloadTooLarge();
}
