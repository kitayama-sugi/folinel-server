import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:http/http.dart' as http;

import 'src/article_bodies.dart';
import 'src/database.dart';
import 'src/document_queue.dart';
import 'src/extension_library.dart';
import 'src/sse_hub.dart';

typedef Authorize = Future<String?> Function(String bearer);

const _maxBodyBytes = 32 * 1024 * 1024;
const _maxInflightBytes = 64 * 1024 * 1024;
const _maxUploadsBytes = 160 * 1024 * 1024;
const _compactAfter = 500;
const _retainChanges = 128;
const _retainBytes = 4 * 1024 * 1024;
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
  final _DocumentStore _store;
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
    'idleDocuments': _store._entries.length,
    'idleBytesEstimated': _store._bytes,
    'cacheMisses': _store._misses,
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
    final store = _DocumentStore(backend, maxCachedDocuments, maxCachedBytes);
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

/// 按 libraryId 串行化文档读写，空闲自动卸载并定期压缩快照。
class _DocumentStore {
  _DocumentStore(this._backend, this._maxDocuments, this._maxBytes);
  late final bodies = ArticleBodies(_backend.database);
  final writeLatency = _WriteLatencyTracker();

  final CRDTSqlite _backend;
  final int _maxDocuments;
  final int _maxBytes;
  int _bytes = 0;
  int _misses = 0;
  final _entries = <String, _DocumentEntry>{};
  final _queues = DocumentQueue();
  bool _closed = false;

  Future<Map<String, Object?>> extension(
    String libraryId,
    Map<String, Object?> request,
  ) => _withEntry(libraryId, (entry) async {
    final doc = await _open(libraryId, entry);
    final before = doc.getVersionVector();
    final handler = libraryHandler(doc);
    final op = request['operation'];
    if (op == null) {
      final version = base64Encode(before.toBytes());
      final reader = request['reader'] == true;
      if (request['version'] == version) return {'version': version};
      final projection = ExtensionLibrary(handler.value);
      return {
        'version': version,
        'articles': projection.articles(reader: reader),
        if (reader) ...{
          'reader': true,
          for (final table in [
            'folders',
            'tags',
            'entry_folders',
            'entry_tags',
          ])
            table: projection.table(table).toList(),
        },
      };
    }
    if (op is! Map<String, dynamic>) throw const FormatException('操作无效');
    final projection = ExtensionLibrary(handler.value)..apply(op);
    if (projection.events.isEmpty) return {'changed': false};
    handler.dispatchAll(projection.events);
    await _persist(
      entry,
      doc,
      before,
      doc.exportChangesNewerThan(before),
      false,
    );
    return {'changed': true};
  });

  Future<Map<String, Object?>> pull(
    String libraryId,
    Map<String, Object?> request,
  ) => _withEntry(libraryId, (entry) async {
    return entry.pages.resumeSnapshot(request) ??
        entry.pages.read(await _open(libraryId, entry), request);
  });

  Future<({VersionVector versionVector, bool changed})> push(
    String libraryId,
    Snapshot? snapshot,
    List<Change> changes,
  ) => _withEntry(libraryId, (entry) async {
    var doc = await _open(libraryId, entry);
    final before = doc.getVersionVector();
    // 重试可能带着已被服务端覆盖的旧快照。跳过它，仍需导入随附的新变更。
    final needsSnapshot =
        snapshot != null &&
        !before.isStrictlyNewerOrEqualThan(snapshot.versionVector);
    if (needsSnapshot) {
      final next = rebaseLibrary(doc, snapshot);
      doc.dispose();
      doc = entry.document = next;
    }
    // importChanges 会跳过依赖不完整的变更；只允许已知或同批重复的记录不计入新增数。
    final base = needsSnapshot ? doc.getVersionVector() : before;
    final pending = {
      for (final change in changes.newerThan(base)) change.id: change,
    }.values.toList();
    final applied = doc.importChanges(pending);
    if (applied != pending.length) {
      throw const FormatException('同步变更不完整');
    }
    final changed = applied > 0 || needsSnapshot;
    if (changed) {
      await _persist(entry, doc, base, pending, needsSnapshot);
    }
    return (
      versionVector: entry.document!.getVersionVector(),
      changed: changed,
    );
  });

  Future<void> _persist(
    _DocumentEntry entry,
    CRDTDocument doc,
    VersionVector base,
    List<Change> pending,
    bool needsSnapshot,
  ) async {
    final compacted = _compactIfNeeded(doc, base);
    if (compacted != null) {
      entry.document = compacted;
      doc.dispose();
    }
    final replaced = needsSnapshot || compacted != null;
    await _save(entry.document!, pending, replaceSnapshot: replaced);
    if (replaced) entry.pages.clear();
    entry.measure();
  }

