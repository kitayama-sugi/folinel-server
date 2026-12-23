import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:crdt_sync/src/body_codec.dart';
import 'package:test/test.dart';

void main() {
  test('短文与空串不压缩，直接保留明文 String', () {
    for (final text in ['', '短正文', 'a' * (bodyCompressionMinBytes - 1)]) {
      final encoded = encodeArticleBody(text);
      expect(encoded.compressed, isFalse);
      expect(encoded.value, text);
      expect(encoded.rawBytes, utf8.encode(text).length);
      expect(encoded.storedBytes, encoded.rawBytes);
      expect(decodeArticleBody(encoded.value), text);
    }
  });

  test('中英文与 Emoji Markdown 正文无损压缩为 FLB\\x01 BLOB 并显著缩小体积', () {
    final text = List.generate(
      24,
      (i) =>
          '## 第 ${i + 1} 节：离线优先同步 🚀\n\n'
          'Folinel 使用内容寻址与 CRDT 管理长文正文与批注，支持多端自动合并。\n',
    ).join('\n');
    final encoded = encodeArticleBody(text);
    expect(encoded.compressed, isTrue);
    expect(encoded.value, isA<Uint8List>());
    final bytes = encoded.value as Uint8List;
    expect(bytes.sublist(0, 4), [0x46, 0x4C, 0x42, 0x01]);
    expect(encoded.storedBytes, bytes.length);
    expect(encoded.storedBytes, lessThan(encoded.rawBytes));
    expect(decodeArticleBody(bytes), text);
  });

  test('高熵不可压缩内容无收益时保留明文 TEXT，不膨胀体积', () {
    const alphabet =
        '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!@#%^&*()_+-=[]{}|;:,.<>?/';
    final random = Random(20261223);
    final highEntropy = String.fromCharCodes(
      List.generate(
        140,
        (_) => alphabet.codeUnitAt(random.nextInt(alphabet.length)),
      ),
    );
    final encoded = encodeArticleBody(highEntropy);
    expect(encoded.compressed, isFalse);
    expect(encoded.value, highEntropy);
    expect(encoded.storedBytes, encoded.rawBytes);
    expect(decodeArticleBody(encoded.value), highEntropy);
  });

  test('解码兼容 null、历史明文 String，并拒绝损坏或未知版本的 BLOB', () {
    expect(decodeArticleBody(null), isNull);
    expect(decodeArticleBody('历史明文正文'), '历史明文正文');
    expect(() => decodeArticleBody(12345), throwsFormatException);
    expect(
      () => decodeArticleBody(Uint8List.fromList([0x46, 0x4C, 0x42, 0x01])),
      throwsFormatException,
    );
    expect(
      () => decodeArticleBody(Uint8List.fromList([0x46, 0x4C, 0x42, 0x02, 1, 2])),
      throwsFormatException,
    );
    expect(
      () => decodeArticleBody(Uint8List.fromList([0x00, 0x01, 0x02, 0x03, 4])),
      throwsFormatException,
    );
    expect(
      () => decodeArticleBody(
        Uint8List.fromList([0x46, 0x4C, 0x42, 0x01, 0x78, 0x9C, 0xFF, 0xFF]),
      ),
      throwsFormatException,
    );
  });
}
