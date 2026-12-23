import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crdt_sync/src/sse_hub.dart';
import 'package:test/test.dart';

class _Headers implements HttpHeaders {
  @override
  bool chunkedTransferEncoding = true;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Socket implements Socket {
  final incoming = StreamController<Uint8List>();
  final completed = Completer<void>();
  Completer<void>? firstFlush;
  final frames = <String>[];
  int destroyCalls = 0;

  @override
  Future<void> get done => completed.future;

  @override
  void add(List<int> bytes) => frames.add(utf8.decode(bytes));

  @override
  Future<void> flush() => firstFlush?.future ?? Future.value();

  @override
  void destroy() {
    destroyCalls++;
    if (!completed.isCompleted) completed.complete();
    unawaited(incoming.close());
  }

  @override
  StreamSubscription<Uint8List> listen(
    void Function(Uint8List)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) => incoming.stream.listen(
    onData,
    onError: onError,
    onDone: onDone,
    cancelOnError: cancelOnError,
  );

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Response implements HttpResponse {
  final socket = _Socket();
  @override
  final headers = _Headers();
  @override
  bool persistentConnection = true;

  @override
  Future<Socket> detachSocket({bool writeHeaders = true}) async => socket;

  @override
  Future<void> close() async => socket.destroy();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('对端 EOF 或读取错误都只释放一次名额，不留下未处理 Future 错误', () async {
    for (final failed in [false, true]) {
      final response = _Response();
      var released = 0;
      final connection = SseConnection(response, onClose: () => released++);
      await connection.start();
      if (failed) {
        response.socket.incoming.addError(StateError('测试读取错误'));
      } else {
        unawaited(response.socket.incoming.close());
      }
      await connection.done.timeout(const Duration(seconds: 1));
      await Future.wait([connection.close(), connection.close()]);
      expect(released, 1);
      expect(response.socket.destroyCalls, 1);
    }
  });

  test('初始化写入期间的通知合并为一条，避免并发 flush 和无限排队', () async {
    final response = _Response();
    response.socket.firstFlush = Completer<void>();
    final connection = SseConnection(response, onClose: () {});
    final starting = connection.start();
    await Future<void>.delayed(Duration.zero);
    for (var i = 0; i < 100; i++) {
      connection.notify();
    }
    final gate = response.socket.firstFlush!;
    response.socket.firstFlush = null;
    gate.complete();
    await starting;
    await Future<void>.delayed(Duration.zero);
    expect(response.socket.frames, [
      ': connected\n\n',
      'event: update\ndata: 1\n\n',
    ]);
    await connection.close();
  });

  test('写入超时会终止慢连接并释放名额', () async {
    final response = _Response();
    response.socket.firstFlush = Completer<void>();
    var released = 0;
    final connection = SseConnection(response, onClose: () => released++);
    final elapsed = Stopwatch()..start();
    await connection.start().timeout(const Duration(seconds: 7));
    await connection.done;
    expect(elapsed.elapsedMilliseconds, greaterThanOrEqualTo(4500));
    expect(released, 1);
    expect(response.socket.destroyCalls, 1);
    expect(connection.isAlive, isFalse);
  });

  test('全局连接限制保持有效，其他账号的失效连接也能回收', () async {
    final hub = SseHub();
    final responses = <_Response>[];
    final connections = <SseConnection>[];
    try {
      for (var i = 0; i < 512; i++) {
        final response = _Response();
        responses.add(response);
        final connection = hub.acquire('library-$i', response);
        expect(connection, isNotNull);
        connections.add(connection!);
      }
      expect(hub.acquire('next-library', _Response()), isNull);
      await connections.first.close();
      expect(hub.acquire('next-library', _Response()), isNotNull);
      expect(hub.acquire('another-library', _Response()), isNull);
    } finally {
      await hub.close();
    }
  });

  test('全局 SSE 上限可配置，超限拒绝计数且非法配置抛错', () async {
    expect(() => SseHub(maxGlobalSse: 0), throwsRangeError);
    expect(() => SseHub(maxGlobalSse: -5), throwsRangeError);
    expect(
      () => SseHub(maxGlobalSse: maxConfigurableGlobalSse + 1),
      throwsRangeError,
    );

    final hub = SseHub(maxGlobalSse: 3);
    final connections = <SseConnection>[];
    try {
      expect(hub.maxGlobal, 3);
      expect(hub.rejected, 0);
      for (var i = 0; i < 3; i++) {
        final connection = hub.acquire('library-$i', _Response());
        expect(connection, isNotNull);
        connections.add(connection!);
      }
      expect(hub.acquire('library-overflow', _Response()), isNull);
      expect(hub.rejected, 1);
      await connections.removeLast().close();
      final replacement = hub.acquire('library-replacement', _Response());
      expect(replacement, isNotNull);
      connections.add(replacement!);
      expect(hub.active, 3);
    } finally {
      await hub.close();
    }
  });

  test('单账号 16 条限制被触发时同样累加拒绝计数', () async {
    final hub = SseHub(maxGlobalSse: 32);
    try {
      for (var i = 0; i < 16; i++) {
        expect(hub.acquire('same-account', _Response()), isNotNull);
      }
      expect(hub.acquire('same-account', _Response()), isNull);
      expect(hub.rejected, 1);
    } finally {
      await hub.close();
    }
  });
}
