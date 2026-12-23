"""多平台运维告警分发模块（alert_dispatch.py）单元测试。"""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest import mock
import urllib.parse

DEPLOY_DIR = Path(__file__).resolve().parents[1]
if str(DEPLOY_DIR) not in sys.path:
    sys.path.insert(0, str(DEPLOY_DIR))
import alert_dispatch  # noqa: E402


def _sample_event(level='crit', kind='alert'):
    return {
        'event': 'folinel_health_alert',
        'kind': kind,
        'level': level,
        'title': 'Folinel <严重> 告警',
        'summary': '磁盘与内存异常 & 需要处理',
        'timestampIso': '2026-12-23T08:00:00Z',
        'alerts': [
            {'level': level, 'code': 'disk_usage_high', 'message': '磁盘使用率 92%'},
        ],
        'metrics': {'diskUsedPercent': 92.0},
    }


class AlertDispatchTests(unittest.TestCase):
    def test_build_http_request_specs_all_7_http_platforms(self):
        now = 1766476800.0
        event = _sample_event('crit')

        # 1. Feishu with HMAC-SHA256 signature
        url, headers, payload = alert_dispatch.build_http_request_spec(
            {
                'kind': 'feishu',
                'secret': {
                    'webhookUrl': 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
                    'signSecret': 'feishu-sec',
                },
            },
            event,
            now_sec=now,
        )
        self.assertEqual(url, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc')
        self.assertEqual(payload['msg_type'], 'interactive')
        self.assertEqual(payload['card']['header']['template'], 'red')
        self.assertEqual(payload['timestamp'], '1766476800')
        expected_feishu = base64.b64encode(
            hmac.new(b'1766476800\nfeishu-sec', digestmod=hashlib.sha256).digest()
        ).decode('ascii')
        self.assertEqual(payload['sign'], expected_feishu)

        # 2. DingTalk with URL timestamp + sign
        url, _, payload = alert_dispatch.build_http_request_spec(
            {
                'kind': 'dingtalk',
                'secret': {
                    'webhookUrl': 'https://oapi.dingtalk.com/robot/send?access_token=tok',
                    'signSecret': 'SEC_DT',
                },
            },
            event,
            now_sec=now,
        )
        parsed = urllib.parse.urlsplit(url)
        qs = dict(urllib.parse.parse_qsl(parsed.query))
        self.assertEqual(qs['access_token'], 'tok')
        self.assertEqual(qs['timestamp'], '1766476800000')
        expected_dt = base64.b64encode(
            hmac.new(b'SEC_DT', b'1766476800000\nSEC_DT', digestmod=hashlib.sha256).digest()
        ).decode('ascii')
        self.assertEqual(qs['sign'], expected_dt)
        self.assertEqual(payload['msgtype'], 'markdown')

        # 3. WeCom
        url, _, payload = alert_dispatch.build_http_request_spec(
            {
                'kind': 'wecom',
                'secret': {'webhookUrl': 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k'},
            },
            event,
            now_sec=now,
        )
        self.assertEqual(payload['msgtype'], 'markdown')
        self.assertIn('**Folinel <严重> 告警**', payload['markdown']['content'])

        # 4. Telegram (HTML escaping & custom apiBaseUrl)
        url, _, payload = alert_dispatch.build_http_request_spec(
            {
                'kind': 'telegram',
                'config': {'chatId': '-100999', 'apiBaseUrl': 'https://tg.example.test/'},
                'secret': {'botToken': '123:XYZ'},
            },
            event,
            now_sec=now,
        )
        self.assertEqual(url, 'https://tg.example.test/bot123:XYZ/sendMessage')
        self.assertEqual(payload['chat_id'], '-100999')
        self.assertEqual(payload['parse_mode'], 'HTML')
        self.assertIn('&lt;严重&gt;', payload['text'])
        self.assertIn('&amp;', payload['text'])

        # 5. Discord
        url, _, payload = alert_dispatch.build_http_request_spec(
            {'kind': 'discord', 'secret': {'webhookUrl': 'https://discord.com/api/webhooks/1/2'}},
            event,
            now_sec=now,
        )
        self.assertEqual(payload['embeds'][0]['color'], 0xDC2626)

        # 6. Slack
        url, _, payload = alert_dispatch.build_http_request_spec(
            {'kind': 'slack', 'secret': {'webhookUrl': 'https://hooks.slack.com/services/T/B/X'}},
            event,
            now_sec=now,
        )
        self.assertEqual(payload['attachments'][0]['color'], '#dc2626')

        # 7. Generic Webhook with Authorization header
        url, headers, payload = alert_dispatch.build_http_request_spec(
            {
                'kind': 'webhook',
                'secret': {
                    'webhookUrl': 'https://hooks.example.test/alert',
                    'authHeader': 'Bearer secret-token',
                },
            },
            event,
            now_sec=now,
        )
        self.assertEqual(headers['Authorization'], 'Bearer secret-token')
        self.assertEqual(payload['event'], 'folinel_health_alert')
        self.assertEqual(payload['time'], 1766476800)

    def test_send_channel_alert_validates_provider_codes_and_smtp(self):
        event = _sample_event('warn')
        feishu_ch = {
            'kind': 'feishu',
            'secret': {'webhookUrl': 'https://open.feishu.cn/open-apis/bot/v2/hook/k'},
        }
        res = alert_dispatch.send_channel_alert(
            feishu_ch,
            event,
            http_sender=lambda u, h, b, t: (200, '{"code": 0}'),
        )
        self.assertTrue(res['sent'])

        with self.assertRaisesRegex(RuntimeError, 'provider_code_19021'):
            alert_dispatch.send_channel_alert(
                feishu_ch,
                event,
                http_sender=lambda u, h, b, t: (200, '{"code": 19021}'),
            )

        tg_ch = {
            'kind': 'telegram',
            'config': {'chatId': '1'},
            'secret': {'botToken': '1:A'},
        }
        with self.assertRaisesRegex(RuntimeError, 'telegram_not_ok'):
            alert_dispatch.send_channel_alert(
                tg_ch,
                event,
                http_sender=lambda u, h, b, t: (200, '{"ok": false}'),
            )

        # SMTP email channel
        email_ch = {'kind': 'email', 'config': {'recipients': ['ops@example.test']}}
        smtp_env = {
            'SMTP_HOST': 'smtp.example.test',
            'SMTP_PORT': '465',
            'SMTP_SECURE': 'true',
            'SMTP_USER': 'u',
            'SMTP_PASSWORD': 'p',
            'SMTP_FROM': 'noreply@example.test',
        }
        with mock.patch('smtplib.SMTP_SSL') as mock_smtp:
            res = alert_dispatch.send_channel_alert(email_ch, event, smtp_env=smtp_env)
            self.assertTrue(res['sent'])
            mock_smtp.return_value.__enter__.return_value.send_message.assert_called_once()

    def test_dispatch_runtime_alerts_filters_min_level_isolates_failures_and_recovery(self):
        sent_urls = []

        def fake_sender(url, headers, body, timeout):
            if 'fail' in url:
                return 500, 'error'
            sent_urls.append(url)
            return 200, '{"code": 0}'

        cfg = {
            'enabled': True,
            'notifyRecovery': True,
            'channels': [
                {
                    'id': 'c1',
                    'name': 'Warn Hook',
                    'kind': 'webhook',
                    'enabled': True,
                    'minLevel': 'warn',
                    'secret': {'webhookUrl': 'https://ok.example.test/1'},
                },
                {
                    'id': 'c2',
                    'name': 'Crit Only',
                    'kind': 'webhook',
                    'enabled': True,
                    'minLevel': 'crit',
                    'secret': {'webhookUrl': 'https://ok.example.test/2'},
                },
                {
                    'id': 'c3',
                    'name': 'Broken Hook',
                    'kind': 'webhook',
                    'enabled': True,
                    'minLevel': 'warn',
                    'secret': {'webhookUrl': 'https://fail.example.test/3'},
                },
                {
                    'id': 'c4',
                    'name': 'Disabled Hook',
                    'kind': 'webhook',
                    'enabled': False,
                    'minLevel': 'warn',
                    'secret': {'webhookUrl': 'https://ok.example.test/4'},
                },
            ],
        }

        # warn 告警：c1 成功，c2 因低于 minLevel 跳过，c3 失败但不阻断，c4 禁用不处理
        results = alert_dispatch.dispatch_runtime_alerts(
            cfg, _sample_event('warn'), kind='alert', http_sender=fake_sender
        )
        by_id = {r['channelId']: r for r in results}
        self.assertEqual(set(by_id.keys()), {'c1', 'c2', 'c3'})
        self.assertTrue(by_id['c1']['sent'])
        self.assertFalse(by_id['c2']['sent'])
        self.assertEqual(by_id['c2']['reason'], 'below_min_level')
        self.assertFalse(by_id['c3']['sent'])
        self.assertEqual(by_id['c3']['error'], 'RuntimeError')

        # 恢复通知且 notifyRecovery=False -> 不发送
        cfg['notifyRecovery'] = False
        self.assertEqual(
            alert_dispatch.dispatch_runtime_alerts(
                cfg, _sample_event('ok', kind='recovered'), kind='recovered', http_sender=fake_sender
            ),
            [],
        )

    def test_write_shared_status_is_atomic_and_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'monitor-status.json'
            alert_dispatch.write_shared_status(target, {'time': 123, 'level': 'ok', 'alerts': []})
            self.assertTrue(target.exists())
            mode = stat.S_IMODE(os.stat(target).st_mode)
            self.assertEqual(mode, 0o600)
            loaded = json.loads(target.read_text(encoding='utf-8'))
            self.assertEqual(loaded['level'], 'ok')


if __name__ == '__main__':
    unittest.main()
