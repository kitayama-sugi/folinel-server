import 'dart:convert';

import 'package:uuid/uuid.dart';

import 'library_document.dart';

/// 账号已由副本隔离。位置使用 ReaderKit 正文块号及 UTF-16 偏移，保留原引文。
String selectionKey(String entryId, String quote, List<dynamic> anchors) {
  if (anchors.isEmpty ||
      anchors.any(
        (a) => switch (a) {
          {
            'block': int block,
            'start': int start,
            'end': int end,
            'text': String text,
          } =>
            block < 0 || start < 0 || end <= start || end > text.length,
          _ => true,
        },
      )) {
    throw const FormatException('Invalid selection');
  }
  return const Uuid().v5(
    Namespace.url.value,
    jsonEncode([
      'folinel.selection.v1',
      entryId,
      anchors.first['block'],
      anchors.first['start'],
      anchors.last['block'],
      anchors.last['end'],
      quote,
    ]),
  );
}

// 同一篇文章可能有多个原始 ID。原始寄存器和墓碑保持不变，读写都比较同一个归并视图。
typedef LibraryView = ({LibraryState rows, Map<String, String> aliases});

LibraryView libraryView(LibraryState state, {Set<String>? keys}) {
  final aliases = libraryAliases(state);
  if (aliases.isEmpty) return (rows: state, aliases: aliases);
  final affected = {...aliases.keys, ...aliases.values};
  if (keys != null &&
      !keys.any((key) {
        final parts = jsonDecode(key) as List;
        return parts.first == 'thought_texts' ||
            (parts.first as String).startsWith('ai_') ||
            parts.first == 'annotations' ||
            affected.contains(parts[1]);
      })) {
    return (rows: state, aliases: const {});
  }
  final selections = <String, String>{};
  for (final key in state.keys.where(
    (key) => key.startsWith('["annotations",'),
  )) {
    final row = state[key] as Map;
    final parent = aliases[row['entry_id']?[2]];
    if (parent == null) continue;
    final id = (jsonDecode(key) as List)[1] as String;
    selections[id] = selectionKey(
      parent,
      row['quote'][2] as String,
      jsonDecode(row['anchors_json'][2] as String) as List,
    );
  }
  final rows = <String, dynamic>{};
  final groups = <String, List<String>>{};
  for (final key in state.keys) {
    final parts = jsonDecode(key) as List;
    final table = parts.first as String;
    if (table.startsWith('ai_')) {
      final row = state[key] as Map<String, dynamic>;
      final field = switch (table) {
        'ai_conversations' => 'scope_entry_id',
        'ai_messages' => 'conversation_id',
        _ => 'entry_id',
      };
      final old = row[field] as List?;
      final parentId = table == 'ai_messages' ? null : aliases[old?[2]];
      rows[key] = parentId == null
          ? row
          : {
              ...row,
              field: [
                old![0],
                old[1],
                table == 'ai_messages' ? old[2] : parentId,
              ],
            };
      continue;
    }
    if (table == 'folders' || table == 'tags') {
      rows[key] = state[key];
      continue;
    }
    final redirects = table == 'annotations' || table == 'thought_texts'
        ? selections
        : aliases;
    parts[1] = redirects[parts[1]] ?? parts[1];
    (groups[jsonEncode(parts)] ??= []).add(key);
  }
  for (final group in groups.entries) {
    final parts = jsonDecode(group.key) as List;
    final table = parts.first as String;
    final source = group.value..sort();
    if (source.length == 1 && source.single == group.key) {
      rows[group.key] = state[group.key];
      continue;
    }
    final merged = <String, dynamic>{};
    final defaults = <String>{};
    for (final key in source) {
      final row = state[key] as Map<String, dynamic>;
      for (final field in row.entries) {
        final name = field.key;
        if (name.startsWith('_') && name != '_alive') continue;
        final incoming = field.value as List;
        final old = merged[name] as List?;
        // 新文章初始的未收藏、未读等默认值，不能覆盖另一端主动设置的标记。
        final initial =
            const {
              'is_read',
              'is_starred',
              'is_archived',
              'has_highlight',
            }.contains(name) &&
            incoming[2] == 0 &&
            incoming[0] == row['_alive']?[0] &&
            incoming[1] == row['_alive']?[1];
        if (old != null) {
          if (name == 'source_identity' && incoming[2] == null) continue;
          final preferIdentity = name == 'source_identity' && old[2] == null;
          if (initial && !defaults.contains(name)) continue;
          if (!preferIdentity &&
              initial == defaults.contains(name) &&
              ((incoming[0] as int) < (old[0] as int) ||
                  (incoming[0] == old[0] &&
                      (incoming[1] as String).compareTo(old[1] as String) <
                          0))) {
            continue;
          }
        }
        if (initial) {
          defaults.add(name);
        } else {
          defaults.remove(name);
        }
        merged[name] = incoming;
      }
    }
    void redirect(String column, String value) {
      final field = merged[column] as List?;
      if (field != null) merged[column] = [field[0], field[1], value];
    }

    redirect(libraryKeys[table]!.first, parts[1] as String);
    if (table == 'annotations') {
      final parent = aliases[merged['entry_id']?[2]];
      if (parent != null) redirect('entry_id', parent);
    }
    rows[group.key] = merged;
  }
  return (rows: rows, aliases: aliases);
}
