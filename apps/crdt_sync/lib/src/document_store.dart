import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crdt_lf_sqlite/crdt_lf_sqlite.dart';
import 'package:folinel_crdt/folinel_crdt.dart';

import 'article_bodies.dart';
import 'document_queue.dart';
import 'extension_library.dart';
import 'write_latency_tracker.dart';

const _compactAfter = 500;
const _retainChanges = 128;
const _retainBytes = 4 * 1024 * 1024;
const _idleDuration = Duration(minutes: 10);

/// 按 libraryId 串行化文档读写，空闲自动卸载并定期压缩快照。
class DocumentStore {
  DocumentStore(this._backend, this._maxDocuments, this._maxBytes);

  late final bodies = ArticleBodies(_backend.database);
  final writeLatency = WriteLatencyTracker();

  final CRDTSqlite _backend;
  final int _maxDocuments;
  final int _maxBytes;
  int _bytes = 0;
  int _misses = 0;
  final _entries = <String, _DocumentEntry>{};
  final _queues = DocumentQueue();
  bool _closed = false;

  int get idleDocuments => _entries.length;
  int get idleBytesEstimated => _bytes;
  int get cacheMisses => _misses;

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
