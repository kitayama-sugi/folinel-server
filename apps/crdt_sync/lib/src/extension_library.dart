import 'dart:convert';

import 'package:folinel_crdt/folinel_crdt.dart';

typedef Row = Map<String, dynamic>;

String _text(Object? value, {bool empty = false}) {
  if (value is! String || (!empty && value.isEmpty)) {
    throw const FormatException('字段无效');
  }
  return value;
}

// 浏览器只读写阅读业务字段。二进制日志、快照与归并都由原账号的 CRDT 文档处理。
class ExtensionLibrary {
  ExtensionLibrary(LibraryState state) : view = libraryView(state);
  final LibraryView view;
  late final rows = visibleRows(view.rows);
  final events = <LibraryEvent>[];

  bool _alive(String name, Object? id) => rows[rowKey(name, [id])] != null;

  Iterable<Row> table(String name) => rows.entries
      .where((e) => e.key.startsWith('["$name",'))
      .map((e) => e.value)
      .where(
        (row) => switch (name) {
          'entry_folders' =>
            _alive('library_entries', row['entry_id']) &&
                _alive('folders', row['folder_id']),
          'entry_tags' =>
            _alive('library_entries', row['entry_id']) &&
                _alive('tags', row['tag_id']),
          _ => true,
        },
      );

  List<Row> articles({bool reader = false}) {
    final entries = <String, Row>{};
    for (final entry in table('library_entries')) {
      final id = entry['id'] as String;
      final content = rows[rowKey('content_bodies', [id])];
      if (content == null) continue;
      entries[id] = {
        'entry': entry,
        'content': content,
        'note': rows[rowKey('article_notes', [id])],
        if (reader) 'position': rows[rowKey('reading_positions', [id])],
        'marks': <Row>[],
      };
    }
    final latest = <String, Row>{};
    for (final text in table('thought_texts')) {
      final id = text['annotation_id'] as String;
      final old = latest[id];
      if (old == null ||
          text['edited_micros'] > old['edited_micros'] ||
          (text['edited_micros'] == old['edited_micros'] &&
              (text['writer'] as String).compareTo(old['writer']) > 0)) {
        latest[id] = text;
      }
    }
    for (final mark in table('annotations')) {
      final thought = latest[mark['id']]?['body'] ?? mark['note'] ?? '';
      if (mark['has_highlight'] == 0 && thought == '') continue;
      entries[mark['entry_id']]?['marks'].add({...mark, 'note': thought});
    }
    return entries.values.toList();
  }

