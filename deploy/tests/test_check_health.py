"""健康监控与告警脚本（check-health.py）及 Caddyfile 脱敏日志单元测试。"""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

DEPLOY_DIR = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'check_health', DEPLOY_DIR / 'check-health.py'
)
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


def _healthy_inputs():
    caddy_log = {
        'present': True,
        'total': 100,
        'status429': 0,
        'status502': 0,
        'status503': 0,
        'status5xx': 0,
        'parseErrors': 0,
    }
    crdt = {
        'samples': 5,
        'sseActive': 500,
        'sseMaxGlobal': 3500,
        'sseRatio': round(500 / 3500, 4),
        'sseRejectedDelta': 0,
        'syncBusyDelta': 0,
        'dbWriteWindowCount': 120,
        'dbWriteWindowSlowCount': 0,
        'dbWriteWindowP95Ms': 2.5,
        'dbWriteWindowMaxMs': 15.0,
        'rssBytes': 64 * monitor.MIB,
    }
    services = {
        'caddy.service': {'activeState': 'active', 'rssBytes': 120 * monitor.MIB},
        'folinel.service': {'activeState': 'active', 'rssBytes': 90 * monitor.MIB},
        'folinel-crdt.service': {'activeState': 'active', 'rssBytes': 64 * monitor.MIB},
    }
    storage = {
        'diskUsedPercent': 35.0,
        'libraryDbBytes': 1 * monitor.GIB,
        'libraryWalBytes': 8 * monitor.MIB,
        'accountDbBytes': 32 * monitor.MIB,
        'accountWalBytes': 1 * monitor.MIB,
    }
    return caddy_log, crdt, services, storage


