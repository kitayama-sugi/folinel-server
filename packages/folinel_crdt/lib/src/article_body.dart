import 'dart:convert';

import 'package:crypto/crypto.dart';

import 'library_document.dart';

// 不折叠 Markdown 空白或重排链接：换行、代码缩进和引文位置都是版本的一部分。
String articleBodyKey(String markdown, {required bool shared}) {
  final digest = sha256.convert(
    utf8.encode('folinel.markdown.v1\u0000$markdown'),
  );
  return '${shared ? 's' : 'p'}1:$digest';
}

final _bodyKey = RegExp(r'^[sp]1:[0-9a-f]{64}$');

String checkedBodyKey(Object? value) {
  if (value is! String || !_bodyKey.hasMatch(value)) {
    throw const FormatException('正文版本无效');
  }
  return value;
}

// 历史批注、已完成问答也能独立保留旧正文。删除会话后迟到的问答不再占用引用。
Set<String> referencedBodies(LibraryState state) {
  final keys = <String>{};
  for (final entry in state.entries) {
    final row = entry.value as Map;
    if (row['_alive']?[2] != true) continue;
    final key = row['body_key']?[2];
    if (key == null) continue;
    final thread = row['conversation_id']?[2];
    if (thread != null &&
        state[rowKey('ai_conversations', [thread])]?['_alive']?[2] != true) {
      continue;
    }
    keys.add(checkedBodyKey(key));
  }
  return keys;
}
