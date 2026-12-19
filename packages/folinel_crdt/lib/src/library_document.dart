import 'dart:collection';
import 'dart:convert';

import 'package:crdt_lf/crdt_lf.dart';

typedef LibraryState = Map<String, dynamic>;
typedef LibraryEvent = Map<String, dynamic>;

// 仅用于本次读取的索引，不进入 JSON 快照。乱序导入重放时按原始操作 ID 追踪。
final class _Link<T> {
  const _Link(this.value, this.next);
  final T value;
  final _Link<T>? next;
}

Iterable<T> _values<T>(_Link<T>? link) sync* {
  for (var node = link; node != null; node = node.next) {
    yield node.value;
  }
}

Set<String> touchedLibraryKeys(LibraryState state) =>
    state is _LibraryRows ? _values(state.touched).toSet() : {};

/// 只在父记录可见性或层级变化时展开依赖，包含尚因缺少父记录而未投影的子行。
Iterable<String> libraryDependents(LibraryState state, String key) =>
    state is _LibraryRows
    ? _values(state.children?[key] as _Link<String>?)
    : const [];

const _parents = {
  'entry_id': 'library_entries',
  'folder_id': 'folders',
  'parent_id': 'folders',
  'tag_id': 'tags',
  'annotation_id': 'annotations',
  'scope_entry_id': 'library_entries',
  'conversation_id': 'ai_conversations',
  'message_id': 'ai_messages',
};

Iterable<String> _references(Map row) sync* {
  for (final field in _parents.entries) {
    final id = row[field.key]?[2];
    if (id != null) yield rowKey(field.value, [id]);
  }
}

typedef _Pair = (String, String);

/// 同一链接或同一平台内容标识形成连通分量，取字典序最小的原始 ID。
Map<String, String> libraryAliases(LibraryState state) {
  final rows = state is _LibraryRows ? state : _LibraryRows.from(state);
  final parents = <String, String>{};
  String root(String id) {
    var current = id;
    while (parents.containsKey(current)) {
      current = parents[current]!;
    }
    if (id != current) parents[id] = current;
    return current;
  }

  for (final (a, b) in _values(rows.matches)) {
    final left = root(a), right = root(b);
    if (left == right) continue;
    if (left.compareTo(right) < 0) {
      parents[right] = left;
    } else {
      parents[left] = right;
    }
  }
  return {for (final key in parents.keys) key: root(key)};
}

/// 查找当前和历史身份，包含被删除的条目，使用户重新保存时沿用同一个主键。
Set<String> matchingLibraryEntries(
  LibraryState state,
  String url,
  String? identity,
) {
  final rows = state is _LibraryRows ? state : _LibraryRows.from(state);
  final aliases = libraryAliases(rows);
  final ids = <String>{};
  for (final token in [
    'canonical_url:$url',
    if (identity != null) 'source_identity:$identity',
  ]) {
    final id = rows.owners?[token] as String?;
    if (id != null) ids.add(aliases[id] ?? id);
  }
  return ids;
}

/// 5.5.0 原地裁剪同一作者的部分历史后可能丢失尾部向量。按全新打开副本的方式重放。
CRDTDocument rebaseLibrary(CRDTDocument current, Snapshot snapshot) {
  if (!current.shouldApplySnapshot(snapshot)) {
    throw const FormatException('无法应用同步快照');
  }
  final next = CRDTDocument(
    documentId: current.documentId,
    peerId: current.peerId,
  );
  try {
    libraryHandler(next);
    final tail = current.exportChangesNewerThan(snapshot.versionVector);
    if (!next.importSnapshot(snapshot) ||
        next.importChanges(tail) != tail.length ||
        !next.getVersionVector().isStrictlyNewerOrEqualThan(
          current.getVersionVector(),
        )) {
      throw const FormatException('快照无法保留全部增量');
    }
    return next;
  } catch (_) {
    next.dispose();
    rethrow;
  }
}

Iterable<String> _identities(Map row) sync* {
  for (final column in ['canonical_url', 'source_identity']) {
    final value = row[column]?[2];
    if (value is String && value.isNotEmpty) yield '$column:$value';
  }
  if (row['_identities'] case final List history) {
    yield* history.cast<String>();
  }
}

// 快照仍是扁平 JSON。重放只复制两层目录和命中的小分桶，旧聚合值保持可读。
final class _LibraryRows extends UnmodifiableMapBase<String, dynamic> {
  _LibraryRows(
    this._groups,
    this.length, {
    this.touched,
    this.owners,
    this.matches,
    this.children,
  });

  final _Link<String>? touched;
  final _LibraryRows? owners;
  final _Link<_Pair>? matches;
  final _LibraryRows? children;

