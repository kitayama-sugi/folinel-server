"""S3 兼容异地 SQLite 在线热备份脚本（backup-databases.py）单元测试。"""
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

DEPLOY_DIR = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'backup_databases', DEPLOY_DIR / 'backup-databases.py'
)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


def _create_wal_sqlite(path: Path, table: str, rows: list[tuple[int, str]]):
    conn = sqlite3.connect(str(path))
    try:
        conn.execute('PRAGMA journal_mode=WAL')
        conn.execute(f'CREATE TABLE {table} (id INTEGER PRIMARY KEY, body TEXT)')
        conn.executemany(f'INSERT INTO {table} (id, body) VALUES (?, ?)', rows)
        conn.commit()
    finally:
        conn.close()


class FakeS3Client:
    def __init__(self, initial_objects=None, fail_put=False):
        self.uploaded = {}
        self.objects = list(initial_objects or [])
        self.deleted = []
        self.fail_put = fail_put

    def put_file(self, key, file_path, content_type='application/octet-stream'):
        if self.fail_put:
            raise RuntimeError('s3_put_failed_500')
        data = Path(file_path).read_bytes()
        self.uploaded[key] = {'data': data, 'content_type': content_type}
        self.objects.append({
            'key': key,
            'lastModified': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'size': len(data),
        })

    def list_objects(self, prefix):
        return [o for o in self.objects if o['key'].startswith(prefix)]

    def delete_object(self, key):
        self.deleted.append(key)
        self.objects = [o for o in self.objects if o['key'] != key]


