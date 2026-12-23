"""健康度阈值评估、告警防抖、状态持久化与事件构造。"""
from datetime import datetime, timezone
import hashlib
import json
import os
import urllib.request
from pathlib import Path

from .constants import DEFAULT_THRESHOLDS, GIB, MIB, SEVERITY_ORDER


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


def evaluate_health(caddy_log, crdt_metrics, services, storage, thresholds=None):
    """纯函数评估所有监控指标，便于独立单元测试。"""
    cfg = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    alerts = []

    # 1. 服务存活与 Caddy RSS 内存
    for name in ('caddy.service', 'lateron.service', 'lateron-crdt.service'):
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
