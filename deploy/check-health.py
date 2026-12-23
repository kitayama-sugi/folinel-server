#!/usr/bin/env python3
"""Folinel 单机轻量健康监控与告警脚本（仅只读采集，不接触业务内容或凭据）。

覆盖维度：
1. Caddy 结构化 JSON 访问日志中的 429 / 502 / 5xx 统计（近 N 分钟窗口）
2. crdt_sync 分钟级 crdt_metrics 日志中的 SSE 容量、429 拒绝增量与 SQLite 写延迟
3. Caddy / API / CRDT 服务运行状态及 Caddy RSS 内存告警（600 / 850 MiB）
4. 数据盘使用率（75% / 85%）与 SQLite 主库 / -wal 体积监控
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
import alert_dispatch  # noqa: E402

MIB = 1024 * 1024
GIB = 1024 * 1024 * 1024
SEVERITY_ORDER = {'ok': 0, 'warn': 1, 'crit': 2}

DEFAULT_THRESHOLDS = {
    'window_seconds': 300,
    'http_502_warn': 1,
    'http_502_crit': 5,
    'http_429_warn': 5,
    'http_429_crit': 50,
    'sse_ratio_warn': 0.80,
    'sse_ratio_crit': 0.90,
    'db_write_p95_warn_ms': 100.0,
    'db_write_p95_crit_ms': 500.0,
    'db_write_max_warn_ms': 500.0,
    'db_write_max_crit_ms': 1500.0,
    'db_write_slow_warn': 3,
    'db_write_slow_crit': 20,
    'caddy_rss_warn_mib': 600.0,
    'caddy_rss_crit_mib': 850.0,
    'disk_warn_percent': 75.0,
    'disk_crit_percent': 85.0,
    'wal_warn_mib': 256.0,
    'wal_crit_mib': 1024.0,
    'library_db_warn_gib': 20.0,
    'library_db_crit_gib': 50.0,
    'cooldown_seconds': 1800,
}

# 读取 Caddy 访问日志时最多回看末尾 16 MiB，避免突发流量下监控脚本自身占过多内存。
MAX_LOG_SCAN_BYTES = 16 * MIB


def _add_alert(alerts, level, code, message, value=None, threshold=None):
    item = {'level': level, 'code': code, 'message': message}
    if value is not None:
        item['value'] = value
    if threshold is not None:
        item['threshold'] = threshold
    alerts.append(item)


def _threshold_level(value, warn, crit):
    if value >= crit:
        return 'crit'
    if value >= warn:
        return 'warn'
    return 'ok'

def read_caddy_log_window(log_path, window_seconds, now=None, max_bytes=MAX_LOG_SCAN_BYTES):
    """统计窗口内 Caddy JSON 访问日志状态码，容忍日志缺失、轮转或残缺行。"""
    now = time.time() if now is None else now
    cutoff = now - window_seconds
    cutoff_1m = now - 60
    recent_1m = {
        'total': 0,
        'status429': 0,
        'status502': 0,
        'status503': 0,
        'status5xx': 0,
    }
    result = {
        'present': False,
        'total': 0,
        'status429': 0,
        'status502': 0,
        'status503': 0,
        'status5xx': 0,
        'parseErrors': 0,
        'recent1m': recent_1m,
    }
    path = Path(log_path)
    if not path.is_file():
        return result
    result['present'] = True
    try:
        size = path.stat().st_size
        with path.open('rb') as handle:
            if size > max_bytes:
                handle.seek(size - max_bytes)
                handle.readline()  # 丢弃截断的首行
            for raw in handle:
                line = raw.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    result['parseErrors'] += 1
                    continue
                if not isinstance(entry, dict):
                    continue
                ts = entry.get('ts')
                if not isinstance(ts, (int, float)) or ts < cutoff:
                    continue
                status = entry.get('status')
                if not isinstance(status, int):
                    continue
                result['total'] += 1
                if status == 429:
                    result['status429'] += 1
                elif status == 502:
                    result['status502'] += 1
                elif status == 503:
                    result['status503'] += 1
                if 500 <= status <= 599:
                    result['status5xx'] += 1
                if ts >= cutoff_1m:
                    recent_1m['total'] += 1
                    if status == 429:
                        recent_1m['status429'] += 1
                    elif status == 502:
                        recent_1m['status502'] += 1
                    elif status == 503:
                        recent_1m['status503'] += 1
                    if 500 <= status <= 599:
                        recent_1m['status5xx'] += 1
    except OSError:
        result['present'] = False
    return result

def parse_crdt_metrics_lines(lines):
    """解析 journalctl 输出中的 crdt_metrics JSON 行并聚合窗口统计。"""
    samples = []
    for raw in lines:
        text = raw.strip()
        if not text:
            continue
        start = text.find('{')
        if start < 0:
            continue
        try:
            payload = json.loads(text[start:])
        except ValueError:
            continue
        if isinstance(payload, dict) and payload.get('event') == 'crdt_metrics':
            samples.append(payload)

    if not samples:
        return {'samples': 0}

    latest = samples[-1]
    first = samples[0]

    def counter_delta(key):
        if len(samples) == 1:
            return 0
        # 进程重启后累计计数归零，逐段累加非负增量。
        delta = 0
        prev = first.get(key, 0)
        for item in samples[1:]:
            cur = item.get(key, 0)
            if isinstance(cur, int) and isinstance(prev, int):
                delta += cur - prev if cur >= prev else cur
            prev = cur
        return delta

    window_p95_us = max(
        (int(item.get('dbWriteWindowP95Us', 0)) for item in samples),
        default=0,
    )
    window_max_us = max(
        (int(item.get('dbWriteWindowMaxUs', 0)) for item in samples),
        default=0,
    )
    window_slow_total = sum(
        int(item.get('dbWriteWindowSlowCount', 0)) for item in samples
    )
    window_writes_total = sum(
        int(item.get('dbWriteWindowCount', 0)) for item in samples
    )
    sse_active = int(latest.get('sseActive', 0))
    sse_max = int(latest.get('sseMaxGlobal', 512))
    return {
        'samples': len(samples),
        'sseActive': sse_active,
        'sseMaxGlobal': sse_max,
        'sseRatio': round(sse_active / sse_max, 4) if sse_max > 0 else 0.0,
        'sseRejectedDelta': counter_delta('sseRejected'),
        'syncBusyDelta': counter_delta('syncBusy'),
        'dbWriteWindowCount': window_writes_total,
        'dbWriteWindowSlowCount': window_slow_total,
        'dbWriteWindowP95Ms': round(window_p95_us / 1000.0, 2),
        'dbWriteWindowMaxMs': round(window_max_us / 1000.0, 2),
        'rssBytes': int(latest.get('rssBytes', 0)),
    }


def read_crdt_metrics_journal(unit, window_seconds):
    cmd = [
        'journalctl', '-u', unit,
        '--since', f'-{int(window_seconds)}s',
        '-g', 'crdt_metrics',
        '-o', 'cat', '--no-pager',
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return {'samples': 0, 'journalError': True}
    return parse_crdt_metrics_lines(proc.stdout.splitlines())


def read_proc_rss_bytes(pid):
    try:
        for line in Path(f'/proc/{int(pid)}/status').read_text().splitlines():
            if line.startswith('VmRSS:'):
                parts = line.split()
                if len(parts) >= 2:
                    return int(parts[1]) * 1024
    except (OSError, ValueError):
        pass
    return None


def read_proc_details(pid):
    """只读采集单个进程的 RSS、线程数、打开 FD 数与累计 CPU ticks。"""
    rss = None
    threads = None
    fd_count = None
    cpu_ticks = None
    pid_int = int(pid)
    try:
        for line in Path(f'/proc/{pid_int}/status').read_text().splitlines():
            if line.startswith('VmRSS:'):
                parts = line.split()
                if len(parts) >= 2:
                    rss = int(parts[1]) * 1024
            elif line.startswith('Threads:'):
                parts = line.split()
                if len(parts) >= 2:
                    threads = int(parts[1])
    except (OSError, ValueError):
        pass
    try:
        fd_count = len(os.listdir(f'/proc/{pid_int}/fd'))
    except OSError:
        pass
    try:
        stat_text = Path(f'/proc/{pid_int}/stat').read_text()
        rparen = stat_text.rfind(')')
        if rparen >= 0:
            rest = stat_text[rparen + 2 :].split()
            # 字段 14 (utime) 与 15 (stime)，在 ')' 后索引为 11 和 12
            if len(rest) > 12:
                cpu_ticks = int(rest[11]) + int(rest[12])
    except (OSError, ValueError):
        pass
    return {
        'rssBytes': rss,
        'threads': threads,
        'fdCount': fd_count,
        'cpuTicks': cpu_ticks,
    }


def inspect_unit(unit):
    cmd = [
        'systemctl', 'show', unit,
        '-p', 'ActiveState', '-p', 'MainPID', '-p', 'MemoryCurrent',
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return {
            'unit': unit,
            'activeState': 'unknown',
            'mainPid': 0,
            'rssBytes': None,
            'threads': None,
            'fdCount': None,
            'cpuTicks': None,
            'cpuPercent': 0.0,
        }
    props = dict(
        line.split('=', 1) for line in proc.stdout.splitlines() if '=' in line
    )
    active = props.get('ActiveState', 'unknown')
    pid = int(props.get('MainPID', '0') or '0')
    details = read_proc_details(pid) if pid > 0 else {
        'rssBytes': None, 'threads': None, 'fdCount': None, 'cpuTicks': None,
    }
    rss = details['rssBytes']
    if rss is None:
        mem = props.get('MemoryCurrent', '')
        if mem.isdigit():
            rss = int(mem)
    return {
        'unit': unit,
        'activeState': active,
        'mainPid': pid,
        'rssBytes': rss,
        'threads': details['threads'],
        'fdCount': details['fdCount'],
        'cpuTicks': details['cpuTicks'],
        'cpuPercent': 0.0,
    }


def inspect_storage(data_dir, library_db, account_db):
    def file_size(path):
        try:
            return Path(path).stat().st_size
        except OSError:
            return 0

    usage_target = Path(data_dir)
    if not usage_target.exists():
        usage_target = Path('/')
    usage = shutil.disk_usage(usage_target)
    used_percent = round(usage.used * 100.0 / usage.total, 2) if usage.total else 0.0
    inode_total = 0
    inode_used = 0
    inode_percent = 0.0
    try:
        vfs = os.statvfs(usage_target)
        inode_total = int(vfs.f_files)
        inode_free = int(vfs.f_ffree)
        inode_used = max(0, inode_total - inode_free)
        inode_percent = round(inode_used * 100.0 / inode_total, 2) if inode_total else 0.0
    except OSError:
        pass
    return {
        'diskPath': str(usage_target),
        'diskTotalBytes': usage.total,
        'diskUsedBytes': usage.used,
        'diskFreeBytes': usage.free,
        'diskUsedPercent': used_percent,
        'inodeTotal': inode_total,
        'inodeUsed': inode_used,
        'inodeUsedPercent': inode_percent,
        'libraryDbBytes': file_size(library_db),
        'libraryWalBytes': file_size(f'{library_db}-wal'),
        'libraryShmBytes': file_size(f'{library_db}-shm'),
        'accountDbBytes': file_size(account_db),
        'accountWalBytes': file_size(f'{account_db}-wal'),
    }


def parse_proc_stat_cpu(text):
    """解析 /proc/stat 首行汇总 CPU jiffies。"""
    for line in text.splitlines():
        if line.startswith('cpu '):
            parts = line.split()[1:]
            vals = [int(x) for x in parts[:8]]
            while len(vals) < 8:
                vals.append(0)
            return {
                'user': vals[0],
                'nice': vals[1],
                'system': vals[2],
                'idle': vals[3],
                'iowait': vals[4],
                'irq': vals[5],
                'softirq': vals[6],
                'steal': vals[7],
            }
    return None


def compute_cpu_percentages(prev, cur):
    """基于两次 /proc/stat 快照计算 CPU 各分量百分比（0-100%）。"""
    if not prev or not cur:
        return {
            'totalPercent': 0.0,
            'userPercent': 0.0,
            'systemPercent': 0.0,
            'iowaitPercent': 0.0,
            'stealPercent': 0.0,
        }
    keys = ('user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal')
    deltas = {k: max(0, int(cur.get(k, 0)) - int(prev.get(k, 0))) for k in keys}
    total = sum(deltas.values())
    if total <= 0:
        return {
            'totalPercent': 0.0,
            'userPercent': 0.0,
            'systemPercent': 0.0,
            'iowaitPercent': 0.0,
            'stealPercent': 0.0,
        }
    user = deltas['user'] + deltas['nice']
    system = deltas['system'] + deltas['irq'] + deltas['softirq']
    iowait = deltas['iowait']
    steal = deltas['steal']
    busy = max(0, total - deltas['idle'] - iowait)
    return {
        'totalPercent': round(busy * 100.0 / total, 2),
        'userPercent': round(user * 100.0 / total, 2),
        'systemPercent': round(system * 100.0 / total, 2),
        'iowaitPercent': round(iowait * 100.0 / total, 2),
        'stealPercent': round(steal * 100.0 / total, 2),
    }


def parse_proc_meminfo(text):
    """解析 /proc/meminfo 物理内存与 Swap 指标。"""
    kv = {}
    for line in text.splitlines():
        if ':' not in line:
            continue
        key, raw = line.split(':', 1)
        parts = raw.strip().split()
        if not parts:
            continue
        try:
            val = int(parts[0])
        except ValueError:
            continue
        unit = parts[1].lower() if len(parts) > 1 else ''
        kv[key] = val * 1024 if unit == 'kb' else val
    total = kv.get('MemTotal', 0)
    available = kv.get('MemAvailable', kv.get('MemFree', 0))
    used = max(0, total - available)
    buffers = kv.get('Buffers', 0)
    cached = kv.get('Cached', 0) + kv.get('SReclaimable', 0)
    swap_total = kv.get('SwapTotal', 0)
    swap_free = kv.get('SwapFree', 0)
    swap_used = max(0, swap_total - swap_free)
    return {
        'totalBytes': total,
        'availableBytes': available,
        'usedBytes': used,
        'usedPercent': round(used * 100.0 / total, 2) if total > 0 else 0.0,
        'buffersBytes': buffers,
        'cachedBytes': cached,
        'swapTotalBytes': swap_total,
        'swapUsedBytes': swap_used,
        'swapUsedPercent': round(swap_used * 100.0 / swap_total, 2) if swap_total > 0 else 0.0,
    }


_DISK_SKIP_PREFIXES = ('loop', 'ram', 'zram', 'sr', 'fd', 'dm-', 'md')
_DISK_PART_RE = re.compile(r'^(?:sd|vd|hd|xvd)[a-z]+\d+$|^nvme\d+n\d+p\d+$|^mmcblk\d+p\d+$')


def parse_proc_diskstats(text):
    """解析 /proc/diskstats 聚合整块物理磁盘读写计数（避免分区重复计入）。"""
    entries = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 14:
            continue
        name = parts[2]
        if any(name.startswith(p) for p in _DISK_SKIP_PREFIXES):
            continue
        try:
            entries[name] = {
                'readsCompleted': int(parts[3]),
                'sectorsRead': int(parts[5]),
                'writesCompleted': int(parts[7]),
                'sectorsWritten': int(parts[9]),
            }
        except ValueError:
            continue
    totals = {
        'readsCompleted': 0,
        'writesCompleted': 0,
        'sectorsRead': 0,
        'sectorsWritten': 0,
    }
    for name, item in entries.items():
        if _DISK_PART_RE.match(name):
            # 如果父整盘也在 diskstats 中则跳过分区，防止双倍统计
            parent = re.sub(r'p?\d+$', '', name)
            if parent in entries:
                continue
        for key in totals:
            totals[key] += item[key]
    return totals


def compute_disk_io_rates(prev, cur, dt):
    if not prev or not cur or dt <= 0:
        return {
            'readBytesPerSec': 0.0,
            'writeBytesPerSec': 0.0,
            'readIops': 0.0,
            'writeIops': 0.0,
        }
    d_r_sec = max(0, int(cur.get('sectorsRead', 0)) - int(prev.get('sectorsRead', 0)))
    d_w_sec = max(0, int(cur.get('sectorsWritten', 0)) - int(prev.get('sectorsWritten', 0)))
    d_r_io = max(0, int(cur.get('readsCompleted', 0)) - int(prev.get('readsCompleted', 0)))
    d_w_io = max(0, int(cur.get('writesCompleted', 0)) - int(prev.get('writesCompleted', 0)))
    return {
        'readBytesPerSec': round(d_r_sec * 512.0 / dt, 2),
        'writeBytesPerSec': round(d_w_sec * 512.0 / dt, 2),
        'readIops': round(d_r_io / dt, 2),
        'writeIops': round(d_w_io / dt, 2),
    }


def parse_proc_net_dev(text):
    """解析 /proc/net/dev 汇总全部非 lo 网卡收发字节与包数。"""
    totals = {'rxBytes': 0, 'txBytes': 0, 'rxPackets': 0, 'txPackets': 0}
    for line in text.splitlines()[2:]:
        if ':' not in line:
            continue
        iface, rest = line.split(':', 1)
        iface = iface.strip()
        if not iface or iface == 'lo':
            continue
        parts = rest.split()
        if len(parts) < 10:
            continue
        try:
            totals['rxBytes'] += int(parts[0])
            totals['rxPackets'] += int(parts[1])
            totals['txBytes'] += int(parts[8])
            totals['txPackets'] += int(parts[9])
        except ValueError:
            continue
    return totals


def compute_net_rates(prev, cur, dt):
    if not prev or not cur or dt <= 0:
        return {
            'rxBytesPerSec': 0.0,
            'txBytesPerSec': 0.0,
            'rxPacketsPerSec': 0.0,
            'txPacketsPerSec': 0.0,
        }
    d_rx = max(0, int(cur.get('rxBytes', 0)) - int(prev.get('rxBytes', 0)))
    d_tx = max(0, int(cur.get('txBytes', 0)) - int(prev.get('txBytes', 0)))
    d_rxp = max(0, int(cur.get('rxPackets', 0)) - int(prev.get('rxPackets', 0)))
    d_txp = max(0, int(cur.get('txPackets', 0)) - int(prev.get('txPackets', 0)))
    return {
        'rxBytesPerSec': round(d_rx / dt, 2),
        'txBytesPerSec': round(d_tx / dt, 2),
        'rxPacketsPerSec': round(d_rxp / dt, 2),
        'txPacketsPerSec': round(d_txp / dt, 2),
    }


def parse_proc_net_tcp(texts):
    """解析 /proc/net/tcp 与 /proc/net/tcp6 统计 TCP 连接状态分布。"""
    counts = {
        'established': 0,
        'timeWait': 0,
        'listen': 0,
        'closeWait': 0,
        'total': 0,
    }
    state_map = {
        '01': 'established',
        '06': 'timeWait',
        '08': 'closeWait',
        '0A': 'listen',
    }
    for text in texts:
        for line in text.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 4:
                continue
            counts['total'] += 1
            key = state_map.get(parts[3].upper())
            if key:
                counts[key] += 1
    return counts


def read_system_fd_info():
    try:
        parts = Path('/proc/sys/fs/file-nr').read_text().split()
        if len(parts) >= 3:
            return {'allocated': int(parts[0]), 'max': int(parts[2])}
    except (OSError, ValueError):
        pass
    return {'allocated': 0, 'max': 0}


def collect_system_telemetry(services, prev_counters, now):
    """只读采集主机 CPU/负载/内存/Swap/磁盘IO/网络IO/TCP/FD 与进程 CPU%。"""
    # 1. CPU & Load
    cur_cpu = None
    try:
        cur_cpu = parse_proc_stat_cpu(Path('/proc/stat').read_text())
    except OSError:
        cur_cpu = None

    prev_ts = float(prev_counters.get('ts', 0.0)) if isinstance(prev_counters, dict) else 0.0
    dt = now - prev_ts if prev_ts > 0 and now > prev_ts else 0.0
    prev_cpu = prev_counters.get('cpu') if isinstance(prev_counters, dict) else None
    if prev_cpu is None and cur_cpu is not None:
        # 首次采样没有前值，短暂停 200ms 取瞬时 CPU 占比
        time.sleep(0.2)
        try:
            cur_cpu_2 = parse_proc_stat_cpu(Path('/proc/stat').read_text())
        except OSError:
            cur_cpu_2 = None
        cpu_pct = compute_cpu_percentages(cur_cpu, cur_cpu_2)
        if cur_cpu_2 is not None:
            cur_cpu = cur_cpu_2
    else:
        cpu_pct = compute_cpu_percentages(prev_cpu, cur_cpu)

    try:
        l1, l5, l15 = os.getloadavg()
    except OSError:
        l1 = l5 = l15 = 0.0
    cpu_info = {
        **cpu_pct,
        'load1': round(l1, 2),
        'load5': round(l5, 2),
        'load15': round(l15, 2),
    }

    # 2. Memory & Swap
    try:
        memory = parse_proc_meminfo(Path('/proc/meminfo').read_text())
    except OSError:
        memory = parse_proc_meminfo('')

    # 3. Disk I/O
    try:
        cur_disk = parse_proc_diskstats(Path('/proc/diskstats').read_text())
    except OSError:
        cur_disk = None
    disk_io = compute_disk_io_rates(
        prev_counters.get('disk') if isinstance(prev_counters, dict) else None,
        cur_disk,
        dt,
    )

    # 4. Network I/O & TCP states & System FD
    try:
        cur_net = parse_proc_net_dev(Path('/proc/net/dev').read_text())
    except OSError:
        cur_net = None
    net_io = compute_net_rates(
        prev_counters.get('net') if isinstance(prev_counters, dict) else None,
        cur_net,
        dt,
    )

    tcp_texts = []
    for tcp_path in ('/proc/net/tcp', '/proc/net/tcp6'):
        try:
            tcp_texts.append(Path(tcp_path).read_text())
        except OSError:
            pass
    tcp_info = parse_proc_net_tcp(tcp_texts)
    sys_fd = read_system_fd_info()

    # 5. Per-service CPU% (normalized to total host CPU 0-100%)
    clk_tck = os.sysconf('SC_CLK_TCK') if hasattr(os, 'sysconf') else 100
    cpu_cores = max(1, os.cpu_count() or 1)
    prev_procs = prev_counters.get('procs') if isinstance(prev_counters, dict) else {}
    if not isinstance(prev_procs, dict):
        prev_procs = {}
    next_procs = {}
    for unit, info in services.items():
        pid = info.get('mainPid') or 0
        ticks = info.get('cpuTicks')
        cpu_percent = 0.0
        if pid > 0 and isinstance(ticks, int):
            next_procs[unit] = {'pid': pid, 'ticks': ticks}
            prev_item = prev_procs.get(unit)
            if (
                isinstance(prev_item, dict)
                and prev_item.get('pid') == pid
                and isinstance(prev_item.get('ticks'), int)
                and dt > 0
            ):
                d_ticks = max(0, ticks - prev_item['ticks'])
                cpu_percent = round(
                    min(100.0, (d_ticks / float(clk_tck)) * 100.0 / (dt * cpu_cores)),
                    2,
                )
        info['cpuPercent'] = cpu_percent

    # 6. Host metadata
    uptime_sec = 0
    try:
        uptime_sec = int(float(Path('/proc/uptime').read_text().split()[0]))
    except (OSError, ValueError, IndexError):
        pass
    try:
        kernel = os.uname().release
    except AttributeError:
        kernel = ''
    host = {
        'hostname': socket.gethostname(),
        'kernel': kernel,
        'cpuCores': cpu_cores,
        'uptimeSeconds': uptime_sec,
        'memTotalBytes': memory['totalBytes'],
        'swapTotalBytes': memory['swapTotalBytes'],
    }

    next_counters = {
        'ts': now,
        'cpu': cur_cpu,
        'disk': cur_disk,
        'net': cur_net,
        'procs': next_procs,
    }
    return {
        'host': host,
        'cpu': cpu_info,
        'memory': memory,
        'diskIo': disk_io,
        'network': net_io,
        'tcp': tcp_info,
        'systemFd': sys_fd,
    }, next_counters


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
    api_svc = services.get('folinel.service') or {}
    crdt_svc = services.get('folinel-crdt.service') or {}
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
def evaluate_health(caddy_log, crdt_metrics, services, storage, thresholds=None):
    """纯函数评估所有监控指标，便于独立单元测试。"""
    cfg = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    alerts = []

    # 1. 服务存活与 Caddy RSS 内存
    for name in ('caddy.service', 'folinel.service', 'folinel-crdt.service'):
        svc = services.get(name)
        if not svc:
            continue
        if svc.get('activeState') != 'active':
            _add_alert(
                alerts, 'crit', 'service_inactive',
                f'服务未处于运行状态：{name} ({svc.get("activeState")})',
                value=svc.get('activeState'), threshold='active',
            )

    caddy_svc = services.get('caddy.service') or {}
    caddy_rss = caddy_svc.get('rssBytes')
    if isinstance(caddy_rss, int) and caddy_rss > 0:
        caddy_rss_mib = round(caddy_rss / MIB, 2)
        level = _threshold_level(
            caddy_rss_mib, cfg['caddy_rss_warn_mib'], cfg['caddy_rss_crit_mib']
        )
        if level != 'ok':
            _add_alert(
                alerts, level, 'caddy_high_rss',
                f'Caddy RSS 内存偏高：{caddy_rss_mib} MiB',
                value=caddy_rss_mib,
                threshold=cfg[f'caddy_rss_{level}_mib'],
            )

    # 2. HTTP 502 / 429 监控（Caddy 访问日志 + crdt_metrics 429 拒绝增量）
    s502 = int(caddy_log.get('status502', 0))
    level_502 = _threshold_level(s502, cfg['http_502_warn'], cfg['http_502_crit'])
    if level_502 != 'ok':
        _add_alert(
            alerts, level_502, 'http_502_spike',
            f'窗口内检测到 Caddy 502 网关错误：{s502} 次',
            value=s502, threshold=cfg[f'http_502_{level_502}'],
        )

    crdt_429 = int(crdt_metrics.get('sseRejectedDelta', 0)) + int(
        crdt_metrics.get('syncBusyDelta', 0)
    )
    total_429 = max(int(caddy_log.get('status429', 0)), crdt_429)
    level_429 = _threshold_level(total_429, cfg['http_429_warn'], cfg['http_429_crit'])
    if level_429 != 'ok':
        _add_alert(
            alerts, level_429, 'http_429_spike',
            f'窗口内 429 限流拒绝次数偏高：{total_429} 次',
            value=total_429, threshold=cfg[f'http_429_{level_429}'],
        )

    # 3. SSE 容量水位与 DB 写延迟
    if crdt_metrics.get('samples', 0) > 0:
        sse_ratio = float(crdt_metrics.get('sseRatio', 0.0))
        level_sse = _threshold_level(
            sse_ratio, cfg['sse_ratio_warn'], cfg['sse_ratio_crit']
        )
        if level_sse != 'ok':
            _add_alert(
                alerts, level_sse, 'sse_capacity_high',
                f'SSE 活动连接水位偏高：{crdt_metrics.get("sseActive")}/{crdt_metrics.get("sseMaxGlobal")} ({round(sse_ratio * 100, 1)}%)',
                value=round(sse_ratio * 100, 1),
                threshold=round(cfg[f'sse_ratio_{level_sse}'] * 100, 1),
            )

        p95_ms = float(crdt_metrics.get('dbWriteWindowP95Ms', 0.0))
        level_p95 = _threshold_level(
            p95_ms, cfg['db_write_p95_warn_ms'], cfg['db_write_p95_crit_ms']
        )
        if level_p95 != 'ok':
            _add_alert(
                alerts, level_p95, 'db_write_p95_high',
                f'CRDT SQLite 写入 P95 延迟偏高：{p95_ms} ms',
                value=p95_ms, threshold=cfg[f'db_write_p95_{level_p95}_ms'],
            )

        max_ms = float(crdt_metrics.get('dbWriteWindowMaxMs', 0.0))
        level_max = _threshold_level(
            max_ms, cfg['db_write_max_warn_ms'], cfg['db_write_max_crit_ms']
        )
        if level_max != 'ok':
            _add_alert(
                alerts, level_max, 'db_write_max_high',
                f'CRDT SQLite 单次写入峰值延迟偏高：{max_ms} ms',
                value=max_ms, threshold=cfg[f'db_write_max_{level_max}_ms'],
            )

        slow_cnt = int(crdt_metrics.get('dbWriteWindowSlowCount', 0))
        level_slow = _threshold_level(
            slow_cnt, cfg['db_write_slow_warn'], cfg['db_write_slow_crit']
        )
        if level_slow != 'ok':
            _add_alert(
                alerts, level_slow, 'db_write_slow_count',
                f'CRDT SQLite 慢写（>=100ms）次数偏高：{slow_cnt} 次',
                value=slow_cnt, threshold=cfg[f'db_write_slow_{level_slow}'],
            )

    # 4. 磁盘空间与 SQLite / WAL 体积
    disk_pct = float(storage.get('diskUsedPercent', 0.0))
    level_disk = _threshold_level(
        disk_pct, cfg['disk_warn_percent'], cfg['disk_crit_percent']
    )
    if level_disk != 'ok':
        _add_alert(
            alerts, level_disk, 'disk_usage_high',
            f'数据磁盘使用率偏高：{disk_pct}%',
            value=disk_pct, threshold=cfg[f'disk_{level_disk}_percent'],
        )

    for label, key in (('library.sqlite-wal', 'libraryWalBytes'), ('folinel.sqlite-wal', 'accountWalBytes')):
        wal_mib = round(int(storage.get(key, 0)) / MIB, 2)
        level_wal = _threshold_level(wal_mib, cfg['wal_warn_mib'], cfg['wal_crit_mib'])
        if level_wal != 'ok':
            _add_alert(
                alerts, level_wal, 'sqlite_wal_large',
                f'{label} 体积偏大（可能 checkpoint 受阻）：{wal_mib} MiB',
                value=wal_mib, threshold=cfg[f'wal_{level_wal}_mib'],
            )

    lib_gib = round(int(storage.get('libraryDbBytes', 0)) / GIB, 3)
    level_lib = _threshold_level(
        lib_gib, cfg['library_db_warn_gib'], cfg['library_db_crit_gib']
    )
    if level_lib != 'ok':
        _add_alert(
            alerts, level_lib, 'library_db_large',
            f'library.sqlite 体积偏大：{lib_gib} GiB',
            value=lib_gib, threshold=cfg[f'library_db_{level_lib}_gib'],
        )

    overall = 'ok'
    for alert in alerts:
        if SEVERITY_ORDER[alert['level']] > SEVERITY_ORDER[overall]:
            overall = alert['level']
    return overall, alerts


def should_notify(level, alerts, state, now, cooldown_seconds):
    """告警防抖：升级或指纹变更立即发，同类持续告警按冷却时间发，恢复时发一次。"""
    fingerprint = hashlib.sha256(
        json.dumps(
            sorted((a['level'], a['code']) for a in alerts),
            separators=(',', ':'),
        ).encode()
    ).hexdigest()[:16]
    prev_level = state.get('level', 'ok')
    prev_fp = state.get('fingerprint', '')
    last_sent = float(state.get('lastSentAt', 0.0))

    if level == 'ok':
        if prev_level != 'ok':
            return True, 'recovered', {'level': 'ok', 'fingerprint': '', 'lastSentAt': now}
        return False, 'ok', state

    escalated = SEVERITY_ORDER[level] > SEVERITY_ORDER.get(prev_level, 0)
    changed = fingerprint != prev_fp
    cooled = (now - last_sent) >= cooldown_seconds
    if escalated or changed or cooled:
        return True, 'alert', {'level': level, 'fingerprint': fingerprint, 'lastSentAt': now}
    return False, 'suppressed', state


def send_webhook(url, report, kind):
    body = json.dumps({
        'event': 'folinel_health_alert',
        'kind': kind,
        'level': report['level'],
        'time': report['time'],
        'alerts': report['alerts'],
        'metrics': report['metrics'],
    }, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(
        url,
        data=body,
        headers={'Content-Type': 'application/json; charset=utf-8'},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status


def load_state(path):
    if not path:
        return {}
    try:
        data = json.loads(Path(path).read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    if not path:
        return
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix('.tmp')
    tmp.write_text(json.dumps(state))
    os.replace(tmp, target)


def build_alert_event(report, kind):
    ts_iso = datetime.fromtimestamp(report['time'], tz=timezone.utc).strftime(
        '%Y-%m-%dT%H:%M:%SZ'
    )
    level = report['level']
    if kind == 'recovered':
        title = 'Folinel 服务健康告警已恢复'
        summary = '所有核心指标与服务已恢复正常。'
    elif level == 'crit':
        title = f"Folinel 严重告警（{len(report['alerts'])} 项）"
        summary = '检测到严重异常，请立即排查服务器状态。'
    else:
        title = f"Folinel 运行警告（{len(report['alerts'])} 项）"
        summary = '检测到指标超过预警阈值，请关注服务器运行情况。'
    return {
        'event': 'folinel_health_alert',
        'kind': kind,
        'level': level,
        'title': title,
        'summary': summary,
        'timestampIso': ts_iso,
        'alerts': report['alerts'],
        'metrics': report['metrics'],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--window-seconds', type=int, default=DEFAULT_THRESHOLDS['window_seconds'])
    parser.add_argument('--caddy-log', default='/var/log/caddy/folinel-access.log')
    parser.add_argument('--data-dir', default='/var/lib/folinel-crdt')
    parser.add_argument('--library-db', default='/var/lib/folinel-crdt/library.sqlite')
    parser.add_argument('--account-db', default='/var/lib/folinel/folinel.sqlite')
    parser.add_argument('--state-file', default='/var/lib/folinel-monitor/state.json')
    parser.add_argument('--counters-file', default='/var/lib/folinel-monitor/counters.json')
    parser.add_argument('--alert-config', default='/var/lib/folinel/runtime-alert-config.json')
    parser.add_argument('--status-file', default='/var/lib/folinel/monitor-status.json')
    parser.add_argument('--history-file', default='/var/lib/folinel/monitor-history.json')
    parser.add_argument('--webhook-url', default=os.environ.get('FOLINEL_ALERT_WEBHOOK_URL', ''))
    parser.add_argument('--cooldown-seconds', type=int, default=DEFAULT_THRESHOLDS['cooldown_seconds'])
    args = parser.parse_args()

    now = time.time()
    caddy_log = read_caddy_log_window(args.caddy_log, args.window_seconds, now=now)
    crdt_metrics = read_crdt_metrics_journal('folinel-crdt.service', args.window_seconds)
    services = {
        unit: inspect_unit(unit)
        for unit in ('caddy.service', 'folinel.service', 'folinel-crdt.service')
    }
    storage = inspect_storage(args.data_dir, args.library_db, args.account_db)
    prev_counters = load_state(args.counters_file)
    telemetry, next_counters = collect_system_telemetry(services, prev_counters, now)
    try:
        save_state(args.counters_file, next_counters)
    except OSError:
        pass

    host_info = {
        **telemetry['host'],
        'diskTotalBytes': int(storage.get('diskTotalBytes', 0)),
        'diskPath': str(storage.get('diskPath', '/')),
    }

    level, alerts = evaluate_health(
        caddy_log, crdt_metrics, services, storage,
        thresholds={'window_seconds': args.window_seconds},
    )

    services_summary = {
        name: {
            'activeState': info.get('activeState'),
            'mainPid': int(info.get('mainPid') or 0),
            'rssBytes': info.get('rssBytes'),
            'cpuPercent': float(info.get('cpuPercent') or 0.0),
            'threads': info.get('threads'),
            'fdCount': info.get('fdCount'),
        }
        for name, info in services.items()
    }

    report = {
        'event': 'folinel_health_check',
        'time': int(now),
        'level': level,
        'alerts': alerts,
        'metrics': {
            'host': host_info,
            'cpu': telemetry['cpu'],
            'memory': telemetry['memory'],
            'diskIo': telemetry['diskIo'],
            'network': telemetry['network'],
            'tcp': telemetry['tcp'],
            'systemFd': telemetry['systemFd'],
            'caddyLog': caddy_log,
            'crdt': crdt_metrics,
            'services': services_summary,
            'storage': storage,
        },
    }

    runtime_cfg = alert_dispatch.load_runtime_alert_config(args.alert_config)
    has_runtime_channels = bool(
        runtime_cfg and runtime_cfg.get('enabled') and (runtime_cfg.get('channels') or [])
    )
    notifications = []
    if has_runtime_channels or args.webhook_url:
        cooldown = (
            int(runtime_cfg.get('cooldownSeconds', args.cooldown_seconds))
            if has_runtime_channels
            else args.cooldown_seconds
        )
        state = load_state(args.state_file)
        notify, kind, next_state = should_notify(
            level, alerts, state, now, cooldown
        )
        if notify:
            any_sent = False
            if has_runtime_channels:
                event = build_alert_event(report, kind)
                notifications = alert_dispatch.dispatch_runtime_alerts(
                    runtime_cfg, event, kind=kind, now_sec=now
                )
                if any(item.get('sent') for item in notifications):
                    any_sent = True
                report['notifications'] = notifications
            if args.webhook_url:
                try:
                    status = send_webhook(args.webhook_url, report, kind)
                    report['webhook'] = {'sent': True, 'kind': kind, 'status': status}
                    any_sent = True
                except (OSError, urllib.error.URLError) as exc:
                    report['webhook'] = {'sent': False, 'kind': kind, 'error': type(exc).__name__}
            if any_sent or kind == 'recovered':
                save_state(args.state_file, next_state)
        else:
            if args.webhook_url:
                report['webhook'] = {'sent': False, 'reason': kind}
            if has_runtime_channels:
                report['notifications'] = []

    alert_list_summary = [
        {'level': a['level'], 'code': a['code'], 'message': a['message']}
        for a in alerts
    ]
    try:
        status_summary = {
            'time': report['time'],
            'level': report['level'],
            'alerts': alert_list_summary,
        }
        if notifications:
            status_summary['notifications'] = notifications
        alert_dispatch.write_shared_status(args.status_file, status_summary)
    except OSError:
        pass

    try:
        point = build_history_point(
            now, telemetry, services, storage, caddy_log, crdt_metrics
        )
        latest_snapshot = {
            'time': report['time'],
            'level': report['level'],
            'alerts': alert_list_summary,
            'point': point,
            'services': services_summary,
            'storage': {
                'diskTotalBytes': int(storage.get('diskTotalBytes', 0)),
                'diskUsedBytes': int(storage.get('diskUsedBytes', 0)),
                'diskFreeBytes': int(storage.get('diskFreeBytes', 0)),
                'diskUsedPercent': float(storage.get('diskUsedPercent', 0.0)),
                'inodeTotal': int(storage.get('inodeTotal', 0)),
                'inodeUsed': int(storage.get('inodeUsed', 0)),
                'inodeUsedPercent': float(storage.get('inodeUsedPercent', 0.0)),
            },
            'caddyWindow5m': {
                'total': int(caddy_log.get('total', 0)),
                'status429': int(caddy_log.get('status429', 0)),
                'status502': int(caddy_log.get('status502', 0)),
                'status503': int(caddy_log.get('status503', 0)),
                'status5xx': int(caddy_log.get('status5xx', 0)),
            },
        }
        existing_history = load_state(args.history_file)
        next_history = update_metrics_history(
            existing_history, host_info, latest_snapshot, point, now
        )
        alert_dispatch.write_shared_status(args.history_file, next_history)
    except OSError:
        pass

    print(json.dumps(report, ensure_ascii=False))
    sys.exit(SEVERITY_ORDER[level])


if __name__ == '__main__':
    main()
