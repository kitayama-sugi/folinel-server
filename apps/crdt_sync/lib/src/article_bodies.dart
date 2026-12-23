import 'dart:convert';
import 'dart:typed_data';

import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:sqlite3/sqlite3.dart';

import 'body_codec.dart';

class MissingBody implements Exception {
  const MissingBody(this.key);
  final String key;
}

/// `article_objects` 表的只读存储统计。
class ArticleBodyStorageStats {
  const ArticleBodyStorageStats({
    required this.totalRows,
    required this.compressedRows,
    required this.plaintextRows,
    required this.storedBytes,
    required this.compressedStoredBytes,
    required this.plaintextStoredBytes,
  });

  final int totalRows;
  final int compressedRows;
  final int plaintextRows;
  final int storedBytes;
  final int compressedStoredBytes;
  final int plaintextStoredBytes;

  Map<String, int> toJson() => {
    'totalRows': totalRows,
    'compressedRows': compressedRows,
    'plaintextRows': plaintextRows,
    'storedBytes': storedBytes,
    'compressedStoredBytes': compressedStoredBytes,
    'plaintextStoredBytes': plaintextStoredBytes,
  };
}

/// 离线批量压缩 / 还原正文的结果摘要。
class BodyBatchConvertResult {
  const BodyBatchConvertResult({
    required this.scanned,
    required this.converted,
    required this.skipped,
    required this.bytesBefore,
    required this.bytesAfter,
  });

  final int scanned;
  final int converted;
  final int skipped;
  final int bytesBefore;
  final int bytesAfter;

  Map<String, int> toJson() => {
    'scanned': scanned,
    'converted': converted,
    'skipped': skipped,
    'bytesBefore': bytesBefore,
    'bytesAfter': bytesAfter,
  };
}

class ArticleBodies {
  ArticleBodies(this.db);
  final Database db;

  int _putCount = 0;
  int _putDedupHits = 0;
  int _putRawBytes = 0;
  int _putStoredBytes = 0;
  int _readCount = 0;

  int get putCount => _putCount;
  int get putDedupHits => _putDedupHits;
  int get putRawBytes => _putRawBytes;
  int get putStoredBytes => _putStoredBytes;
  int get readCount => _readCount;

  static void initialize(Database db) => db.execute('''
    CREATE TABLE article_objects (
      scope TEXT NOT NULL, body_key TEXT NOT NULL, markdown TEXT NOT NULL,
      PRIMARY KEY(scope, body_key)
    ) WITHOUT ROWID;
    CREATE TABLE article_grants (
      library_id TEXT NOT NULL, body_key TEXT NOT NULL, scope TEXT NOT NULL,
      released_at INTEGER, PRIMARY KEY(library_id, body_key),
      FOREIGN KEY(scope,body_key) REFERENCES article_objects(scope,body_key)
    ) WITHOUT ROWID;
    CREATE INDEX grants_object ON article_grants(scope,body_key);
    CREATE INDEX grants_expiry ON article_grants(released_at) WHERE released_at IS NOT NULL;
  ''');

  void put(String library, String key, String markdown) {
    final shared = checkedBodyKey(key).startsWith('s1:');
    if (articleBodyKey(markdown, shared: shared) != key) {
      throw const FormatException('正文摘要不匹配');
    }
    final scope = shared ? '' : library;
    // 命中已有对象时跳过压缩以节省单核 CPU；新对象在写事务外完成编码。
    final existedBefore = db
        .select('SELECT 1 FROM article_objects WHERE scope=? AND body_key=?', [
          scope,
          key,
        ])
        .isNotEmpty;
    var encoded = existedBefore ? null : encodeArticleBody(markdown);
    var inserted = false;
    db.execute('BEGIN IMMEDIATE');
    try {
      if (encoded == null) {
        final stillExists = db
            .select(
              'SELECT 1 FROM article_objects WHERE scope=? AND body_key=?',
              [scope, key],
            )
            .isNotEmpty;
        if (!stillExists) {
          encoded = encodeArticleBody(markdown);
        }
      }
      if (encoded != null) {
        db.execute(
          'INSERT INTO article_objects VALUES (?,?,?) ON CONFLICT DO NOTHING',
          [scope, key, encoded.value],
        );
        inserted = db.updatedRows == 1;
      }
      // 上传只获得待发布的授权，不能查看其他人的对象或探测它是否存在。
      db.execute(
        '''INSERT INTO article_grants VALUES (?,?,?,unixepoch())
        ON CONFLICT(library_id,body_key) DO UPDATE SET released_at=unixepoch()
        WHERE released_at IS NOT NULL''',
        [library, key, scope],
      );
      db.execute('COMMIT');
    } catch (_) {
      if (!db.autocommit) db.execute('ROLLBACK');
      rethrow;
    }
    _putCount++;
    if (inserted && encoded != null) {
      _putRawBytes += encoded.rawBytes;
      _putStoredBytes += encoded.storedBytes;
    } else {
      _putDedupHits++;
    }
  }

