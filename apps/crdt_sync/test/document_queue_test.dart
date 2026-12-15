import 'dart:async';

import 'package:crdt_sync/src/document_queue.dart';
import 'package:test/test.dart';

void main() {
  test('单库满载时拒绝新任务，不影响其他库，完成后可重试', () async {
    final queue = DocumentQueue(maxPerDocument: 2);
    final gate = Completer<void>();
    final first = queue.run('a', () => gate.future);
    final second = queue.run('a', () async => 2);
    await expectLater(queue.run('a', () async => 3), throwsA(isA<SyncBusy>()));
    expect(await queue.run('b', () async => 1), 1);
    gate.complete();
    await first;
    expect(await second, 2);
    expect(await queue.run('a', () async => 3), 3);
    expect(queue.length, 0);
  });

  test('失败不阻塞同库后继，不同库并行；仅最后一个任务回收队列', () async {
    final queue = DocumentQueue();
    final gate = Completer<void>();
    final order = <int>[];
    final first = queue.run<void>('a', () async {
      order.add(1);
      throw StateError('failed');
    });
    final second = queue.run<void>('a', () async {
      order.add(2);
      await gate.future;
    });
    await expectLater(first, throwsStateError);
    await Future.wait([
      for (var i = 0; i < 1000; i++) queue.run('$i', () async => i),
    ]);
    expect(queue.length, 1);
    final third = queue.run('a', () async => order.add(3));
    await Future<void>.delayed(Duration.zero);
    expect(order, [1, 2]);
    gate.complete();
    await Future.wait([second, third]);
    expect(order, [1, 2, 3]);
    expect(queue.length, 0);
  });
}
