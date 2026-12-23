#!/usr/bin/env python3
"""Folinel 多平台运维告警分发模块（零第三方依赖，供监控与备份脚本共用）。

支持平台：
- feishu（飞书自定义机器人，可选 HMAC-SHA256 签名）
- dingtalk（钉钉自定义机器人，可选 HMAC-SHA256 加签）
- wecom（企业微信群机器人）
- telegram（Telegram Bot API）
- discord（Discord Webhook）
- slack（Slack Incoming Webhook）
- webhook（通用 JSON Webhook，可选 Authorization 请求头）
- email（复用服务端 SMTP_* 环境变量发送 TLS 邮件）
"""
import base64
from email.message import EmailMessage
import hashlib
import hmac
import html
import json
import os
from pathlib import Path
import smtplib
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

SEVERITY_ORDER = {'ok': 0, 'warn': 1, 'crit': 2}


def load_runtime_alert_config(path):
    """安全加载运行时告警配置 JSON；文件缺失或解析失败返回 None。"""
    if not path:
        return None
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
        if not isinstance(data, dict):
            return None
        return data
    except (OSError, ValueError):
        return None


def _feishu_sign(timestamp_sec, secret):
    string_to_sign = f'{timestamp_sec}\n{secret}'.encode('utf-8')
    digest = hmac.new(string_to_sign, digestmod=hashlib.sha256).digest()
    return base64.b64encode(digest).decode('ascii')


def _dingtalk_sign(timestamp_ms, secret):
    string_to_sign = f'{timestamp_ms}\n{secret}'.encode('utf-8')
    digest = hmac.new(
        secret.encode('utf-8'), string_to_sign, digestmod=hashlib.sha256
    ).digest()
    return base64.b64encode(digest).decode('ascii')


def _format_event_lines(event):
    lines = [
        event.get('summary', ''),
        f"时间：{event.get('timestampIso', '')}",
    ]
    for alert in event.get('alerts') or []:
        lvl = str(alert.get('level', 'info')).upper()
        msg = str(alert.get('message', ''))
        lines.append(f'- [{lvl}] {msg}')
    return '\n'.join(line for line in lines if line)


def build_http_request_spec(channel, event, now_sec=None):
    """构建各平台 HTTP 请求参数（纯函数，便于单测验证）。"""
    now_sec = time.time() if now_sec is None else float(now_sec)
    kind = channel.get('kind')
    config = channel.get('config') or {}
    secret = channel.get('secret') or {}
    title = str(event.get('title') or 'Folinel 运维告警')
    level = str(event.get('level') or 'warn')
    content = _format_event_lines(event)
    headers = {'Content-Type': 'application/json; charset=utf-8'}

    if kind == 'feishu':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        template = 'red' if level == 'crit' else ('orange' if level == 'warn' else 'green')
        payload = {
            'msg_type': 'interactive',
            'card': {
                'header': {
                    'template': template,
                    'title': {'tag': 'plain_text', 'content': title},
                },
                'elements': [{'tag': 'markdown', 'content': content}],
            },
        }
        sign_secret = secret.get('signSecret')
        if sign_secret:
            ts = int(now_sec)
            payload['timestamp'] = str(ts)
            payload['sign'] = _feishu_sign(ts, sign_secret)
        return url, headers, payload

    if kind == 'dingtalk':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        sign_secret = secret.get('signSecret')
        if sign_secret:
            ts_ms = int(now_sec * 1000)
            sign = _dingtalk_sign(ts_ms, sign_secret)
            parsed = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            query = [(k, v) for k, v in query if k not in ('timestamp', 'sign')]
            query.append(('timestamp', str(ts_ms)))
            query.append(('sign', sign))
            url = urllib.parse.urlunsplit(
                (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(query), parsed.fragment)
            )
        payload = {
            'msgtype': 'markdown',
            'markdown': {
                'title': title,
                'text': f'### {title}\n\n{content}',
            },
        }
        return url, headers, payload

    if kind == 'wecom':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        payload = {
            'msgtype': 'markdown',
            'markdown': {'content': f'**{title}**\n{content}'},
        }
        return url, headers, payload

    if kind == 'telegram':
        bot_token = secret.get('botToken', '')
        chat_id = config.get('chatId', '')
        if not bot_token or not chat_id:
            raise ValueError('missing_telegram_config')
        base = (config.get('apiBaseUrl') or 'https://api.telegram.org').rstrip('/')
        url = f'{base}/bot{bot_token}/sendMessage'
        text = f'<b>{html.escape(title)}</b>\n{html.escape(content)}'
        payload = {
            'chat_id': chat_id,
            'text': text,
            'parse_mode': 'HTML',
            'disable_web_page_preview': True,
        }
        return url, headers, payload

    if kind == 'discord':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        color = 0xDC2626 if level == 'crit' else (0xD97706 if level == 'warn' else 0x16A34A)
        payload = {
            'embeds': [
                {
                    'title': title,
                    'description': content,
                    'color': color,
                    'timestamp': event.get('timestampIso'),
                }
            ]
        }
        return url, headers, payload

    if kind == 'slack':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        color = '#dc2626' if level == 'crit' else ('#d97706' if level == 'warn' else '#16a34a')
        payload = {
            'text': title,
            'attachments': [{'color': color, 'text': content}],
        }
        return url, headers, payload

    if kind == 'webhook':
        url = secret.get('webhookUrl', '')
        if not url:
            raise ValueError('missing_webhook_url')
        auth = secret.get('authHeader')
        if auth:
            headers['Authorization'] = auth
        payload = {
            'event': event.get('event') or 'folinel_health_alert',
            'kind': event.get('kind') or 'alert',
            'level': level,
            'title': title,
            'summary': event.get('summary') or '',
            'time': int(now_sec),
            'timestamp': event.get('timestampIso'),
            'alerts': event.get('alerts') or [],
            'metrics': event.get('metrics'),
        }
        return url, headers, payload

    raise ValueError(f'unsupported_channel_kind:{kind}')


