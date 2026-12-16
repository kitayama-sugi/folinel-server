import 'package:folinel_crdt/folinel_crdt.dart';
import 'package:sqlite3/sqlite3.dart';

class MissingBody implements Exception {
  const MissingBody(this.key);
  final String key;
}

class ArticleBodies {
  ArticleBodies(this.db);
  final Database db;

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
    db.execute('BEGIN IMMEDIATE');
    try {
      db.execute(
        'INSERT INTO article_objects VALUES (?,?,?) ON CONFLICT DO NOTHING',
        [scope, key, markdown],
      );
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
  }

  String? read(String library, String key) =>
      db
              .select(
                '''
    SELECT markdown FROM article_grants JOIN article_objects USING(scope,body_key)
    WHERE library_id=? AND body_key=? AND released_at IS NULL
  ''',
                [library, key],
              )
              .singleOrNull?['markdown']
          as String?;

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
}
