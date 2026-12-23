"""监控时序历史维护（24 小时 1 分钟原样 + 7 天 5 分钟降采样）。"""

_ROLLUP_MAX_FIELDS = (
    'cpuTotal',
    'memUsedPercent',
    'swapUsedPercent',
    'diskUsedPercent',
    'inodeUsedPercent',
    'dbWriteP95Ms',
    'dbWriteMaxMs',
    'sseActive',
    'sseRatio',
)
_ROLLUP_INT_FIELDS = {
    'ts',
    'memUsedBytes',
    'memAvailableBytes',
    'memCachedBytes',
    'swapUsedBytes',
    'diskUsedBytes',
    'tcpEstablished',
    'tcpTimeWait',
    'tcpCloseWait',
    'tcpListen',
    'sysFdAllocated',
    'sysFdMax',
    'apiRssBytes',
    'crdtRssBytes',
    'caddyRssBytes',
    'apiFdCount',
    'crdtFdCount',
    'caddyFdCount',
    'libraryDbBytes',
    'libraryWalBytes',
    'accountDbBytes',
    'accountWalBytes',
    'http1mTotal',
    'http1m429',
    'http1m502',
    'http1m5xx',
    'sseActive',
    'sseMaxGlobal',
    'dbWriteCount',
    'dbWriteSlowCount',
}


def build_history_point(now, telemetry, services, storage, caddy_log, crdt_metrics):
    cpu = telemetry['cpu']
    mem = telemetry['memory']
    disk_io = telemetry['diskIo']
    net = telemetry['network']
    tcp = telemetry['tcp']
    sys_fd = telemetry['systemFd']
    recent_1m = caddy_log.get('recent1m') or {}
    api_svc = services.get('lateron.service') or {}
    crdt_svc = services.get('lateron-crdt.service') or {}
    caddy_svc = services.get('caddy.service') or {}
    return {
        'ts': int(now),
        'cpuTotal': float(cpu.get('totalPercent', 0.0)),
        'cpuUser': float(cpu.get('userPercent', 0.0)),
        'cpuSystem': float(cpu.get('systemPercent', 0.0)),
        'cpuIowait': float(cpu.get('iowaitPercent', 0.0)),
        'cpuSteal': float(cpu.get('stealPercent', 0.0)),
        'load1': float(cpu.get('load1', 0.0)),
        'load5': float(cpu.get('load5', 0.0)),
        'load15': float(cpu.get('load15', 0.0)),
        'memUsedBytes': int(mem.get('usedBytes', 0)),
        'memAvailableBytes': int(mem.get('availableBytes', 0)),
        'memCachedBytes': int(mem.get('buffersBytes', 0)) + int(mem.get('cachedBytes', 0)),
        'memUsedPercent': float(mem.get('usedPercent', 0.0)),
        'swapUsedBytes': int(mem.get('swapUsedBytes', 0)),
        'swapUsedPercent': float(mem.get('swapUsedPercent', 0.0)),
        'diskUsedBytes': int(storage.get('diskUsedBytes', 0)),
        'diskUsedPercent': float(storage.get('diskUsedPercent', 0.0)),
        'inodeUsedPercent': float(storage.get('inodeUsedPercent', 0.0)),
        'diskReadBps': float(disk_io.get('readBytesPerSec', 0.0)),
        'diskWriteBps': float(disk_io.get('writeBytesPerSec', 0.0)),
        'diskReadIops': float(disk_io.get('readIops', 0.0)),
        'diskWriteIops': float(disk_io.get('writeIops', 0.0)),
        'netRxBps': float(net.get('rxBytesPerSec', 0.0)),
        'netTxBps': float(net.get('txBytesPerSec', 0.0)),
        'tcpEstablished': int(tcp.get('established', 0)),
        'tcpTimeWait': int(tcp.get('timeWait', 0)),
        'tcpCloseWait': int(tcp.get('closeWait', 0)),
        'tcpListen': int(tcp.get('listen', 0)),
        'sysFdAllocated': int(sys_fd.get('allocated', 0)),
        'sysFdMax': int(sys_fd.get('max', 0)),
        'apiRssBytes': int(api_svc.get('rssBytes') or 0),
        'crdtRssBytes': int(crdt_svc.get('rssBytes') or 0),
        'caddyRssBytes': int(caddy_svc.get('rssBytes') or 0),
        'apiCpuPercent': float(api_svc.get('cpuPercent') or 0.0),
        'crdtCpuPercent': float(crdt_svc.get('cpuPercent') or 0.0),
        'caddyCpuPercent': float(caddy_svc.get('cpuPercent') or 0.0),
        'apiFdCount': int(api_svc.get('fdCount') or 0),
        'crdtFdCount': int(crdt_svc.get('fdCount') or 0),
        'caddyFdCount': int(caddy_svc.get('fdCount') or 0),
        'libraryDbBytes': int(storage.get('libraryDbBytes', 0)),
        'libraryWalBytes': int(storage.get('libraryWalBytes', 0)),
        'accountDbBytes': int(storage.get('accountDbBytes', 0)),
        'accountWalBytes': int(storage.get('accountWalBytes', 0)),
        'http1mTotal': int(recent_1m.get('total', 0)),
        'http1m429': int(recent_1m.get('status429', 0)),
        'http1m502': int(recent_1m.get('status502', 0)),
        'http1m5xx': int(recent_1m.get('status5xx', 0)),
        'sseActive': int(crdt_metrics.get('sseActive', 0)),
        'sseMaxGlobal': int(crdt_metrics.get('sseMaxGlobal', 0)),
        'sseRatio': float(crdt_metrics.get('sseRatio', 0.0)),
        'dbWriteCount': int(crdt_metrics.get('dbWriteWindowCount', 0)),
        'dbWriteSlowCount': int(crdt_metrics.get('dbWriteWindowSlowCount', 0)),
        'dbWriteP95Ms': float(crdt_metrics.get('dbWriteWindowP95Ms', 0.0)),
        'dbWriteMaxMs': float(crdt_metrics.get('dbWriteWindowMaxMs', 0.0)),
    }


