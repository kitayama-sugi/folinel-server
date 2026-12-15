import 'dart:collection';
import 'dart:convert';

import 'package:crdt_lf/crdt_lf.dart';

typedef LibraryState = Map<String, dynamic>;
typedef LibraryEvent = Map<String, dynamic>;

// 快照仍是扁平 JSON。重放只复制两层目录和命中的小分桶，旧聚合值保持可读。
final class _LibraryRows extends UnmodifiableMapBase<String, dynamic> {
  _LibraryRows(this._groups, this.length);

  factory _LibraryRows.from(LibraryState state) {
    final groups = List.generate(
      32,
      (_) => List<LibraryState?>.filled(32, null),
    );
    state.forEach((key, row) {
      final hash = key.hashCode;
      (groups[hash >> 5 & 31][hash & 31] ??= {})[key] = row;
    });
    return _LibraryRows(groups, state.length);
  }

  final List<List<LibraryState?>> _groups;
  @override
  final int length;

  _LibraryRows put(String key, LibraryState row) {
    final hash = key.hashCode;
    final group = hash >> 5 & 31;
    final slot = hash & 31;
    final groups = _groups.toList(growable: false);
    final buckets = groups[group] = groups[group].toList(growable: false);
    final old = buckets[slot];
    buckets[slot] = {...?old, key: row};
    return _LibraryRows(
      groups,
      length + (old?.containsKey(key) == true ? 0 : 1),
    );
  }

  @override
  dynamic operator [](Object? key) {
    if (key is! String) return null;
    final hash = key.hashCode;
    return _groups[hash >> 5 & 31][hash & 31]?[key];
  }

  @override
  Iterable<String> get keys sync* {
    for (final group in _groups) {
      for (final bucket in group) {
        if (bucket != null) yield* bucket.keys;
      }
    }
  }
}

/// 内容表的稳定主键。字段使用 SQLite 的存储格式，不同步本机缓存、AI 或设置。
const libraryKeys = <String, List<String>>{
  'library_entries': ['id'],
  'content_bodies': ['entry_id'],
  'folders': ['id'],
  'tags': ['id'],
  'entry_folders': ['entry_id'],
  'entry_tags': ['entry_id', 'tag_id'],
  'reading_positions': ['entry_id'],
  'annotations': ['id'],
  'thought_texts': ['annotation_id', 'writer'],
};

String rowKey(String table, List<Object?> keys) => jsonEncode([table, ...keys]);

CRDTAggregateHandler<LibraryState, LibraryEvent> libraryHandler(
  CRDTDocument document,
) => document.handler(
  CRDTAggregateHandler.spec(const LibraryDefinition()),
  'library',
);

/// 每次保存的字段补丁。删除不携带其它字段；晚到的旧编辑不能复活已删除内容。
LibraryEvent rowEvent(
  String table,
  List<Object?> keys,
  Map<String, dynamic>? fields,
  int savedMicros, {
  bool create = false,
}) => {
  'key': rowKey(table, keys),
  'fields': fields,
  'saved': savedMicros,
  'create': create,
};

/// 保存时间是业务时间，不是上传时间或接收端 HLC；等时按 CRDT 作者稳定排序。
final class LibraryDefinition
    extends AggregateDefinition<LibraryState, LibraryEvent> {
  const LibraryDefinition();
  @override
  String get handlerType => 'folinel.library';
  @override
  LibraryState initial(String id) => _LibraryRows.from(const {});
  @override
  ValueCodec<LibraryEvent> get eventCodec => const JsonValueCodec();
  @override
  ValueCodec<LibraryState> get stateCodec => const JsonValueCodec();

  @override
  LibraryState reduce(
    LibraryState state,
    LibraryEvent event,
    EventContext context,
  ) {
    final key = event['key'] as String;
    final parts = jsonDecode(key) as List;
    final table = parts.first as String;
    if (!libraryKeys.containsKey(table) ||
        parts.length != libraryKeys[table]!.length + 1) {
      throw const FormatException('无效内容主键');
    }
    final saved = event['saved'] as int;
    if (saved <= 0) throw const FormatException('无效保存时间');
    final author = context.author.toString();
    final fields = event['fields'] as Map<String, dynamic>?;
    final previous = (state[key] as Map<String, dynamic>?) ?? {};
    final next = Map<String, dynamic>.of(previous);
    void assign(String column, dynamic value) {
      final old = previous[column] as List?;
      if (old == null ||
          saved > (old[0] as int) ||
          (saved == old[0] && author.compareTo(old[1] as String) >= 0)) {
        next[column] = [saved, author, value];
      }
    }

    if (fields == null) {
      assign('_alive', false);
    } else {
      if (event['create'] == true) assign('_alive', true);
      for (final entry in fields.entries) {
        if (entry.key.startsWith('_')) throw const FormatException('无效内容字段');
        assign(entry.key, entry.value);
      }
    }
    final rows = state is _LibraryRows ? state : _LibraryRows.from(state);
    return rows.put(key, next);
  }
}

/// 去掉冲突元数据，投影为当前阅读内容。墓碑仍在 CRDT 中，不能删除。
Map<String, Map<String, dynamic>> visibleRows(LibraryState state) => {
  for (final entry in state.entries)
    if ((entry.value as Map)['_alive']?[2] == true)
      entry.key: {
        for (final field in (entry.value as Map).entries)
          if (field.key != '_alive')
            field.key as String: (field.value as List)[2],
      },
};