  String? read(String library, String key) {
    final raw = db
        .select(
          '''
    SELECT markdown FROM article_grants JOIN article_objects USING(scope,body_key)
    WHERE library_id=? AND body_key=? AND released_at IS NULL
  ''',
          [library, key],
        )
        .singleOrNull?['markdown'];
    final markdown = decodeArticleBody(raw);
    if (markdown != null) _readCount++;
    return markdown;
  }
  // 与该账号的快照/日志共用一个 SQLite 事务。未提交的上传不影响已发布引用。
  void publish(String library, Set<String> keys) {
    final active = {
      for (final row in db.select(
        'SELECT body_key FROM article_grants WHERE library_id=? AND released_at IS NULL',
        [library],
      ))
        row['body_key'] as String,
    };
    for (final key in keys.difference(active)) {
      db.execute(
        'UPDATE article_grants SET released_at=NULL WHERE library_id=? AND body_key=?',
        [library, key],
      );
      if (db.updatedRows != 1) throw MissingBody(key);
    }
    for (final key in active.difference(keys)) {
      db.execute(
        'UPDATE article_grants SET released_at=unixepoch() WHERE library_id=? AND body_key=?',
        [library, key],
      );
    }
  }

  void collect(DateTime now) {
    final cutoff =
        now.subtract(const Duration(days: 30)).millisecondsSinceEpoch ~/ 1000;
    db.execute('BEGIN IMMEDIATE');
    try {
      final expired = db.select(
        'DELETE FROM article_grants WHERE released_at <= ? RETURNING scope,body_key',
        [cutoff],
      );
      for (final row in expired) {
        db.execute(
          '''DELETE FROM article_objects WHERE scope=? AND body_key=?
          AND NOT EXISTS (SELECT 1 FROM article_grants g WHERE g.scope=article_objects.scope AND g.body_key=article_objects.body_key)''',
          [row['scope'], row['body_key']],
        );
      }
      db.execute('COMMIT');
    } catch (_) {
      if (!db.autocommit) db.execute('ROLLBACK');
      rethrow;
    }
  }

  /// 只读汇总 `article_objects` 的压缩覆盖率与字节占用。
  ArticleBodyStorageStats storageStats() {
    final row = db.select('''
      SELECT
        COUNT(*) AS total_rows,
        COALESCE(SUM(CASE WHEN typeof(markdown) = 'blob' THEN 1 ELSE 0 END), 0) AS compressed_rows,
        COALESCE(SUM(CASE WHEN typeof(markdown) = 'text' THEN 1 ELSE 0 END), 0) AS plaintext_rows,
        COALESCE(SUM(length(CAST(markdown AS BLOB))), 0) AS stored_bytes,
        COALESCE(SUM(CASE WHEN typeof(markdown) = 'blob' THEN length(CAST(markdown AS BLOB)) ELSE 0 END), 0) AS compressed_stored_bytes,
        COALESCE(SUM(CASE WHEN typeof(markdown) = 'text' THEN length(CAST(markdown AS BLOB)) ELSE 0 END), 0) AS plaintext_stored_bytes
      FROM article_objects
    ''').single;
    return ArticleBodyStorageStats(
      totalRows: row['total_rows'] as int,
      compressedRows: row['compressed_rows'] as int,
      plaintextRows: row['plaintext_rows'] as int,
      storedBytes: row['stored_bytes'] as int,
      compressedStoredBytes: row['compressed_stored_bytes'] as int,
      plaintextStoredBytes: row['plaintext_stored_bytes'] as int,
    );
  }

