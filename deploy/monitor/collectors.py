"""主机、进程、Caddy 日志与 CRDT 指标只读采集器。"""
import json
import os
import re
import shutil
import socket
import subprocess
import time
from pathlib import Path

from .constants import MAX_LOG_SCAN_BYTES

_DISK_SKIP_PREFIXES = ('loop', 'ram', 'zram', 'sr', 'fd', 'dm-', 'md')
_DISK_PART_RE = re.compile(r'^(?:sd|vd|hd|xvd)[a-z]+\d+$|^nvme\d+n\d+p\d+$|^mmcblk\d+p\d+$')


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
