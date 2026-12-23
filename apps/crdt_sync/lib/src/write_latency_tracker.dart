/// 追踪 SQLite 写入耗时累计值与单分钟窗口分布（样本上限 2048，防止内存增长）。
class WriteLatencyTracker {
  static const _slowThresholdUs = 100 * 1000;
  static const _maxWindowSamples = 2048;

  int totalCount = 0;
  int totalUs = 0;
  int slowCount = 0;
  int windowCount = 0;
  int windowSlowCount = 0;
  int windowMaxUs = 0;
  final _samples = <int>[];
  int _cursor = 0;

  void record(int elapsedUs) {
    final value = elapsedUs < 0 ? 0 : elapsedUs;
    totalCount++;
    totalUs += value;
    windowCount++;
    if (value >= _slowThresholdUs) {
      slowCount++;
      windowSlowCount++;
    }
    if (value > windowMaxUs) windowMaxUs = value;
    if (_samples.length < _maxWindowSamples) {
      _samples.add(value);
    } else {
      _samples[_cursor] = value;
      _cursor = (_cursor + 1) % _maxWindowSamples;
    }
  }

  int get windowP95Us {
    if (_samples.isEmpty) return 0;
    final sorted = List<int>.of(_samples)..sort();
    return sorted[((sorted.length - 1) * 95) ~/ 100];
  }

  void resetWindow() {
    windowCount = 0;
    windowSlowCount = 0;
    windowMaxUs = 0;
    _samples.clear();
    _cursor = 0;
  }
}