  // 快照向量也是客户端能直接拉增量的下界。只把较早的变更折入快照，
  // 让近期客户端在压缩、卸载或重启后仍能用原来的版本向量续拉。
  CRDTDocument? _compactIfNeeded(CRDTDocument doc, VersionVector base) {
    final changes = doc.exportChanges();
    if (changes.length <= _compactAfter) return null;
    // 旧日志不依赖本批新变更。把本批放在尾部，避免迟到的离线修改
    // 因设备时钟较早直接进入快照；每组内保持库的重放顺序。
    changes.sort((a, b) {
      final oldA = base.hasSeen(a.author, a.hlc);
      final oldB = base.hasSeen(b.author, b.hlc);
      if (oldA != oldB) return oldA ? -1 : 1;
      return compareChangeOrder(a, b);
    });
    var split = changes.length;
    var budget = _retainBytes;
    while (split > changes.length - _retainChanges) {
      budget -= changes[split - 1].bytes.length;
      if (budget < 0) break;
      split--;
    }
    // crdt_lf 5.5.0 部分裁剪同一作者的记录时会移除其日志向量。
    // 先对前缀完整取快照，再按 SQLite 重开时相同的方式导入尾部。
    final compacted = CRDTDocument(
      documentId: doc.documentId,
      peerId: doc.peerId,
    );
    try {
      libraryHandler(compacted);
      final applied = compacted.import(
        snapshot: doc.snapshot,
        changes: changes.sublist(0, split),
      );
      if (applied != split) throw StateError('无法完整重放快照前的变更');
      compacted.takeSnapshot();
      final tail = changes.sublist(split);
      if (compacted.importChanges(tail) != tail.length) {
        throw StateError('无法完整重放快照后的增量');
      }
      final before = doc.getVersionVector();
      final after = compacted.getVersionVector();
      if (!before.isStrictlyNewerOrEqualThan(after) ||
          !after.isStrictlyNewerOrEqualThan(before)) {
        throw StateError('压缩前后的同步版本不一致');
      }
      return compacted;
    } catch (_) {
      compacted.dispose();
      rethrow;
    }
  }

  // HTTP 必须以本次提交为界。自动持久化会在 flush 失败和 dispose 时重试，
  // 因此直接使用官方 SQLite 存储的批量事务，不在失败的请求之后继续写入。
  FutureOr<void> _save(
    CRDTDocument doc,
    List<Change> pending, {
    required bool replaceSnapshot,
  }) {
    final storage = _backend.storageForDocument(doc.documentId);
    final watch = Stopwatch()..start();
    try {
      final keys = referencedBodies(libraryHandler(doc).value);
      final result = storage.transaction<void>(() {
        bodies.publish(doc.documentId, keys);
        if (!replaceSnapshot) return storage.changes.saveChanges(pending);
        final snapshot = doc.snapshot!;
        final remaining = doc.exportChanges();
        return storage.snapshots
            .clear()
            .chain((_) => storage.snapshots.saveSnapshot(snapshot))
            .chain((_) => storage.changes.clear())
            .chain((_) => storage.changes.saveChanges(remaining));
      });
      if (result is Future<void>) {
        return result.whenComplete(
          () => writeLatency.record(watch.elapsedMicroseconds),
        );
      }
      writeLatency.record(watch.elapsedMicroseconds);
      return result;
    } catch (_) {
      // SQLite 在最外层 RELEASE 遇到读锁时仍可能保留事务。适配器同步执行，
      // 在交回事件循环、其他文档复用连接之前撤销这次提交。
      if (!_backend.database.autocommit) _backend.database.execute('ROLLBACK');
      writeLatency.record(watch.elapsedMicroseconds);
      rethrow;
    }
  }

  Future<T> _withEntry<T>(
    String libraryId,
    FutureOr<T> Function(_DocumentEntry entry) action,
  ) {
    if (_closed) return Future.error(StateError('服务端已关闭'));
    return _queues.run(libraryId, () async {
      if (_closed) throw StateError('服务端已关闭');
      // 使用中的文档不参加 LRU 淘汰，结束后按完成顺序重新插入。
      final entry = _entries.remove(libraryId) ?? _DocumentEntry();
      _bytes -= entry.bytes;
      entry._idleTimer?.cancel();
      try {
        final result = await action(entry);
        _retain(libraryId, entry);
        return result;
      } catch (_) {
        // import 已修改内存，下一次拉取或重试必须从已提交的 SQLite 状态重新打开。
        entry.close();
        rethrow;
      }
    });
  }

