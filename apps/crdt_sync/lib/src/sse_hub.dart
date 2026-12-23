import 'dart:async';
import 'dart:convert';
import 'dart:io';

const defaultMaxGlobalSse = 512;
const maxConfigurableGlobalSse = 65535;
const _maxAccountSse = 16;
const _keepaliveInterval = Duration(seconds: 25);
const _writeTimeout = Duration(seconds: 5);
const _updateFrame = 'event: update\ndata: 1\n\n';

/// SSE 名额只统计存活连接，不统计历史建连次数。
class SseHub {
  SseHub({int maxGlobalSse = defaultMaxGlobalSse})
    : maxGlobal = _checkedMaxGlobalSse(maxGlobalSse);

  final int maxGlobal;
  final _clients = <String, Set<SseConnection>>{};
  int _total = 0;
  int _rejected = 0;
  int get active => _total;
  int get rejected => _rejected;
  bool _closed = false;

  static int _checkedMaxGlobalSse(int value) {
    if (value < 1 || value > maxConfigurableGlobalSse) {
      throw RangeError.range(
        value,
        1,
        maxConfigurableGlobalSse,
        'maxGlobalSse',
        '全局 SSE 上限必须在 1 到 $maxConfigurableGlobalSse 之间',
      );
    }
    return value;
  }

  SseConnection? acquire(
    String libraryId,
    HttpResponse response, {
    String? clientId,
  }) {
    if (_closed) return null;
    if (_total >= maxGlobal ||
        (_clients[libraryId]?.length ?? 0) >= _maxAccountSse) {
      _rejected++;
      return null;
    }
    late final SseConnection client;
    client = SseConnection(
      response,
      clientId: clientId,
      onClose: () {
        final group = _clients[libraryId];
        if (group != null && group.remove(client)) {
          _total--;
          if (group.isEmpty) _clients.remove(libraryId);
        }
      },
    );
    // 在首次异步写入前保留名额，避免并发握手突破上限。
    _clients.putIfAbsent(libraryId, () => {}).add(client);
    _total++;
    return client;
  }

  void notify(String libraryId, {String? sender}) {
    final clients = _clients[libraryId]?.toList();
    if (clients == null) return;
    // 旧客户端或重连期间标识重复时宁可多通知一次，也不能漏掉其他连接。
    final skip = sender == null
        ? null
        : clients.where((c) => c.clientId == sender).singleOrNull;
    for (final client in clients) {
      if (identical(client, skip)) continue;
      client.notify();
    }
  }

  Future<void> close() async {
    _closed = true;
    final all = [for (final group in _clients.values) ...group];
    await Future.wait(all.map((client) => client.close()));
  }
}

class SseConnection {
  SseConnection(this._response, {required this.onClose, this.clientId});

  final HttpResponse _response;
  final String? clientId;
  final void Function() onClose;
  final _done = Completer<void>();
  Socket? _socket;
  StreamSubscription<List<int>>? _incoming;
  Timer? _keepalive;
  Future<void>? _closing;
  bool _closed = false;
  bool _started = false;
  bool _writing = false;
  bool _updatePending = false;

  bool get isAlive => !_closed;
  Future<void> get done => _done.future;

  Future<void> start() async {
    try {
      // HTTP 状态行和响应头仍由 Dart 官方 API 写出。SSE 使用合法的
      // close-delimited 响应，接管 socket 仅为可靠监听真实 EOF／读取错误。
      _response.headers.chunkedTransferEncoding = false;
      _response.persistentConnection = false;
      final opening = _response.detachSocket();
      final socket = await opening.timeout(
        _writeTimeout,
        onTimeout: () {
          unawaited(
            opening.then<void>(
              (lateSocket) => lateSocket.destroy(),
              onError: (Object _, StackTrace _) {},
            ),
          );
          throw TimeoutException('SSE 建连超时');
        },
      );
      if (_closed) {
        socket.destroy();
        return;
      }
      _socket = socket;
      _incoming = socket.listen(
        (data) {
          if (data.isNotEmpty) unawaited(close());
        },
        onDone: () => unawaited(close()),
        onError: (Object _, StackTrace _) => unawaited(close()),
        cancelOnError: true,
      );
      unawaited(
        socket.done.then<void>(
          (_) => unawaited(close()),
          onError: (Object _, StackTrace _) => unawaited(close()),
        ),
      );
      _started = true;
      await _write(': connected\n\n');
    } catch (_) {
      await close();
    }
    if (_closed) return;
    _keepalive = Timer.periodic(_keepaliveInterval, (_) {
      if (!isAlive) {
        unawaited(close());
      } else if (!_writing && !_updatePending) {
        unawaited(_write(': keepalive\n\n'));
      }
    });
  }

  void notify() {
    if (!isAlive) {
      unawaited(close());
      return;
    }
    _updatePending = true;
    _drainUpdate();
  }

  void _drainUpdate() {
    if (_closed || !_started || _writing || !_updatePending) return;
    _updatePending = false;
    unawaited(_write(_updateFrame));
  }

  Future<void> _write(String frame) async {
    if (!isAlive) {
      await close();
      return;
    }
    _writing = true;
    try {
      final socket = _socket!;
      socket.add(utf8.encode(frame));
      await socket.flush().timeout(_writeTimeout);
    } catch (_) {
      await close();
    } finally {
      _writing = false;
      // 通知只是唤醒拉取，写入期间最多合并保留一个，不堆积慢连接队列。
      _drainUpdate();
    }
  }

  Future<void> close() => _closing ??= _close();

  Future<void> _close() async {
    _closed = true;
    _keepalive?.cancel();
    _keepalive = null;
    _updatePending = false;
    onClose();
    if (!_done.isCompleted) _done.complete();
    final socket = _socket;
    if (socket != null) {
      socket.destroy();
      try {
        await _incoming?.cancel();
      } catch (_) {}
      return;
    }
    try {
      await _response.close().timeout(_writeTimeout);
    } catch (_) {}
  }
}
