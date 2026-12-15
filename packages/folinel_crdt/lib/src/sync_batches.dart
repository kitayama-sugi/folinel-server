import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';
import 'package:crypto/crypto.dart';

import 'sync_protocol.dart';

const syncPageBytes = 1024 * 1024;
const syncChunkBytes = 720 * 1024;
const _pageCount = 256;

/// 按官方 HLC、作者重放顺序发送，避免按作者导出时把依赖留在下一页。
/// 每次只编码一页，按未压缩的 Base64 JSON 计算大小。
Iterable<Map<String, Object?>> changeBatches(
  List<Change> pending, {
  bool chunks = true,
}) => _pages(pending.sorted(), 0, chunks);

Iterable<Map<String, Object?>> _pages(
  List<Change> pending,
  int overhead,
  bool chunks,
) sync* {
  var page = <String>[];
  var size = 16 + overhead;
  for (final change in pending) {
    if (page.isNotEmpty &&
        (size + change.bytes.length * 4 ~/ 3 > syncPageBytes ||
            page.length == _pageCount)) {
      yield {'changes': page};
      page = [];
      size = 16 + overhead;
    }
    final bytes = change.toBytes();
    final cost = (bytes.length + 2) ~/ 3 * 4 + 3;
    if (page.isNotEmpty && size + cost > syncPageBytes) {
      yield {'changes': page};
      page = [];
      size = 16 + overhead;
    }
    if (chunks && size + cost > syncPageBytes) {
      final blob = SyncBlob('change', bytes);
      for (var offset = 0; offset < bytes.length; offset += syncChunkBytes) {
        yield {'chunk': blob.chunk(offset)};
      }
    } else {
      page.add(base64Encode(bytes));
      size += cost;
    }
  }
  if (page.isNotEmpty) yield {'changes': page};
}

/// 分片只负责传送一个不可拆分的官方二进制对象，不改变 CRDT 编码。
final class SyncBlob {
  SyncBlob(this.kind, this.bytes);
  final String kind;
  final Uint8List bytes;
  late final String digest = sha256.convert(bytes).toString();

  Map<String, Object?> chunk(int offset) {
    if (offset < 0 || offset >= bytes.length || offset % syncChunkBytes != 0) {
      throw const FormatException('分片位置无效');
    }
    return {
      'kind': kind,
      'digest': digest,
      'total': bytes.length,
      'offset': offset,
      'data': base64Encode(
        Uint8List.sublistView(
          bytes,
          offset,
          min(bytes.length, offset + syncChunkBytes),
        ),
      ),
    };
  }
}

final class SyncAssembly {
  final _bytes = BytesBuilder(copy: false);
  String? _digest;
  int? _total;
  String? _kind;
  int get length => _bytes.length;
  Map<String, Object?>? get cursor =>
      length == 0 ? null : {'digest': _digest, 'offset': length};

  void clear() {
    _bytes.clear();
    _digest = null;
    _total = null;
    _kind = null;
  }

  Uint8List? add(Map<String, Object?> chunk) {
    final kind = chunk['kind'],
        digest = chunk['digest'],
        total = chunk['total'],
        offset = chunk['offset'],
        data = chunk['data'];
    if ((kind != 'change' && kind != 'snapshot') ||
        digest is! String ||
        !RegExp(r'^[0-9a-f]{64}$').hasMatch(digest) ||
        total is! int ||
        total <= 0 ||
        offset is! int ||
        offset != length ||
        data is! String ||
        data.length > syncChunkBytes * 4 ~/ 3 ||
        (length > 0 &&
            (_digest != digest || _total != total || _kind != kind))) {
      throw const FormatException('分片不连续');
    }
    final part = base64Decode(data);
    if (part.length != min(total - offset, syncChunkBytes)) {
      throw const FormatException('分片长度无效');
    }
    _kind = kind as String;
    _digest = digest;
    _total = total;
    _bytes.add(part);
    if (length < total) return null;
    final bytes = _bytes.takeBytes();
    clear();
    if (sha256.convert(bytes).toString() != digest) {
      throw const FormatException('分片校验失败');
    }
    return bytes;
  }
}

/// 每次根据客户端已提交的向量重新选页。压缩替换快照时从新对象的首片开始。
final class PullPages {
  String? _key;
  SyncBlob? _blob;
  VersionVector? _snapshotVersion;
  int get bufferedBytes => _blob?.bytes.length ?? 0;
  bool get hasSnapshot => _snapshotVersion != null;

  void clear() {
    _key = null;
    _blob = null;
    _snapshotVersion = null;
  }

  /// 调用方按库串行读写，替换快照时必须同步清除此缓存。
  Map<String, Object?>? resumeSnapshot(Map<String, Object?> request) {
    final version = _snapshotVersion;
    if (version == null ||
        request['paged'] != true ||
        decodePullRequest(request).isStrictlyNewerOrEqualThan(version)) {
      return null;
    }
    return _fragment(request);
  }

  Map<String, Object?> _fragment(Map<String, Object?> request) {
    final blob = _blob!;
    final cursor = request['cursor'];
    final offset = cursor is Map && cursor['digest'] == blob.digest
        ? cursor['offset']
        : 0;
    if (offset is! int) throw const FormatException('无效断点');
    final result = blob.chunk(offset);
    if (offset + syncChunkBytes >= blob.bytes.length) clear();
    return {'chunk': result, 'more': true};
  }

  Map<String, Object?> read(CRDTDocument doc, Map<String, Object?> request) {
    final client = decodePullRequest(request);
    final vector = doc.getVersionVector();
    final snapshot = doc.snapshot;
    final needsSnapshot =
        snapshot != null &&
        !client.isStrictlyNewerOrEqualThan(snapshot.versionVector);
    if (request['paged'] != true) {
      return encodePullResponse(
        versionVector: vector,
        changes: doc.exportChangesNewerThan(client),
        snapshot: needsSnapshot ? snapshot : null,
      );
    }
    if (needsSnapshot) {
      if (_key != 's:${snapshot.id}') {
        _blob = SyncBlob('snapshot', snapshot.toBytes());
        _snapshotVersion = snapshot.versionVector;
        _key = 's:${snapshot.id}';
      }
      return _fragment(request);
    }
    final pending = doc.exportChangesNewerThan(client);
    final header = base64Encode(vector.toBytes());
    final overhead = header.length + 64;
    if (overhead >= syncPageBytes) throw const FormatException('同步版本过大');
    final ordered = pending.sorted();
    if (ordered.isNotEmpty &&
        (ordered.first.bytes.length + 32) * 4 ~/ 3 + overhead > syncPageBytes) {
      final first = ordered.first;
      if (_key != 'c:${first.id}') {
        _blob = SyncBlob('change', first.toBytes());
        _snapshotVersion = null;
        _key = 'c:${first.id}';
      }
      return _fragment(request);
    }
    final page = _pages(ordered, overhead, true).firstOrNull;
    final changes = page?['changes'] as List<String>? ?? const <String>[];
    return {
      'versionVector': header,
      'changes': changes,
      'more': changes.length < pending.length,
    };
  }
}