def _send_smtp_email(recipients, title, text, env=None):
    source = os.environ if env is None else env
    host = source.get('SMTP_HOST', '').strip()
    port = int(source.get('SMTP_PORT', '587') or '587')
    secure = source.get('SMTP_SECURE', '').lower() == 'true'
    user = source.get('SMTP_USER', '').strip()
    password = source.get('SMTP_PASSWORD', '')
    sender = source.get('SMTP_FROM', '').strip()
    if not (host and user and password and sender and recipients):
        raise ValueError('smtp_not_configured')

    msg = EmailMessage()
    msg['Subject'] = title
    msg['From'] = sender
    msg['To'] = ', '.join(recipients)
    msg.set_content(text)
    msg.add_alternative(
        f'<div style="font-family:sans-serif;line-height:1.6">'
        f'<h3>{html.escape(title)}</h3>'
        f'<pre style="white-space:pre-wrap;background:#f8fafc;padding:12px;border-radius:6px">'
        f'{html.escape(text)}</pre></div>',
        subtype='html',
    )

    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    if secure:
        with smtplib.SMTP_SSL(host, port, timeout=10, context=context) as client:
            client.login(user, password)
            client.send_message(msg)
    else:
        with smtplib.SMTP(host, port, timeout=10) as client:
            client.starttls(context=context)
            client.login(user, password)
            client.send_message(msg)


def send_channel_alert(channel, event, now_sec=None, timeout=8, http_sender=None, smtp_env=None):
    """向单个渠道发送告警，不将密钥暴露到异常消息中。"""
    kind = channel.get('kind')
    if kind == 'email':
        recipients = (channel.get('config') or {}).get('recipients') or []
        title = str(event.get('title') or 'Folinel 运维告警')
        text = _format_event_lines(event)
        _send_smtp_email(recipients, title, text, env=smtp_env)
        return {'sent': True, 'status': 200}

    url, headers, payload = build_http_request_spec(channel, event, now_sec=now_sec)
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    if http_sender is not None:
        status, resp_text = http_sender(url, headers, body, timeout)
    else:
        req = urllib.request.Request(url, data=body, headers=headers, method='POST')
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            resp_text = resp.read(16384).decode('utf-8', errors='replace')

    if status < 200 or status >= 300:
        raise RuntimeError(f'http_{status}')
    if kind in ('feishu', 'dingtalk', 'wecom'):
        try:
            parsed = json.loads(resp_text)
            code = parsed.get('errcode', parsed.get('code', parsed.get('StatusCode', 0)))
            if code != 0:
                raise RuntimeError(f'provider_code_{code}')
        except ValueError:
            pass
    elif kind == 'telegram':
        try:
            parsed = json.loads(resp_text)
            if parsed.get('ok') is not True:
                raise RuntimeError('telegram_not_ok')
        except ValueError as exc:
            raise RuntimeError('telegram_invalid_json') from exc
    return {'sent': True, 'status': status}


def dispatch_runtime_alerts(config, event, kind='alert', now_sec=None, http_sender=None, smtp_env=None):
    """按运行时配置筛选符合最低级别的启用渠道并逐一分发。"""
    if not config or not config.get('enabled'):
        return []
    if kind == 'recovered' and not config.get('notifyRecovery', True):
        return []

    event_level = str(event.get('level') or 'ok')
    results = []
    for channel in config.get('channels') or []:
        if not channel.get('enabled', True):
            continue
        min_level = str(channel.get('minLevel') or 'warn')
        if kind != 'recovered' and SEVERITY_ORDER.get(event_level, 0) < SEVERITY_ORDER.get(min_level, 1):
            results.append({
                'channelId': channel.get('id'),
                'name': channel.get('name', ''),
                'kind': channel.get('kind', ''),
                'sent': False,
                'reason': 'below_min_level',
            })
            continue
        try:
            res = send_channel_alert(
                channel, event, now_sec=now_sec, http_sender=http_sender, smtp_env=smtp_env
            )
            results.append({
                'channelId': channel.get('id'),
                'name': channel.get('name', ''),
                'kind': channel.get('kind', ''),
                'sent': True,
                'status': res.get('status', 200),
            })
        except Exception as exc:  # noqa: BLE001 — 单渠道异常不影响其他渠道发送
            results.append({
                'channelId': channel.get('id'),
                'name': channel.get('name', ''),
                'kind': channel.get('kind', ''),
                'sent': False,
                'error': type(exc).__name__,
            })
    return results


def write_shared_status(path, payload):
    """原子写入状态摘要文件并继承父目录属主（使 folinel 用户可读）。"""
    if not path:
        return
    target = Path(path)
    parent = target.parent
    if not parent.exists():
        return
    tmp = parent / f'.{target.name}.{os.getpid()}.tmp'
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    os.chmod(tmp, 0o600)
    try:
        st = parent.stat()
        os.chown(tmp, st.st_uid, st.st_gid)
    except PermissionError:
        pass
    os.replace(tmp, target)