  void apply(Row op) {
    final time = op['time'];
    if (time is! int || time <= 0 || time > 9007199254740991) {
      throw const FormatException('保存时间无效');
    }
    final seconds = time ~/ 1000000;
    void put(
      String name,
      List<Object?> keys,
      Row? fields, {
      bool create = false,
    }) {
      final key = rowKey(name, keys);
      final old = view.rows[key] as Map?;
      // 重发已提交的离线操作时不更新业务时间，也不创建重复的日志。
      if (old?['_alive']?[2] == false && old?['_alive'][0] >= time) return;
      if (fields != null) {
        fields.removeWhere((k, v) => old?[k] != null && old?[k][0] >= time);
        if (fields.isEmpty && (!create || old?['_alive']?[2] == true)) return;
      }
      events.add(rowEvent(name, keys, fields, time, create: create));
    }

    if (op['type'] == 'folderCreate') {
      final folderId = _text(op['id']);
      final name = _text(op['name']).trim();
      if (name.isEmpty) throw const FormatException('文件夹名称无效');
      final rawParent = op['parentId'];
      final parentId = rawParent == null ? null : _text(rawParent);
      if (parentId == folderId) throw const FormatException('父文件夹无效');
      final folderKey = rowKey('folders', [folderId]);
      if (rows[folderKey] != null) return;
      if ((view.rows[folderKey]?['_alive']?[0] ?? 0) >= time) return;
      if (parentId != null && rows[rowKey('folders', [parentId])] == null) {
        return;
      }
      put(
        'folders',
        [folderId],
        {
          'id': folderId,
          'parent_id': parentId,
          'name': name,
          'created_at': seconds,
        },
        create: true,
      );
      return;
    }
    if (op['type'] == 'tagCreate') {
      final tagId = _text(op['id']);
      final name = _text(op['name']).trim();
      if (name.isEmpty) throw const FormatException('标签名称无效');
      final tagKey = rowKey('tags', [tagId]);
      if (rows[tagKey] != null) return;
      if ((view.rows[tagKey]?['_alive']?[0] ?? 0) >= time) return;
      put(
        'tags',
        [tagId],
        {'id': tagId, 'name': name, 'created_at': seconds},
        create: true,
      );
      return;
    }

    final rawId = _text(op['entry']);
    final id = view.aliases[rawId] ?? rawId;
    final entryKey = rowKey('library_entries', [id]);
    final entry = rows[entryKey];

    if (op['type'] == 'delete') {
      // 重试旧删除时，不得级联删除后来重新收藏的文章下的新记录。
      if ((view.rows[entryKey]?['_alive']?[0] ?? 0) >= time) return;
      final removed = <String>{entryKey};
      // 与 Drift 的级联删除一致，包含阅读位置、归类和已发布问答。
      bool more;
      do {
        more = false;
        for (final item in rows.entries) {
          final row = item.value;
          if (removed.contains(item.key)) continue;
          if (row['entry_id'] == id ||
              row['scope_entry_id'] == id ||
              removed.contains(rowKey('annotations', [row['annotation_id']])) ||
              removed.contains(
                rowKey('ai_conversations', [row['conversation_id']]),
              ) ||
              removed.contains(rowKey('ai_messages', [row['message_id']]))) {
            removed.add(item.key);
            more = true;
          }
        }
      } while (more);
      for (final key in removed) {
        final parts = jsonDecode(key) as List;
        put(parts.first, parts.sublist(1), null);
      }
      return;
    }
    if (op['type'] == 'save') {
      final url = _text(op['url']);
      final uri = Uri.parse(url);
      if (!{'http', 'https'}.contains(uri.scheme) ||
          uri.host.isEmpty ||
          uri.userInfo.isNotEmpty) {
        throw const FormatException('网址无效');
      }
      final metadata = _text(op['resultJson']);
      final parsed = jsonDecode(metadata);
      if (parsed is! Map ||
          parsed['schemaVersion'] != 1 ||
          parsed['canonicalUrl'] != url) {
        throw const FormatException('元数据无效');
      }
      final key = checkedBodyKey(op['key']);
      if (!key.startsWith('p1:')) throw const FormatException('只允许私人正文');
      if (entry != null && op['refresh'] != true) return;
      if (entry == null && (view.rows[entryKey]?['_alive']?[0] ?? 0) >= time) {
        return;
      }
      put(
        'library_entries',
        [id],
        {
          if (entry == null) ...{
            'id': id,
            'saved_at': seconds,
            'is_read': 0,
            'is_archived': 0,
            'is_starred': 0,
          },
          'canonical_url': url,
          'title': _text(op['title'], empty: true),
          'author': _text(op['author'], empty: true),
          'summary': _text(op['summary'], empty: true),
          'cover_url': op['cover'] == null ? null : _text(op['cover']),
          'kind': _text(op['kind']),
          'updated_at': seconds,
          'body_revision': _text(op['revision']),
        },
        create: entry == null,
      );
      put(
        'content_bodies',
        [id],
        {'entry_id': id, 'body_key': key, 'result_json': metadata},
        create: true,
      );
      return;
    }
    if (entry == null) return; // 另一端已删除。只有显式保存可以重新创建文章。
    if (op['type'] == 'folder') {
      final rawFolder = op['folder'];
      final key = rowKey('entry_folders', [id]);
      if (rawFolder == null) {
        if (rows[key] != null && (view.rows[key]?['_alive']?[0] ?? 0) < time) {
          put('entry_folders', [id], null);
        }
        return;
      }
      final folderId = _text(rawFolder);
      if (rows[rowKey('folders', [folderId])] == null) return;
      if (rows[key]?['folder_id'] == folderId) return;
      put(
        'entry_folders',
        [id],
        {'entry_id': id, 'folder_id': folderId},
        create: true,
      );
      return;
    }
    if (op['type'] == 'tag') {
      final tagId = _text(op['tag']);
      final enabled = op['enabled'];
      if (enabled is! bool) throw const FormatException('标签状态无效');
      final key = rowKey('entry_tags', [id, tagId]);
      if (enabled) {
        if (rows[rowKey('tags', [tagId])] == null) return;
        if (rows[key] != null) return;
        put(
          'entry_tags',
          [id, tagId],
          {'entry_id': id, 'tag_id': tagId},
          create: true,
        );
      } else if (rows[key] != null &&
          (view.rows[key]?['_alive']?[0] ?? 0) < time) {
        put('entry_tags', [id, tagId], null);
      }
      return;
    }
    if (op['type'] == 'flag') {
      final field = op['field'];
      final value = op['value'];
      if (!{'is_read', 'is_starred', 'is_archived'}.contains(field) ||
          value is! bool) {
        throw const FormatException('文章状态无效');
      }
      put('library_entries', [id], {field as String: value ? 1 : 0});
      return;
    }
    if (op['type'] == 'position') {
      final block = op['block'];
      final fraction = op['fraction'];
      final progress = op['progress'];
      if (block is! int ||
          block < 0 ||
          fraction is! num ||
          fraction < 0 ||
          fraction > 1 ||
          progress is! num ||
          progress < 0 ||
          progress > 1) {
        throw const FormatException('阅读位置无效');
      }
      put(
        'reading_positions',
        [id],
        {
          'entry_id': id,
          'position_json': jsonEncode({
            'version': 1,
            'block': block,
            'text': _text(op['text'], empty: true),
            'offset': null,
            'fraction': fraction,
            'viewportOffset': 0,
            'progress': progress,
            'atEnd': progress == 1,
          }),
          'progress': progress.toDouble(),
          'updated_at': seconds,
        },
        create: true,
      );
      return;
    }
    if (op['type'] == 'note') {
      put(
        'article_notes',
        [id],
        {
          'entry_id': id,
          'body': _text(op['text'], empty: true),
          'edited_micros': time,
        },
        create: true,
      );
      return;
    }
    final anchors = op['anchors'];
    if (anchors is! List) throw const FormatException('缺少锚点');
    final quote = _text(op['quote']);
    final mark = selectionKey(id, quote, anchors);
    final previous = rows[rowKey('annotations', [mark])];
    // 网页与原生端一样，取消线条不删除想法。扩展的 remove 仍删除两者。
    if (op['type'] == 'unhighlight') {
      if (previous != null) put('annotations', [mark], {'has_highlight': 0});
      return;
    }
    final thought = op['type'] == 'writeThought';
    final highlight = op['type'] == 'highlight';
    if (!thought && !highlight && op['type'] != 'add' && previous == null) {
      return;
    }
    if (highlight ||
        (thought && previous == null) ||
        op['type'] == 'add' ||
        op['type'] == 'color') {
      final color = thought ? 'purple' : _text(op['color']);
      final style = highlight
          ? _text(op['style'])
          : thought
          ? 'underline'
          : 'background';
      if (!{'background', 'underline', 'wavy'}.contains(style)) {
        throw const FormatException('无效线型');
      }
      if (!{'pink', 'purple', 'blue', 'green', 'yellow'}.contains(color)) {
        throw const FormatException('无效颜色');
      }
      put(
        'annotations',
        [mark],
        {
          if (previous == null) ...{
            'id': mark,
            'entry_id': id,
            'quote': quote,
            'anchors_json': jsonEncode(anchors),
            'body_key': rows[rowKey('content_bodies', [id])]?['body_key'],
            'note': '',
            'created_at': seconds,
          },
          if (previous == null || highlight) 'style': style,
          'color': color,
          'has_highlight': thought ? 0 : 1,
        },
        create: previous == null,
      );
      if (!thought) return;
    }
    if (op['type'] == 'remove' || op['type'] == 'thought' || thought) {
      if (op['type'] == 'remove') {
        put('annotations', [mark], {'has_highlight': 0});
      }
      final writer = 'extension:${_text(op['writer'])}';
      put(
        'thought_texts',
        [mark, writer],
        {
          'annotation_id': mark,
          'writer': writer,
          'edited_micros': time,
          'body': op['type'] == 'remove' ? '' : _text(op['text'], empty: true),
        },
        create: true,
      );
    } else {
      throw const FormatException('未知操作');
    }
  }
}
