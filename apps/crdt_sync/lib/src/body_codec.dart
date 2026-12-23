import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

/// 小于该 UTF-8 字节数的短文直接保留明文 TEXT，避免无收益的压缩开销。
const bodyCompressionMinBytes = 128;

/// 服务端正文压缩级别：兼顾单核 Dart Isolate CPU 开销与中文 Markdown 压缩率。
const bodyCompressionLevel = 3;

/// 版本化魔数头：ASCII "FLB" + 0x01（Folinel Library Body v1 / zlib）。
const _headerV1 = <int>[0x46, 0x4C, 0x42, 0x01];

final _zlibEncoder = ZLibCodec(level: bodyCompressionLevel);
final _zlibDecoder = ZLibCodec();

/// 正文编码结果；压缩有收益时落盘 BLOB，否则保持明文 TEXT。
class EncodedBody {
  const EncodedBody({
    required this.value,
    required this.rawBytes,
    required this.storedBytes,
    required this.compressed,
  });

  /// 实际写入 SQLite `article_objects.markdown` 的值：`Uint8List`（BLOB）或 `String`（TEXT）。
  final Object value;
  final int rawBytes;
  final int storedBytes;
  final bool compressed;
}

/// 编码正文：仅当压缩结果（含版本头）严格小于原始 UTF-8 字节数时存为 BLOB。
EncodedBody encodeArticleBody(String markdown) {
  final raw = utf8.encode(markdown);
  if (raw.length < bodyCompressionMinBytes) {
    return EncodedBody(
      value: markdown,
      rawBytes: raw.length,
      storedBytes: raw.length,
      compressed: false,
    );
  }
  final compressed = _zlibEncoder.encode(raw);
  final totalBytes = _headerV1.length + compressed.length;
  if (totalBytes >= raw.length) {
    return EncodedBody(
      value: markdown,
      rawBytes: raw.length,
      storedBytes: raw.length,
      compressed: false,
    );
  }
  final payload = Uint8List(totalBytes)
    ..setRange(0, _headerV1.length, _headerV1)
    ..setRange(_headerV1.length, totalBytes, compressed);
  return EncodedBody(
    value: payload,
    rawBytes: raw.length,
    storedBytes: totalBytes,
    compressed: true,
  );
}

/// 解码正文：同时兼容存量明文 TEXT 与新版压缩 BLOB。
String? decodeArticleBody(Object? stored) {
  if (stored == null) return null;
  if (stored is String) return stored;
  if (stored is! Uint8List) {
    throw const FormatException('正文存储类型无效');
  }
  if (!_hasV1Header(stored)) {
    throw const FormatException('不支持或损坏的正文压缩格式');
  }
  try {
    final decoded = _zlibDecoder.decode(
      Uint8List.sublistView(stored, _headerV1.length),
    );
    return utf8.decode(decoded);
  } catch (_) {
    throw const FormatException('正文压缩数据损坏');
  }
}

bool _hasV1Header(Uint8List bytes) {
  if (bytes.length <= _headerV1.length) return false;
  for (var i = 0; i < _headerV1.length; i++) {
    if (bytes[i] != _headerV1[i]) return false;
  }
  return true;
}
