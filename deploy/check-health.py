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
import shutil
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
    result = {
        'present': False,
        'total': 0,
        'status429': 0,
        'status502': 0,
        'status503': 0,
        'status5xx': 0,
        'parseErrors': 0,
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


def inspect_unit(unit):
    cmd = [
        'systemctl', 'show', unit,
        '-p', 'ActiveState', '-p', 'MainPID', '-p', 'MemoryCurrent',
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return {'unit': unit, 'activeState': 'unknown', 'rssBytes': None}
    props = dict(
        line.split('=', 1) for line in proc.stdout.splitlines() if '=' in line
    )
    active = props.get('ActiveState', 'unknown')
    pid = int(props.get('MainPID', '0') or '0')
    rss = read_proc_rss_bytes(pid) if pid > 0 else None
    if rss is None:
        mem = props.get('MemoryCurrent', '')
        if mem.isdigit():
            rss = int(mem)
    return {'unit': unit, 'activeState': active, 'mainPid': pid, 'rssBytes': rss}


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
    return {
        'diskPath': str(usage_target),
        'diskTotalBytes': usage.total,
        'diskUsedBytes': usage.used,
        'diskFreeBytes': usage.free,
        'diskUsedPercent': used_percent,
        'libraryDbBytes': file_size(library_db),
        'libraryWalBytes': file_size(f'{library_db}-wal'),
        'libraryShmBytes': file_size(f'{library_db}-shm'),
        'accountDbBytes': file_size(account_db),
        'accountWalBytes': file_size(f'{account_db}-wal'),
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
    parser.add_argument('--alert-config', default='/var/lib/folinel/runtime-alert-config.json')
    parser.add_argument('--status-file', default='/var/lib/folinel/monitor-status.json')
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
    level, alerts = evaluate_health(
        caddy_log, crdt_metrics, services, storage,
        thresholds={'window_seconds': args.window_seconds},
    )

    report = {
        'event': 'folinel_health_check',
        'time': int(now),
        'level': level,
        'alerts': alerts,
        'metrics': {
            'caddyLog': caddy_log,
            'crdt': crdt_metrics,
            'services': {
                name: {
                    'activeState': info.get('activeState'),
                    'rssBytes': info.get('rssBytes'),
                }
                for name, info in services.items()
            },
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

    try:
        status_summary = {
            'time': report['time'],
            'level': report['level'],
            'alerts': [
                {'level': a['level'], 'code': a['code'], 'message': a['message']}
                for a in alerts
            ],
        }
        if notifications:
            status_summary['notifications'] = notifications
        alert_dispatch.write_shared_status(args.status_file, status_summary)
    except OSError:
        pass

    print(json.dumps(report, ensure_ascii=False))
    sys.exit(SEVERITY_ORDER[level])


if __name__ == '__main__':
    main()