class BackupDatabasesTests(unittest.TestCase):
    def test_build_s3_request_path_style_and_virtual_hosted_style(self):
        fixed = datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc)
        url, headers = backup.build_s3_request(
            method='GET',
            endpoint='https://acc123.r2.cloudflarestorage.com',
            region='auto',
            bucket='folinel-backups',
            access_key_id='AKID',
            secret_access_key='SECRET',
            query_params={'max-keys': '1', 'list-type': '2', 'prefix': 'prod/'},
            force_path_style=True,
            now_dt=fixed,
        )
        self.assertEqual(
            url,
            'https://acc123.r2.cloudflarestorage.com/folinel-backups?list-type=2&max-keys=1&prefix=prod%2F',
        )
        self.assertEqual(headers['Host'], 'acc123.r2.cloudflarestorage.com')
        self.assertIn('Credential=AKID/20261223/auto/s3/aws4_request', headers['Authorization'])

        url2, headers2 = backup.build_s3_request(
            method='PUT',
            endpoint='https://oss-cn-hangzhou.aliyuncs.com',
            region='oss-cn-hangzhou',
            bucket='my-bucket',
            access_key_id='AKID',
            secret_access_key='SECRET',
            key='prod/folinel-backup-1.tar.gz',
            body=b'hello-backup',
            content_type='application/gzip',
            force_path_style=False,
            now_dt=fixed,
        )
        self.assertEqual(
            url2,
            'https://my-bucket.oss-cn-hangzhou.aliyuncs.com/prod/folinel-backup-1.tar.gz',
        )
        self.assertEqual(headers2['Host'], 'my-bucket.oss-cn-hangzhou.aliyuncs.com')
        self.assertEqual(headers2['Content-Type'], 'application/gzip')

    def test_select_objects_to_prune_respects_days_count_prefix_and_keeps_at_least_one(self):
        now_ts = datetime(2026, 12, 23, 12, 0, 0, tzinfo=timezone.utc).timestamp()
        objects = [
            # 非本脚本管理的对象绝不删除
            {'key': 'prod/other-file.tar.gz', 'lastModified': '2020-01-01T00:00:00Z'},
            # 最新 1 份（即使已过期也必须保留）
            {'key': 'prod/folinel-backup-20261223T080000Z-aaaa.tar.gz', 'lastModified': '2026-12-23T08:00:00Z'},
            {'key': 'prod/folinel-backup-20261222T080000Z-bbbb.tar.gz', 'lastModified': '2026-12-22T08:00:00Z'},
            # 超出 max_count=2
            {'key': 'prod/folinel-backup-20261221T080000Z-cccc.tar.gz.enc', 'lastModified': '2026-12-21T08:00:00Z'},
            # 超出保留天数
            {'key': 'prod/folinel-backup-20261101T080000Z-dddd.tar.gz', 'lastModified': '2026-11-01T08:00:00Z'},
        ]
        pruned = backup.select_objects_to_prune(
            objects,
            full_prefix='prod/',
            retention_days=14,
            retention_max_count=2,
            now_ts=now_ts,
        )
        self.assertEqual(
            pruned,
            [
                'prod/folinel-backup-20261221T080000Z-cccc.tar.gz.enc',
                'prod/folinel-backup-20261101T080000Z-dddd.tar.gz',
            ],
        )

        # 仅有 1 份极旧备份时，仍必须保留至少 1 份
        single_old = [
            {'key': 'prod/folinel-backup-20200101T000000Z-old.tar.gz', 'lastModified': '2020-01-01T00:00:00Z'}
        ]
        self.assertEqual(
            backup.select_objects_to_prune(single_old, 'prod/', 7, 1, now_ts=now_ts),
            [],
        )

    def test_should_run_scheduled_respects_enabled_and_interval_grace(self):
        now = datetime(2026, 12, 23, 12, 0, 0, tzinfo=timezone.utc).timestamp()
        self.assertFalse(backup.should_run_scheduled({'enabled': False, 'intervalHours': 1}, [], now))
        self.assertTrue(backup.should_run_scheduled({'enabled': True, 'intervalHours': 24}, [], now))

        # 刚在 23 小时前执行过定时备份 -> 不到期
        recent = [{'status': 'succeeded', 'trigger': 'scheduled', 'startedAt': '2026-12-22T13:00:00Z'}]
        self.assertFalse(backup.should_run_scheduled({'enabled': True, 'intervalHours': 24}, recent, now))

        # 23 小时 59 分前执行（在 120 秒宽限内）-> 到期
        almost = [{'status': 'succeeded', 'trigger': 'scheduled', 'startedAt': '2026-12-22T12:01:00Z'}]
        self.assertTrue(backup.should_run_scheduled({'enabled': True, 'intervalHours': 24}, almost, now))

    def test_run_backup_wal_snapshot_openssl_roundtrip_and_pruning(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            acc_db = root / 'folinel.sqlite'
            lib_db = root / 'library.sqlite'
            _create_wal_sqlite(acc_db, 'users', [(1, 'alice'), (2, 'bob')])
            _create_wal_sqlite(lib_db, 'articles', [(10, 'hello-crdt')])

            runs_file = root / 'backup-runs.json'
            work_dir = root / 'work'
            passphrase = 'very-strong-test-passphrase'

            fake_s3 = FakeS3Client(initial_objects=[
                {'key': 'prod/folinel-backup-20250101T000000Z-old1.tar.gz.enc', 'lastModified': '2025-01-01T00:00:00Z', 'size': 100},
                {'key': 'prod/other-do-not-touch.txt', 'lastModified': '2020-01-01T00:00:00Z', 'size': 10},
            ])
            cfg = {
                'configured': True,
                'enabled': True,
                'provider': 'r2',
                'endpoint': 'https://acc.r2.cloudflarestorage.com',
                'region': 'auto',
                'bucket': 'folinel-backups',
                'prefix': 'prod/',
                'forcePathStyle': True,
                'accessKeyId': 'AKID',
                'secretAccessKey': 'SECRET',
                'encryptionEnabled': True,
                'passphrase': passphrase,
                'retentionDays': 14,
                'retentionMaxCount': 10,
            }

            record = backup.run_backup(
                cfg=cfg,
                account_db=str(acc_db),
                library_db=str(lib_db),
                runs_file=str(runs_file),
                work_dir=str(work_dir),
                trigger='manual',
                run_id='11111111-2222-3333-4444-555555555555',
                s3_client=fake_s3,
            )

            self.assertEqual(record['status'], 'succeeded')
            self.assertTrue(record['encrypted'])
            self.assertEqual(record['prunedCount'], 1)
            self.assertEqual(fake_s3.deleted, ['prod/folinel-backup-20250101T000000Z-old1.tar.gz.enc'])
            self.assertEqual(len(record['databases']), 2)
            key = record['objectKey']
            self.assertTrue(key.startswith('prod/folinel-backup-'))
            self.assertTrue(key.endswith('.tar.gz.enc'))

            # 用真实 openssl 解密上传的密文，校验 tar.gz 内的两个 SQLite 快照与 manifest 完整可读
            enc_file = root / 'downloaded.tar.gz.enc'
            dec_file = root / 'decrypted.tar.gz'
            enc_file.write_bytes(fake_s3.uploaded[key]['data'])

            r_fd, w_fd = os.pipe()
            try:
                os.write(w_fd, (passphrase + '\n').encode('utf-8'))
                os.close(w_fd)
                w_fd = -1
                proc = subprocess.run(
                    [
                        'openssl', 'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000',
                        '-md', 'sha256', '-in', str(enc_file), '-out', str(dec_file),
                        '-pass', f'fd:{r_fd}',
                    ],
                    pass_fds=(r_fd,),
                    capture_output=True,
                    check=False,
                )
            finally:
                os.close(r_fd)
                if w_fd >= 0:
                    os.close(w_fd)
            self.assertEqual(proc.returncode, 0, proc.stderr.decode('utf-8', errors='replace'))

            extract_dir = root / 'extracted'
            extract_dir.mkdir()
            with tarfile.open(dec_file, 'r:gz') as tar:
                names = set(tar.getnames())
                self.assertEqual(names, {'manifest.json', 'folinel.sqlite', 'library.sqlite'})
                tar.extractall(extract_dir, filter='data')

            manifest = json.loads((extract_dir / 'manifest.json').read_text(encoding='utf-8'))
            self.assertEqual(manifest['runId'], '11111111-2222-3333-4444-555555555555')

            conn = sqlite3.connect(str(extract_dir / 'folinel.sqlite'))
            try:
                rows = conn.execute('SELECT id, body FROM users ORDER BY id').fetchall()
                self.assertEqual(rows, [(1, 'alice'), (2, 'bob')])
            finally:
                conn.close()

            # 校验 runs 文件已持久化
            saved_runs = backup.load_runs(runs_file)
            self.assertEqual(len(saved_runs), 1)
            self.assertEqual(saved_runs[0]['status'], 'succeeded')

    def test_run_backup_failure_records_error_and_dispatches_alert(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            acc_db = root / 'folinel.sqlite'
            lib_db = root / 'library.sqlite'
            _create_wal_sqlite(acc_db, 'users', [(1, 'alice')])
            _create_wal_sqlite(lib_db, 'articles', [(1, 'doc')])

            runs_file = root / 'backup-runs.json'
            alert_cfg_file = root / 'runtime-alert-config.json'
            alert_cfg_file.write_text(json.dumps({
                'enabled': True,
                'channels': [
                    {
                        'id': 'ch1',
                        'name': 'Hook',
                        'kind': 'webhook',
                        'enabled': True,
                        'minLevel': 'crit',
                        'secret': {'webhookUrl': 'https://hooks.example.test/fail-alert'},
                    }
                ],
            }), encoding='utf-8')

            cfg = {
                'configured': True,
                'enabled': True,
                'provider': 'r2',
                'endpoint': 'https://acc.r2.cloudflarestorage.com',
                'region': 'auto',
                'bucket': 'b',
                'prefix': 'p/',
                'forcePathStyle': True,
                'accessKeyId': 'AK',
                'secretAccessKey': 'SK',
                'encryptionEnabled': False,
                'retentionDays': 7,
                'retentionMaxCount': 5,
            }

            with mock.patch.object(backup.alert_dispatch, 'dispatch_runtime_alerts') as mock_dispatch:
                record = backup.run_backup(
                    cfg=cfg,
                    account_db=str(acc_db),
                    library_db=str(lib_db),
                    runs_file=str(runs_file),
                    work_dir=str(root / 'work'),
                    trigger='scheduled',
                    alert_config_path=str(alert_cfg_file),
                    s3_client=FakeS3Client(fail_put=True),
                )
                self.assertEqual(record['status'], 'failed')
                self.assertIn('s3_put_failed_500', record['error'])
                mock_dispatch.assert_called_once()
                event_arg = mock_dispatch.call_args[0][1]
                self.assertEqual(event_arg['event'], 'folinel_backup_failed')
                self.assertEqual(event_arg['level'], 'crit')


if __name__ == '__main__':
    unittest.main()