  /// 离线分批将存量明文 TEXT 正文无损转换为压缩 BLOB（仅转换有收益的行）。
  BodyBatchConvertResult compressExisting({int batchSize = 200}) {
    if (batchSize < 1) {
      throw RangeError.value(batchSize, 'batchSize', '批大小必须大于 0');
    }
    var scanned = 0;
    var converted = 0;
    var skipped = 0;
    var bytesBefore = 0;
    var bytesAfter = 0;
    String? lastScope;
    String? lastKey;
    while (true) {
      final rows = lastScope == null
          ? db.select(
              '''
        SELECT scope, body_key, markdown FROM article_objects
        WHERE typeof(markdown) = 'text'
        ORDER BY scope, body_key LIMIT ?
      ''',
              [batchSize],
            )
          : db.select(
              '''
        SELECT scope, body_key, markdown FROM article_objects
        WHERE typeof(markdown) = 'text'
          AND (scope > ? OR (scope = ? AND body_key > ?))
        ORDER BY scope, body_key LIMIT ?
      ''',
              [lastScope, lastScope, lastKey, batchSize],
            );
      if (rows.isEmpty) break;
      final updates = <(String, String, Uint8List)>[];
      for (final row in rows) {
        final scope = row['scope'] as String;
        final key = row['body_key'] as String;
        final markdown = row['markdown'] as String;
        lastScope = scope;
        lastKey = key;
        scanned++;
        final encoded = encodeArticleBody(markdown);
        bytesBefore += encoded.rawBytes;
        bytesAfter += encoded.storedBytes;
        if (encoded.compressed) {
          updates.add((scope, key, encoded.value as Uint8List));
        } else {
          skipped++;
        }
      }
      if (updates.isNotEmpty) {
        db.execute('BEGIN IMMEDIATE');
        try {
          final stmt = db.prepare(
            "UPDATE article_objects SET markdown=? WHERE scope=? AND body_key=? AND typeof(markdown)='text'",
          );
          try {
            for (final (scope, key, blob) in updates) {
              stmt.execute([blob, scope, key]);
              converted += db.updatedRows;
            }
          } finally {
            stmt.close();
          }
          db.execute('COMMIT');
        } catch (_) {
          if (!db.autocommit) db.execute('ROLLBACK');
          rethrow;
        }
      }
      if (rows.length < batchSize) break;
    }
    return BodyBatchConvertResult(
      scanned: scanned,
      converted: converted,
      skipped: skipped,
      bytesBefore: bytesBefore,
      bytesAfter: bytesAfter,
    );
  }

  /// 离线分批将压缩 BLOB 正文还原为明文 TEXT（用于回滚到不支持压缩的旧版本前）。
  BodyBatchConvertResult decompressExisting({int batchSize = 200}) {
    if (batchSize < 1) {
      throw RangeError.value(batchSize, 'batchSize', '批大小必须大于 0');
    }
    var scanned = 0;
    var converted = 0;
    var bytesBefore = 0;
    var bytesAfter = 0;
    String? lastScope;
    String? lastKey;
    while (true) {
      final rows = lastScope == null
          ? db.select(
              '''
        SELECT scope, body_key, markdown FROM article_objects
        WHERE typeof(markdown) = 'blob'
        ORDER BY scope, body_key LIMIT ?
      ''',
              [batchSize],
            )
          : db.select(
              '''
        SELECT scope, body_key, markdown FROM article_objects
        WHERE typeof(markdown) = 'blob'
          AND (scope > ? OR (scope = ? AND body_key > ?))
        ORDER BY scope, body_key LIMIT ?
      ''',
              [lastScope, lastScope, lastKey, batchSize],
            );
      if (rows.isEmpty) break;
      final updates = <(String, String, String)>[];
      for (final row in rows) {
        final scope = row['scope'] as String;
        final key = row['body_key'] as String;
        final raw = row['markdown'] as Uint8List;
        lastScope = scope;
        lastKey = key;
        scanned++;
        final markdown = decodeArticleBody(raw)!;
        bytesBefore += raw.length;
        bytesAfter += utf8.encode(markdown).length;
        updates.add((scope, key, markdown));
      }
      db.execute('BEGIN IMMEDIATE');
      try {
        final stmt = db.prepare(
          "UPDATE article_objects SET markdown=? WHERE scope=? AND body_key=? AND typeof(markdown)='blob'",
        );
        try {
          for (final (scope, key, markdown) in updates) {
            stmt.execute([markdown, scope, key]);
            converted += db.updatedRows;
          }
        } finally {
          stmt.close();
        }
        db.execute('COMMIT');
      } catch (_) {
        if (!db.autocommit) db.execute('ROLLBACK');
        rethrow;
      }
      if (rows.length < batchSize) break;
    }
    return BodyBatchConvertResult(
      scanned: scanned,
      converted: converted,
      skipped: 0,
      bytesBefore: bytesBefore,
      bytesAfter: bytesAfter,
    );
  }
}
