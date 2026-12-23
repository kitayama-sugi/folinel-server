#!/usr/bin/env python3
"""Folinel 单机轻量健康监控与告警脚本（仅只读采集，不接触业务内容或凭据）。

覆盖维度：
1. Caddy 结构化 JSON 访问日志中的 429 / 502 / 5xx 统计（近 N 分钟窗口）
2. crdt_sync 分钟级 crdt_metrics 日志中的 SSE 容量、429 拒绝增量与 SQLite 写延迟
3. Caddy / API / CRDT 服务运行状态及 Caddy RSS 内存告警（600 / 850 MiB）
4. 数据盘使用率（75% / 85%）与 SQLite 主库 / -wal 体积监控
"""
import argparse
import json
import os
import sys
import time
import urllib.error
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import alert_dispatch  # noqa: E402
from monitor.collectors import (  # noqa: E402
    collect_system_telemetry,
    compute_cpu_percentages,
    compute_disk_io_rates,
    compute_net_rates,
    inspect_storage,
    inspect_unit,
    parse_crdt_metrics_lines,
    parse_proc_diskstats,
    parse_proc_meminfo,
    parse_proc_net_dev,
    parse_proc_net_tcp,
    parse_proc_stat_cpu,
    read_caddy_log_window,
    read_crdt_metrics_journal,
    read_proc_details,
    read_proc_rss_bytes,
    read_system_fd_info,
)
from monitor.constants import (  # noqa: E402
    DEFAULT_THRESHOLDS,
    GIB,
    MAX_LOG_SCAN_BYTES,
    MIB,
    SEVERITY_ORDER,
)
from monitor.evaluator import (  # noqa: E402
    build_alert_event,
    evaluate_health,
    load_state,
    save_state,
    send_webhook,
    should_notify,
)
from monitor.history import (  # noqa: E402
    build_history_point,
    update_metrics_history,
)

__all__ = [
    'DEFAULT_THRESHOLDS',
    'GIB',
    'MAX_LOG_SCAN_BYTES',
    'MIB',
    'SEVERITY_ORDER',
    'build_alert_event',
    'build_history_point',
    'collect_system_telemetry',
    'compute_cpu_percentages',
    'compute_disk_io_rates',
    'compute_net_rates',
    'evaluate_health',
    'inspect_storage',
    'inspect_unit',
    'load_state',
    'main',
    'parse_crdt_metrics_lines',
    'parse_proc_diskstats',
    'parse_proc_meminfo',
    'parse_proc_net_dev',
    'parse_proc_net_tcp',
    'parse_proc_stat_cpu',
    'read_caddy_log_window',
    'read_crdt_metrics_journal',
    'read_proc_details',
    'read_proc_rss_bytes',
    'read_system_fd_info',
    'save_state',
    'send_webhook',
    'should_notify',
    'update_metrics_history',
]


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
    crdt_metrics = read_crdt_metrics_journal('lateron-crdt.service', args.window_seconds)
    services = {
        unit: inspect_unit(unit)
        for unit in ('caddy.service', 'lateron.service', 'lateron-crdt.service')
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