class CheckHealthTests(unittest.TestCase):
    def test_caddy_log_window_counts_statuses_and_ignores_old_or_bad_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'access.log'
            now = 1_700_000_500.0
            lines = [
                json.dumps({'ts': now - 400, 'status': 502}),  # 窗口外，不计
                'not-valid-json',
                json.dumps({'ts': now - 100, 'status': 200}),
                json.dumps({'ts': now - 50, 'status': 429}),
                json.dumps({'ts': now - 20, 'status': 502}),
                json.dumps({'ts': now - 10, 'status': 503}),
            ]
            log.write_text('\n'.join(lines) + '\n')
            stats = monitor.read_caddy_log_window(log, window_seconds=300, now=now)
            self.assertTrue(stats['present'])
            self.assertEqual(stats['total'], 4)
            self.assertEqual(stats['status429'], 1)
            self.assertEqual(stats['status502'], 1)
            self.assertEqual(stats['status503'], 1)
            self.assertEqual(stats['status5xx'], 2)
            self.assertEqual(stats['parseErrors'], 1)

    def test_caddy_log_missing_file_returns_clean_defaults(self):
        stats = monitor.read_caddy_log_window('/nonexistent/folinel-access.log', 300)
        self.assertFalse(stats['present'])
        self.assertEqual(stats['total'], 0)

    def test_parse_crdt_metrics_handles_restart_and_window_aggregation(self):
        lines = [
            'not-json-startup-line',
            json.dumps({
                'event': 'crdt_metrics',
                'sseActive': 200,
                'sseMaxGlobal': 3500,
                'sseRejected': 10,
                'syncBusy': 2,
                'dbWriteWindowCount': 50,
                'dbWriteWindowSlowCount': 1,
                'dbWriteWindowP95Us': 40_000,
                'dbWriteWindowMaxUs': 120_000,
            }),
            # 模拟重启后累计值归零且新增 3 次拒绝
            json.dumps({
                'event': 'crdt_metrics',
                'sseActive': 300,
                'sseMaxGlobal': 3500,
                'sseRejected': 3,
                'syncBusy': 5,
                'dbWriteWindowCount': 80,
                'dbWriteWindowSlowCount': 2,
                'dbWriteWindowP95Us': 150_000,
                'dbWriteWindowMaxUs': 600_000,
            }),
        ]
        parsed = monitor.parse_crdt_metrics_lines(lines)
        self.assertEqual(parsed['samples'], 2)
        self.assertEqual(parsed['sseActive'], 300)
        self.assertEqual(parsed['sseMaxGlobal'], 3500)
        self.assertEqual(parsed['sseRejectedDelta'], 3)
        self.assertEqual(parsed['syncBusyDelta'], 3)
        self.assertEqual(parsed['dbWriteWindowCount'], 130)
        self.assertEqual(parsed['dbWriteWindowSlowCount'], 3)
        self.assertEqual(parsed['dbWriteWindowP95Ms'], 150.0)
        self.assertEqual(parsed['dbWriteWindowMaxMs'], 600.0)

    def test_evaluate_health_ok_baseline(self):
        level, alerts = monitor.evaluate_health(*_healthy_inputs())
        self.assertEqual(level, 'ok')
        self.assertEqual(alerts, [])

    def test_evaluate_health_429_502_and_sse_alerts(self):
        caddy_log, crdt, services, storage = _healthy_inputs()
        caddy_log['status502'] = 1
        caddy_log['status429'] = 6
        crdt['sseActive'] = 2900
        crdt['sseRatio'] = round(2900 / 3500, 4)
        level, alerts = monitor.evaluate_health(caddy_log, crdt, services, storage)
        self.assertEqual(level, 'warn')
        codes = {a['code']: a['level'] for a in alerts}
        self.assertEqual(codes['http_502_spike'], 'warn')
        self.assertEqual(codes['http_429_spike'], 'warn')
        self.assertEqual(codes['sse_capacity_high'], 'warn')

        caddy_log['status502'] = 5
        crdt['sseRejectedDelta'] = 55
        level, alerts = monitor.evaluate_health(caddy_log, crdt, services, storage)
        self.assertEqual(level, 'crit')
        codes = {a['code']: a['level'] for a in alerts}
        self.assertEqual(codes['http_502_spike'], 'crit')
        self.assertEqual(codes['http_429_spike'], 'crit')

    def test_evaluate_health_db_latency_caddy_rss_and_storage_alerts(self):
        caddy_log, crdt, services, storage = _healthy_inputs()
        crdt['dbWriteWindowP95Ms'] = 120.0
        crdt['dbWriteWindowMaxMs'] = 1600.0
        crdt['dbWriteWindowSlowCount'] = 5
        services['caddy.service']['rssBytes'] = 860 * monitor.MIB
        storage['diskUsedPercent'] = 86.5
        storage['libraryWalBytes'] = 300 * monitor.MIB
        storage['libraryDbBytes'] = 25 * monitor.GIB

        level, alerts = monitor.evaluate_health(caddy_log, crdt, services, storage)
        self.assertEqual(level, 'crit')
        codes = {a['code']: a['level'] for a in alerts}
        self.assertEqual(codes['db_write_p95_high'], 'warn')
        self.assertEqual(codes['db_write_max_high'], 'crit')
        self.assertEqual(codes['db_write_slow_count'], 'warn')
        self.assertEqual(codes['caddy_high_rss'], 'crit')
        self.assertEqual(codes['disk_usage_high'], 'crit')
        self.assertEqual(codes['sqlite_wal_large'], 'warn')
        self.assertEqual(codes['library_db_large'], 'warn')

    def test_evaluate_health_inactive_service_is_critical(self):
        caddy_log, crdt, services, storage = _healthy_inputs()
        services['folinel-crdt.service']['activeState'] = 'failed'
        level, alerts = monitor.evaluate_health(caddy_log, crdt, services, storage)
        self.assertEqual(level, 'crit')
        self.assertTrue(any(a['code'] == 'service_inactive' for a in alerts))

    def test_should_notify_cooldown_escalation_and_recovery(self):
        now = 1000.0
        warn_alerts = [{'level': 'warn', 'code': 'disk_usage_high'}]
        crit_alerts = [{'level': 'crit', 'code': 'disk_usage_high'}]

        # 首次告警立即发送
        notify, kind, state = monitor.should_notify('warn', warn_alerts, {}, now, 1800)
        self.assertTrue(notify)
        self.assertEqual(kind, 'alert')

        # 冷却期内同级别同指纹抑制
        notify, kind, state2 = monitor.should_notify('warn', warn_alerts, state, now + 300, 1800)
        self.assertFalse(notify)
        self.assertEqual(kind, 'suppressed')
        self.assertEqual(state2, state)

        # 升级为 crit 立即发送
        notify, kind, state3 = monitor.should_notify('crit', crit_alerts, state, now + 400, 1800)
        self.assertTrue(notify)
        self.assertEqual(kind, 'alert')

        # 恢复正常发送一次恢复通知，之后静默
        notify, kind, state4 = monitor.should_notify('ok', [], state3, now + 500, 1800)
        self.assertTrue(notify)
        self.assertEqual(kind, 'recovered')
        notify, kind, _ = monitor.should_notify('ok', [], state4, now + 600, 1800)
        self.assertFalse(notify)
        self.assertEqual(kind, 'ok')

    def test_caddyfile_keeps_proxy_smoke_snippet_clean_and_redacts_prod_logs(self):
        text = (DEPLOY_DIR / 'Caddyfile').read_text()
        snippet, prod = text.split('api.whispera.ink {', 1)
        # proxy-smoke.py 与 loadtest/control.py 依赖 api.whispera.ink 之前仅含 folinel_api 片段
        self.assertIn('(folinel_api)', snippet)
        self.assertNotIn('/var/log/caddy', snippet)
        # 生产站点日志必须剥离所有请求/响应头与查询串，防止泄露凭据
        self.assertIn('/var/log/caddy/folinel-access.log', prod)
        self.assertIn('request>headers delete', prod)
        self.assertIn('resp_headers delete', prod)
        self.assertIn('request>uri regexp', prod)

    def test_build_alert_event_formats_warn_crit_and_recovered(self):
        base_report = {
            'time': 1766476800,
            'level': 'warn',
            'alerts': [{'level': 'warn', 'code': 'disk_usage_high', 'message': '磁盘 81%'}],
            'metrics': {'storage': {'diskUsedPercent': 81.0}},
        }
        ev_warn = monitor.build_alert_event(base_report, 'alert')
        self.assertEqual(ev_warn['level'], 'warn')
        self.assertIn('运行警告', ev_warn['title'])
        self.assertEqual(ev_warn['timestampIso'], '2025-12-23T08:00:00Z')

        ev_crit = monitor.build_alert_event({**base_report, 'level': 'crit'}, 'alert')
        self.assertIn('严重告警', ev_crit['title'])

        ev_ok = monitor.build_alert_event({**base_report, 'level': 'ok', 'alerts': []}, 'recovered')
        self.assertIn('恢复', ev_ok['title'])
        self.assertEqual(ev_ok['kind'], 'recovered')


if __name__ == '__main__':
    unittest.main()