  Future<CRDTDocument> _open(String libraryId, _DocumentEntry entry) async {
    if (!_backend.database.autocommit) throw StateError('上次事务未结束');
    final existing = entry.document;
    if (existing != null) return existing;
    _misses++;
    final peers = _backend.peerIdStorageForDocument(libraryId);
    final document = await _backend.readDocument(
      libraryId,
      peerId: await peers.loadOrCreate(),
    );
    entry.document = document;
    libraryHandler(document);
    entry.measure();
    return document;
  }

  void _retain(String libraryId, _DocumentEntry entry) {
    // 两份载荷合计放不下时，只保留可独立续传的快照，仍受同一份预算和 TTL 限制。
    if (entry.bytes > _maxBytes &&
        entry.pages.hasSnapshot &&
        entry.pages.bufferedBytes <= _maxBytes) {
      entry.unload();
    }
    if (_closed ||
        _maxDocuments == 0 ||
        entry.bytes > _maxBytes ||
        (entry.document == null && !entry.pages.hasSnapshot)) {
      entry.close();
      return;
    }
    while (_entries.length >= _maxDocuments ||
        _bytes + entry.bytes > _maxBytes) {
      final oldest = _entries.keys.first;
      _evict(oldest, _entries[oldest]!);
    }
    _entries[libraryId] = entry;
    _bytes += entry.bytes;
    entry.touch(() => _evict(libraryId, entry));
  }

  void _evict(String libraryId, _DocumentEntry entry) {
    if (!identical(_entries[libraryId], entry)) return;
    _entries.remove(libraryId);
    _bytes -= entry.bytes;
    entry.close();
  }

  Future<void> close() async {
    _closed = true;
    await _queues.drain();
    for (final entry in _entries.values) {
      entry.close();
    }
    _entries.clear();
    _bytes = 0;
  }
}

class _DocumentEntry {
  CRDTDocument? document;
  final pages = PullPages();
  Timer? _idleTimer;
  int _documentBytes = 0;
  int get bytes => _documentBytes + pages.bufferedBytes;

  // 仅在加载或成功写入后统计原始载荷，不为每次分页重新序列化整个文档。
  void measure() {
    final doc = document!;
    _documentBytes = doc.exportChanges().fold<int>(
      0,
      (n, c) => n + c.bytes.length,
    );
    for (final bytes in doc.snapshot?.data.values ?? const <Uint8List>[]) {
      _documentBytes += bytes.length;
    }
  }

  void touch(void Function() onIdle) {
    _idleTimer?.cancel();
    _idleTimer = Timer(_idleDuration, onIdle);
  }

  void unload() {
    document?.dispose();
    document = null;
    _documentBytes = 0;
  }

  void close() {
    _idleTimer?.cancel();
    _idleTimer = null;
    unload();
    pages.clear();
  }
}

/// 追踪 SQLite 写入耗时累计值与单分钟窗口分布（样本上限 2048，防止内存增长）。
class _WriteLatencyTracker {
  static const _slowThresholdUs = 100 * 1000;
  static const _maxWindowSamples = 2048;

  int totalCount = 0;
  int totalUs = 0;
  int slowCount = 0;
  int windowCount = 0;
  int windowSlowCount = 0;
  int windowMaxUs = 0;
  final _samples = <int>[];
  int _cursor = 0;

  void record(int elapsedUs) {
    final value = elapsedUs < 0 ? 0 : elapsedUs;
    totalCount++;
    totalUs += value;
    windowCount++;
    if (value >= _slowThresholdUs) {
      slowCount++;
      windowSlowCount++;
    }
    if (value > windowMaxUs) windowMaxUs = value;
    if (_samples.length < _maxWindowSamples) {
      _samples.add(value);
    } else {
      _samples[_cursor] = value;
      _cursor = (_cursor + 1) % _maxWindowSamples;
    }
  }

  int get windowP95Us {
    if (_samples.isEmpty) return 0;
    final sorted = List<int>.of(_samples)..sort();
    return sorted[((sorted.length - 1) * 95) ~/ 100];
  }

  void resetWindow() {
    windowCount = 0;
    windowSlowCount = 0;
    windowMaxUs = 0;
    _samples.clear();
    _cursor = 0;
  }
}
