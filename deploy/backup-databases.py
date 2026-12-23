#!/usr/bin/env python3
"""Folinel S3 兼容异地 SQLite 在线热备份脚本（零第三方依赖）。

核心能力：
1. 使用 SQLite 官方在线 Backup API 对 folinel.sqlite 与 library.sqlite 进行 WAL 安全热备，
   备份过程中不阻塞读写，并对快照执行 PRAGMA quick_check 完整性校验。
2. 归档为 tar.gz，可选使用 OpenSSL AES-256-CBC + PBKDF2-HMAC-SHA256 加密（通过管道 fd 传口令）。
3. 原生实现 AWS Signature Version 4（S3 SigV4），兼容 Cloudflare R2、阿里云 OSS、腾讯云 COS、
   AWS S3、MinIO 等任意 S3 兼容存储，支持 Path-Style 与 Virtual-Hosted-Style。
4. 按保留天数与最大保留份数自动清理旧备份（仅清理本脚本命名的对象，且至少保留最新 1 份）。
5. 维护最近 50 次执行历史供管理后台展示，失败时自动复用 alert_dispatch 发送告警。
"""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
import alert_dispatch  # noqa: E402

BACKUP_NAME_PREFIX = 'folinel-backup-'
MAX_RUN_HISTORY = 50


def normalize_prefix(prefix):
    cleaned = (prefix or '').strip().lstrip('/')
    if cleaned and not cleaned.endswith('/'):
        cleaned += '/'
    return cleaned


def _uri_encode(text, safe='/'):
    return urllib.parse.quote(str(text), safe=safe)


def _hmac_sha256(key_bytes, msg):
    return hmac.new(key_bytes, msg.encode('utf-8'), hashlib.sha256).digest()


def _signing_key(secret_key, date_stamp, region, service='s3'):
    k_date = _hmac_sha256(('AWS4' + secret_key).encode('utf-8'), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, service)
    return _hmac_sha256(k_service, 'aws4_request')


def build_s3_request(
    *,
    method,
    endpoint,
    region,
    bucket,
    access_key_id,
    secret_access_key,
    key='',
    query_params=None,
    body=b'',
    content_type=None,
    force_path_style=True,
    now_dt=None,
):
    """构造带 AWS SigV4 签名的 S3 HTTP 请求（纯函数，便于单测）。"""
    now_dt = now_dt or datetime.now(timezone.utc)
    amz_date = now_dt.strftime('%Y%m%dT%H%M%SZ')
    date_stamp = now_dt.strftime('%Y%m%d')

    parsed = urllib.parse.urlsplit(endpoint.rstrip('/'))
    scheme = parsed.scheme or 'https'
    base_host = parsed.netloc
    base_path = parsed.path.rstrip('/')
    clean_key = key.lstrip('/')

    if force_path_style:
        host = base_host
        raw_path = f'{base_path}/{bucket}' + (f'/{clean_key}' if clean_key else '')
    else:
        host = f'{bucket}.{base_host}'
        raw_path = f'{base_path}/' + clean_key if clean_key else f'{base_path}/'

    canonical_uri = _uri_encode(raw_path, safe='/-_.~')
    if not canonical_uri.startswith('/'):
        canonical_uri = '/' + canonical_uri

    params = sorted((str(k), str(v)) for k, v in (query_params or {}).items())
    canonical_querystring = '&'.join(
        f'{_uri_encode(k, safe="-_.~")}={_uri_encode(v, safe="-_.~")}' for k, v in params
    )

    payload_hash = hashlib.sha256(body).hexdigest()
    headers = {
        'host': host,
        'x-amz-content-sha256': payload_hash,
        'x-amz-date': amz_date,
    }
    if content_type:
        headers['content-type'] = content_type

    signed_keys = sorted(headers.keys())
    canonical_headers = ''.join(f'{k}:{headers[k].strip()}\n' for k in signed_keys)
    signed_headers = ';'.join(signed_keys)

    canonical_request = '\n'.join([
        method.upper(),
        canonical_uri,
        canonical_querystring,
        canonical_headers,
        signed_headers,
        payload_hash,
    ])
    credential_scope = f'{date_stamp}/{region}/s3/aws4_request'
    string_to_sign = '\n'.join([
        'AWS4-HMAC-SHA256',
        amz_date,
        credential_scope,
        hashlib.sha256(canonical_request.encode('utf-8')).hexdigest(),
    ])
    signature = hmac.new(
        _signing_key(secret_access_key, date_stamp, region, 's3'),
        string_to_sign.encode('utf-8'),
        hashlib.sha256,
    ).hexdigest()

    authorization = (
        f'AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, '
        f'SignedHeaders={signed_headers}, Signature={signature}'
    )

    request_headers = {
        'Host': host,
        'X-Amz-Date': amz_date,
        'X-Amz-Content-Sha256': payload_hash,
        'Authorization': authorization,
    }
    if content_type:
        request_headers['Content-Type'] = content_type

    url = f'{scheme}://{host}{canonical_uri}'
    if canonical_querystring:
        url = f'{url}?{canonical_querystring}'
    return url, request_headers