  factory _LibraryRows.from(LibraryState state, {bool index = true}) {
    final groups = List.generate(
      32,
      (_) => List<LibraryState?>.filled(32, null),
    );
    final owners = <String, String>{};
    final children = <String, _Link<String>>{};
    _Link<_Pair>? matches;
    state.forEach((key, row) {
      final hash = key.hashCode;
      (groups[hash >> 5 & 31][hash & 31] ??= {})[key] = row;
      if (!index) return;
      for (final parent in _references(row as Map)) {
        children[parent] = _Link(key, children[parent]);
      }
      if (key.startsWith('["library_entries",')) {
        final id = (jsonDecode(key) as List)[1] as String;
        for (final token in _identities(row)) {
          final owner = owners.putIfAbsent(token, () => id);
          if (owner != id) matches = _Link((id, owner), matches);
        }
      }
    });
    return _LibraryRows(
      groups,
      state.length,
      owners: owners.isEmpty ? null : _LibraryRows.from(owners, index: false),
      matches: matches,
      children: children.isEmpty
          ? null
          : _LibraryRows.from(children, index: false),
    );
  }

  final List<List<LibraryState?>> _groups;
  @override
  final int length;

  _LibraryRows put(
    String key,
    Object row, {
    bool track = false,
    String? entryId,
    bool references = false,
  }) {
    var index = owners;
    var edges = matches;
    var dependents = children;
    if (references) {
      dependents ??= _LibraryRows.from(const {});
      for (final parent in _references(row as Map)) {
        final head = dependents![parent] as _Link<String>?;
        dependents = dependents.put(parent, _Link(key, head));
      }
    }
    if (entryId != null) {
      index ??= _LibraryRows.from(const {});
      for (final token in _identities(row as Map)) {
        final owner = index![token] as String?;
        if (owner == null) {
          index = index.put(token, entryId);
        } else if (owner != entryId) {
          edges = _Link((entryId, owner), edges);
        }
      }
    }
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
      touched: track ? _Link(key, touched) : touched,
      owners: index,
      matches: edges,
      children: dependents,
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

/// 正文只同步引用；本机搜索缓存、生成草稿和服务配置不进入日志。
const libraryKeys = <String, List<String>>{
  'library_entries': ['id'],
  'content_bodies': ['entry_id'],
  'folders': ['id'],
  'tags': ['id'],
  'entry_folders': ['entry_id'],
  'entry_tags': ['entry_id', 'tag_id'],
  'reading_positions': ['entry_id'],
  'annotations': ['id'],
  'article_notes': ['entry_id'],
  'thought_texts': ['annotation_id', 'writer'],
  'ai_conversations': ['id'],
  'ai_messages': ['id'],
  'ai_message_sources': ['message_id', 'number'],
};

String rowKey(String table, List<Object?> keys) => jsonEncode([table, ...keys]);

CRDTAggregateHandler<LibraryState, LibraryEvent> libraryHandler(
  CRDTDocument document, {
  Set<OperationId> track = const {},
}) => document.handler(
  CRDTAggregateHandler.spec(LibraryDefinition(track: track)),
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
  const LibraryDefinition({this.track = const {}});
  final Set<OperationId> track;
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
    final identityChange =
        table == 'library_entries' &&
        fields != null &&
        (fields.containsKey('canonical_url') ||
            fields.containsKey('source_identity'));
    if (identityChange) {
      // 保留曾绑定的身份（含并发写入中落败的值），防止换链接或快照后拆散已归并的文章。
      final known = {
        ..._identities(previous),
        for (final name in ['canonical_url', 'source_identity'])
          if (fields[name] case final String s when s.isNotEmpty) '$name:$s',
      };
      next.remove('_identities');
      known.removeAll(_identities(next));
      if (known.isNotEmpty) next['_identities'] = known.toList()..sort();
    }
    final rows = state is _LibraryRows ? state : _LibraryRows.from(state);
    return rows.put(
      key,
      next,
      track: track.contains(context.id.stamp),
      references: fields != null && fields.keys.any(_parents.containsKey),
      entryId: identityChange ? parts[1] as String : null,
    );
  }
}

/// 去掉冲突元数据，投影为当前阅读内容。墓碑仍在 CRDT 中，不能删除。
Map<String, dynamic>? visibleRow(LibraryState state, String key) {
  final row = state[key] as Map<String, dynamic>?;
  if (row == null || row['_alive']?[2] != true) return null;
  return {
    for (final field in row.entries)
      if (!field.key.startsWith('_')) field.key: (field.value as List)[2],
  };
}

Map<String, Map<String, dynamic>> visibleRows(LibraryState state) => {
  for (final key in state.keys) key: ?visibleRow(state, key),
};
