import 'dart:async';

final class SyncBusy implements Exception {
  const SyncBusy();
}

final class DocumentQueue {
  DocumentQueue({this.maxPerDocument = 4});
  final int maxPerDocument;
  final _depth = <String, int>{};
  final _tails = <String, Future<void>>{};
  int get length => _tails.length;

  Future<T> run<T>(String id, Future<T> Function() work) async {
    final depth = _depth[id] ?? 0;
    if (depth >= maxPerDocument) throw const SyncBusy();
    _depth[id] = depth + 1;
    final previous = _tails[id];
    final done = Completer<void>();
    _tails[id] = done.future;
    try {
      if (previous != null) await previous;
      return await work();
    } finally {
      // 错误仅传给当前调用者；新请求可能已经替换了队尾。
      if (identical(_tails[id], done.future)) {
        _tails.remove(id);
        _depth.remove(id);
      } else {
        _depth[id] = _depth[id]! - 1;
      }
      done.complete();
    }
  }

  Future<void> drain() async => Future.wait(_tails.values);
}