def _merge_rollup_bucket(bucket, point):
    n = int(bucket.get('_n', 1))
    next_n = n + 1
    merged = {'ts': bucket['ts'], '_n': next_n}
    for key, val in point.items():
        if key == 'ts':
            continue
        prev_val = bucket.get(key, 0)
        if key in _ROLLUP_MAX_FIELDS:
            cur_v = max(prev_val, val)
        else:
            cur_v = (prev_val * n + val) / float(next_n)
        if key in _ROLLUP_INT_FIELDS:
            merged[key] = int(round(cur_v))
        else:
            merged[key] = round(float(cur_v), 2)
    return merged


def update_metrics_history(existing, host_info, latest_snapshot, point, now):
    """维护 24 小时 1 分钟原样序列（raw1m）与 7 天 5 分钟降采样序列（rollup5m）。"""
    raw_list = existing.get('raw1m') if isinstance(existing, dict) else []
    if not isinstance(raw_list, list):
        raw_list = []
    rollup_list = existing.get('rollup5m') if isinstance(existing, dict) else []
    if not isinstance(rollup_list, list):
        rollup_list = []

    cutoff_24h = int(now) - 24 * 3600
    raw_filtered = [
        item for item in raw_list
        if isinstance(item, dict) and int(item.get('ts', 0)) >= cutoff_24h
    ]
    raw_filtered.append(point)
    if len(raw_filtered) > 1500:
        raw_filtered = raw_filtered[-1500:]

    cutoff_7d = int(now) - 7 * 86400
    rollup_filtered = [
        item for item in rollup_list
        if isinstance(item, dict) and int(item.get('ts', 0)) >= cutoff_7d
    ]
    bucket_ts = (int(point['ts']) // 300) * 300
    if rollup_filtered and int(rollup_filtered[-1].get('ts', 0)) == bucket_ts:
        rollup_filtered[-1] = _merge_rollup_bucket(rollup_filtered[-1], point)
    else:
        rollup_filtered.append({**point, 'ts': bucket_ts, '_n': 1})
    if len(rollup_filtered) > 2100:
        rollup_filtered = rollup_filtered[-2100:]

    return {
        'version': 1,
        'updatedAt': int(now),
        'host': host_info,
        'latest': latest_snapshot,
        'raw1m': raw_filtered,
        'rollup5m': rollup_filtered,
    }