class S3Client:
    def __init__(self, cfg, timeout=120, requester=None):
        self.endpoint = cfg['endpoint']
        self.region = cfg['region']
        self.bucket = cfg['bucket']
        self.access_key_id = cfg['accessKeyId']
        self.secret_access_key = cfg['secretAccessKey']
        self.force_path_style = bool(cfg.get('forcePathStyle', True))
        self.timeout = timeout
        self._requester = requester

    def _send(self, method, key='', query_params=None, body=b'', content_type=None):
        url, headers = build_s3_request(
            method=method,
            endpoint=self.endpoint,
            region=self.region,
            bucket=self.bucket,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            key=key,
            query_params=query_params,
            body=body,
            content_type=content_type,
            force_path_style=self.force_path_style,
        )
        if self._requester is not None:
            return self._requester(method, url, headers, body, self.timeout)

        req = urllib.request.Request(url, data=body if method in ('PUT', 'POST') else None, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            detail = ''
            try:
                detail = exc.read(4096).decode('utf-8', errors='replace')
            except OSError:
                pass
            raise RuntimeError(f's3_http_{exc.code}: {detail[:200]}') from exc

    def put_file(self, key, file_path, content_type='application/octet-stream'):
        data = Path(file_path).read_bytes()
        status, _ = self._send('PUT', key=key, body=data, content_type=content_type)
        if status < 200 or status >= 300:
            raise RuntimeError(f's3_put_failed_{status}')

    def list_objects(self, prefix):
        objects = []
        token = None
        while True:
            params = {'list-type': '2', 'prefix': prefix, 'max-keys': '1000'}
            if token:
                params['continuation-token'] = token
            status, body = self._send('GET', query_params=params)
            if status < 200 or status >= 300:
                raise RuntimeError(f's3_list_failed_{status}')
            root = ET.fromstring(body)
            ns = ''
            if root.tag.startswith('{'):
                ns = root.tag.split('}')[0] + '}'
            for item in root.findall(f'{ns}Contents'):
                key_el = item.find(f'{ns}Key')
                mod_el = item.find(f'{ns}LastModified')
                size_el = item.find(f'{ns}Size')
                if key_el is None or not key_el.text:
                    continue
                objects.append({
                    'key': key_el.text,
                    'lastModified': mod_el.text if mod_el is not None else '',
                    'size': int(size_el.text) if size_el is not None and size_el.text else 0,
                })
            truncated_el = root.find(f'{ns}IsTruncated')
            next_el = root.find(f'{ns}NextContinuationToken')
            if truncated_el is not None and truncated_el.text == 'true' and next_el is not None and next_el.text:
                token = next_el.text
            else:
                break
        return objects

    def delete_object(self, key):
        status, _ = self._send('DELETE', key=key)
        if status not in (200, 202, 204):
            raise RuntimeError(f's3_delete_failed_{status}')


def select_objects_to_prune(objects, full_prefix, retention_days, retention_max_count, now_ts=None):
    """根据保留天数与最大份数计算待删除的旧备份键，始终至少保留最新 1 份。"""
    now_ts = time.time() if now_ts is None else float(now_ts)
    cutoff = now_ts - max(1, int(retention_days)) * 86400
    max_keep = max(1, int(retention_max_count))

    managed = []
    for obj in objects:
        key = obj.get('key', '')
        name = key[len(full_prefix):] if key.startswith(full_prefix) else ''
        if not name.startswith(BACKUP_NAME_PREFIX):
            continue
        if not (name.endswith('.tar.gz') or name.endswith('.tar.gz.enc')):
            continue
        lm = obj.get('lastModified', '')
        try:
            ts = datetime.fromisoformat(lm.replace('Z', '+00:00')).timestamp()
        except ValueError:
            ts = 0.0
        managed.append((ts, key))

    managed.sort(key=lambda pair: (pair[0], pair[1]), reverse=True)
    to_delete = []
    for idx, (ts, key) in enumerate(managed):
        if idx == 0:
            continue  # 永远保留最新 1 份
        if idx >= max_keep or (ts > 0 and ts < cutoff):
            to_delete.append(key)
    return to_delete


def snapshot_sqlite_database(src_path, dst_path):
    """使用 SQLite 在线 Backup API 热备单个数据库并执行 quick_check 完整性校验。"""
    src = Path(src_path)
    dst = Path(dst_path)
    if not src.exists():
        raise FileNotFoundError(f'database_missing:{src.name}')

    wal_path = Path(f'{src_path}-wal')
    wal_bytes = wal_path.stat().st_size if wal_path.exists() else 0
    src_bytes = src.stat().st_size

    src_uri = f'file:{urllib.parse.quote(str(src.resolve()))}?mode=ro'
    src_conn = sqlite3.connect(src_uri, uri=True, timeout=30.0)
    dst_conn = sqlite3.connect(str(dst))
    try:
        src_conn.backup(dst_conn, pages=256, sleep=0.05)
        dst_conn.commit()
        check = dst_conn.execute('PRAGMA quick_check').fetchall()
        if not check or check[0][0] != 'ok':
            raise RuntimeError(f'sqlite_integrity_failed:{src.name}')
    finally:
        dst_conn.close()
        src_conn.close()

    os.chmod(dst, 0o600)
    return {
        'name': src.name,
        'sourceBytes': src_bytes,
        'walBytes': wal_bytes,
        'snapshotBytes': dst.stat().st_size,
    }


def encrypt_archive_openssl(src_path, dst_path, passphrase):
    """通过 OpenSSL AES-256-CBC + PBKDF2 加密归档；口令通过独立只读 pipe 传入，不落进程参数。"""
    r_fd, w_fd = os.pipe()
    try:
        os.write(w_fd, (passphrase + '\n').encode('utf-8'))
        os.close(w_fd)
        w_fd = -1
        proc = subprocess.run(
            [
                'openssl', 'enc', '-aes-256-cbc', '-pbkdf2', '-iter', '200000',
                '-salt', '-md', 'sha256',
                '-in', str(src_path),
                '-out', str(dst_path),
                '-pass', f'fd:{r_fd}',
            ],
            pass_fds=(r_fd,),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
            timeout=300,
        )
        if proc.returncode != 0:
            raise RuntimeError('openssl_encrypt_failed')
    finally:
        if r_fd >= 0:
            os.close(r_fd)
        if w_fd >= 0:
            os.close(w_fd)
    os.chmod(dst_path, 0o600)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fp:
        while True:
            chunk = fp.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_runs(path):
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        if isinstance(data, dict) and isinstance(data.get('runs'), list):
            return data['runs']
    except (OSError, ValueError):
        pass
    return []


def upsert_run(path, record):
    runs = load_runs(path)
    replaced = False
    for i, item in enumerate(runs):
        if item.get('id') == record.get('id'):
            runs[i] = record
            replaced = True
            break
    if not replaced:
        runs.insert(0, record)
    runs = runs[:MAX_RUN_HISTORY]
    alert_dispatch.write_shared_status(path, {'version': 1, 'runs': runs})


def should_run_scheduled(cfg, runs, now_ts):
    if not cfg.get('enabled'):
        return False
    interval_sec = max(1, int(cfg.get('intervalHours', 24))) * 3600
    last_ok = 0.0
    for item in runs:
        if item.get('status') == 'succeeded' and item.get('trigger') == 'scheduled':
            try:
                ts = datetime.fromisoformat(
                    str(item.get('startedAt', '')).replace('Z', '+00:00')
                ).timestamp()
                last_ok = max(last_ok, ts)
            except ValueError:
                pass
    if last_ok <= 0:
        return True
    # 留 120 秒宽限，避免 systemd timer 轻微抖动导致错过整点窗口
    return (now_ts - last_ok) >= max(60, interval_sec - 120)


def run_backup(
    *,
    cfg,
    account_db,
    library_db,
    runs_file,
    work_dir,
    trigger='scheduled',
    run_id=None,
    alert_config_path=None,
    s3_client=None,
):
    run_id = run_id or str(uuid.uuid4())
    started_ts = time.time()
    started_iso = datetime.fromtimestamp(started_ts, tz=timezone.utc).strftime(
        '%Y-%m-%dT%H:%M:%SZ'
    )
    encrypted = bool(cfg.get('encryptionEnabled') and cfg.get('passphrase'))
    record = {
        'id': run_id,
        'trigger': trigger,
        'status': 'running',
        'startedAt': started_iso,
        'finishedAt': None,
        'durationMs': None,
        'objectKey': None,
        'sizeBytes': None,
        'sha256': None,
        'encrypted': encrypted,
        'databases': [],
        'prunedCount': 0,
        'error': None,
    }
    upsert_run(runs_file, record)

    tmp_dir = None
    try:
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        tmp_dir = Path(tempfile.mkdtemp(prefix='folinel-backup-', dir=str(work_dir)))
        os.chmod(tmp_dir, 0o700)

        db_infos = []
        snapshot_files = []
        for label, db_path in (('folinel.sqlite', account_db), ('library.sqlite', library_db)):
            if not db_path:
                continue
            dst_db = tmp_dir / label
            info = snapshot_sqlite_database(db_path, dst_db)
            db_infos.append(info)
            snapshot_files.append((label, dst_db))

        if not snapshot_files:
            raise RuntimeError('no_databases_configured')

        stamp = datetime.fromtimestamp(started_ts, tz=timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        short_id = run_id.replace('-', '')[:8]
        archive_name = f'{BACKUP_NAME_PREFIX}{stamp}-{short_id}.tar.gz'
        archive_path = tmp_dir / archive_name

        manifest = {
            'version': 1,
            'runId': run_id,
            'trigger': trigger,
            'createdAt': started_iso,
            'databases': db_infos,
        }
        manifest_path = tmp_dir / 'manifest.json'
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')

        with tarfile.open(archive_path, 'w:gz', compresslevel=6) as tar:
            tar.add(manifest_path, arcname='manifest.json')
            for arc_name, file_path in snapshot_files:
                tar.add(file_path, arcname=arc_name)
        os.chmod(archive_path, 0o600)

        upload_path = archive_path
        upload_name = archive_name
        content_type = 'application/gzip'
        if encrypted:
            upload_name = f'{archive_name}.enc'
            upload_path = tmp_dir / upload_name
            encrypt_archive_openssl(archive_path, upload_path, cfg['passphrase'])
            content_type = 'application/octet-stream'

        digest = sha256_file(upload_path)
        size_bytes = upload_path.stat().st_size

        prefix = normalize_prefix(cfg.get('prefix', ''))
        object_key = f'{prefix}{upload_name}'

        client = s3_client or S3Client(cfg)
        client.put_file(object_key, upload_path, content_type=content_type)

        pruned = 0
        try:
            objects = client.list_objects(prefix)
            stale_keys = select_objects_to_prune(
                objects,
                full_prefix=prefix,
                retention_days=cfg.get('retentionDays', 14),
                retention_max_count=cfg.get('retentionMaxCount', 30),
                now_ts=time.time(),
            )
            for stale_key in stale_keys:
                if stale_key == object_key:
                    continue
                client.delete_object(stale_key)
                pruned += 1
        except Exception:  # noqa: BLE001 — 清理失败不回滚已成功上传的备份
            pass

        finished_ts = time.time()
        record.update({
            'status': 'succeeded',
            'finishedAt': datetime.fromtimestamp(finished_ts, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'durationMs': int((finished_ts - started_ts) * 1000),
            'objectKey': object_key,
            'sizeBytes': size_bytes,
            'sha256': digest,
            'databases': db_infos,
            'prunedCount': pruned,
            'error': None,
        })
        upsert_run(runs_file, record)
        return record
    except Exception as exc:  # noqa: BLE001
        finished_ts = time.time()
        error_text = str(exc)[:300] or type(exc).__name__
        record.update({
            'status': 'failed',
            'finishedAt': datetime.fromtimestamp(finished_ts, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'durationMs': int((finished_ts - started_ts) * 1000),
            'error': error_text,
        })
        upsert_run(runs_file, record)

        # 备份失败时自动通过已配置的多平台告警渠道通知运维
        if alert_config_path:
            alert_cfg = alert_dispatch.load_runtime_alert_config(alert_config_path)
            if alert_cfg and alert_cfg.get('enabled'):
                alert_dispatch.dispatch_runtime_alerts(
                    alert_cfg,
                    {
                        'event': 'folinel_backup_failed',
                        'kind': 'alert',
                        'level': 'crit',
                        'title': 'Folinel 数据库异地备份失败',
                        'summary': f'触发方式：{trigger}，备份任务执行失败，请及时排查对象存储与磁盘状态。',
                        'timestampIso': record['finishedAt'],
                        'alerts': [
                            {
                                'level': 'crit',
                                'code': 'backup_failed',
                                'message': f'错误摘要：{error_text}',
                            }
                        ],
                    },
                    kind='alert',
                    now_sec=finished_ts,
                )
        return record
    finally:
        if tmp_dir and tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', default='/var/lib/folinel/runtime-backup-config.json')
    parser.add_argument('--trigger-file', default='/var/lib/folinel/backup-trigger.json')
    parser.add_argument('--runs-file', default='/var/lib/folinel/backup-runs.json')
    parser.add_argument('--alert-config', default='/var/lib/folinel/runtime-alert-config.json')
    parser.add_argument('--account-db', default='/var/lib/folinel/folinel.sqlite')
    parser.add_argument('--library-db', default='/var/lib/folinel-crdt/library.sqlite')
    parser.add_argument('--work-dir', default='/var/lib/folinel-backup')
    parser.add_argument('--force', action='store_true', help='忽略定时周期检查立即执行一次备份')
    args = parser.parse_args()

    work_dir = Path(args.work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    lock_path = work_dir / 'backup.lock'
    with open(lock_path, 'w', encoding='utf-8') as lock_fp:
        try:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({'event': 'folinel_backup_skipped', 'reason': 'already_running'}))
            return

        manual_trigger = None
        trigger_path = Path(args.trigger_file)
        if trigger_path.exists():
            try:
                manual_trigger = json.loads(trigger_path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                manual_trigger = {}
            try:
                trigger_path.unlink()
            except OSError:
                pass

        cfg = alert_dispatch.load_runtime_alert_config(args.config)
        if not cfg or not cfg.get('configured'):
            if manual_trigger is not None:
                print(json.dumps({'event': 'folinel_backup_skipped', 'reason': 'not_configured'}))
            return

        if manual_trigger is not None:
            trigger = 'manual'
            run_id = manual_trigger.get('runId') or str(uuid.uuid4())
        elif args.force:
            trigger = 'manual'
            run_id = str(uuid.uuid4())
        else:
            runs = load_runs(args.runs_file)
            if not should_run_scheduled(cfg, runs, time.time()):
                print(json.dumps({'event': 'folinel_backup_skipped', 'reason': 'not_due'}))
                return
            trigger = 'scheduled'
            run_id = str(uuid.uuid4())

        result = run_backup(
            cfg=cfg,
            account_db=args.account_db,
            library_db=args.library_db,
            runs_file=args.runs_file,
            work_dir=args.work_dir,
            trigger=trigger,
            run_id=run_id,
            alert_config_path=args.alert_config,
        )
        print(json.dumps({'event': 'folinel_backup_done', 'run': result}, ensure_ascii=False))
        if result.get('status') != 'succeeded':
            sys.exit(1)


if __name__ == '__main__':
    main()
