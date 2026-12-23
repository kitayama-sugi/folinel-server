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
        'lateron.service': {'activeState': 'active', 'rssBytes': 90 * monitor.MIB},
        'lateron-crdt.service': {'activeState': 'active', 'rssBytes': 64 * monitor.MIB},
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
        services['lateron-crdt.service']['activeState'] = 'failed'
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
        prod, remainder = text.split('(folinel_api) {', 1)
        snippet, sites = remainder.split('api.whispera.ink {', 1)
        # 隔离代理只使用 folinel_api 片段；生产日志定义必须先于第一次 import。
        self.assertNotIn('/var/log/caddy', snippet)
        self.assertIn('(folinel_access_log)', prod)
        self.assertIn('import folinel_access_log', sites)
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

    def test_proc_parsers_and_rate_calculators(self):
        stat1 = 'cpu  1000 100 500 8000 200 50 50 100 0 0\ncpu0 500 50 250 4000 100 25 25 50 0 0\n'
        stat2 = 'cpu  1200 100 600 8500 300 50 50 200 0 0\n'
        c1 = monitor.parse_proc_stat_cpu(stat1)
        c2 = monitor.parse_proc_stat_cpu(stat2)
        pct = monitor.compute_cpu_percentages(c1, c2)
        # delta total = 200+0+100+500+100+0+0+100 = 1000
        # busy = 1000 - 500 - 100 = 400 -> 40.0%
        self.assertEqual(pct['totalPercent'], 40.0)
        self.assertEqual(pct['userPercent'], 20.0)
        self.assertEqual(pct['systemPercent'], 10.0)
        self.assertEqual(pct['iowaitPercent'], 10.0)
        self.assertEqual(pct['stealPercent'], 10.0)

        mem_text = '\n'.join([
            'MemTotal:       4000000 kB',
            'MemFree:        1000000 kB',
            'MemAvailable:   2500000 kB',
            'Buffers:         200000 kB',
            'Cached:          800000 kB',
            'SReclaimable:    100000 kB',
            'SwapTotal:      1000000 kB',
            'SwapFree:        750000 kB',
        ])
        mem = monitor.parse_proc_meminfo(mem_text)
        self.assertEqual(mem['totalBytes'], 4000000 * 1024)
        self.assertEqual(mem['usedBytes'], 1500000 * 1024)
        self.assertEqual(mem['usedPercent'], 37.5)
        self.assertEqual(mem['swapUsedPercent'], 25.0)
        self.assertEqual(mem['cachedBytes'], 900000 * 1024)

        disk_text = '\n'.join([
            '   7       0 loop0 99 0 999 0 0 0 0 0 0 0 0 0 0 0',
            ' 254       0 vda 100 0 2000 0 50 0 1000 0 0 0 0 0 0 0',
            ' 254       1 vda1 100 0 2000 0 50 0 1000 0 0 0 0 0 0',
        ])
        d1 = monitor.parse_proc_diskstats(disk_text)
        # 仅统计整盘 vda，跳过 loop0 和已含父盘的分区 vda1
        self.assertEqual(d1['readsCompleted'], 100)
        self.assertEqual(d1['sectorsRead'], 2000)
        d2 = {'readsCompleted': 160, 'writesCompleted': 80, 'sectorsRead': 2400, 'sectorsWritten': 1200}
        dio = monitor.compute_disk_io_rates(d1, d2, 10.0)
        self.assertEqual(dio['readBytesPerSec'], 20480.0)
        self.assertEqual(dio['writeBytesPerSec'], 10240.0)
        self.assertEqual(dio['readIops'], 6.0)
        self.assertEqual(dio['writeIops'], 3.0)

        net_text = '\n'.join([
            'Inter-|   Receive |  Transmit',
            ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed',
            '    lo: 999999 999 0 0 0 0 0 0 999999 999 0 0 0 0 0 0',
            '  eth0: 10000 100 0 0 0 0 0 0 20000 200 0 0 0 0 0 0',
        ])
        n1 = monitor.parse_proc_net_dev(net_text)
        self.assertEqual(n1['rxBytes'], 10000)
        self.assertEqual(n1['txBytes'], 20000)
        n2 = {'rxBytes': 15000, 'txBytes': 30000, 'rxPackets': 150, 'txPackets': 250}
        nio = monitor.compute_net_rates(n1, n2, 10.0)
        self.assertEqual(nio['rxBytesPerSec'], 500.0)
        self.assertEqual(nio['txBytesPerSec'], 1000.0)

        tcp_text = '\n'.join([
            '  sl  local_address rem_address   st tx_queue rx_queue',
            '   0: 0100007F:2253 00000000:0000 0A 00000000:00000000',
            '   1: 0100007F:2253 0100007F:C350 01 00000000:00000000',
            '   2: 0100007F:2253 0100007F:C351 06 00000000:00000000',
            '   3: 0100007F:2253 0100007F:C352 08 00000000:00000000',
        ])
        tcp = monitor.parse_proc_net_tcp([tcp_text])
        self.assertEqual(tcp, {'established': 1, 'timeWait': 1, 'listen': 1, 'closeWait': 1, 'total': 4})

    def test_update_metrics_history_rolls_up_5m_and_prunes_old_samples(self):
        base_ts = 1_798_000_200  # 300s 桶起点
        host = {'hostname': 'test-host', 'cpuCores': 4}
        old_raw = {'ts': base_ts - 25 * 3600, 'cpuTotal': 1.0}
        old_rollup = {'ts': base_ts - 8 * 86400, 'cpuTotal': 1.0, '_n': 1}
        existing = {'raw1m': [old_raw], 'rollup5m': [old_rollup]}

        p1 = {
            'ts': base_ts + 10,
            'cpuTotal': 20.0,
            'cpuUser': 10.0,
            'memUsedBytes': 1000,
            'dbWriteP95Ms': 5.0,
            'http1mTotal': 10,
        }
        p2 = {
            'ts': base_ts + 70,
            'cpuTotal': 40.0,
            'cpuUser': 30.0,
            'memUsedBytes': 2000,
            'dbWriteP95Ms': 15.0,
            'http1mTotal': 30,
        }
        h1 = monitor.update_metrics_history(existing, host, {'level': 'ok'}, p1, base_ts + 10)
        h2 = monitor.update_metrics_history(h1, host, {'level': 'ok'}, p2, base_ts + 70)
        self.assertEqual(len(h2['raw1m']), 2)
        self.assertEqual(len(h2['rollup5m']), 1)
        bucket = h2['rollup5m'][0]
        self.assertEqual(bucket['ts'], base_ts)
        # cpuTotal / dbWriteP95Ms 取桶内峰值，cpuUser / memUsedBytes / http1mTotal 取均值
        self.assertEqual(bucket['cpuTotal'], 40.0)
        self.assertEqual(bucket['dbWriteP95Ms'], 15.0)
        self.assertEqual(bucket['cpuUser'], 20.0)
        self.assertEqual(bucket['memUsedBytes'], 1500)
        self.assertEqual(bucket['http1mTotal'], 20)


if __name__ == '__main__':
    unittest.main()
