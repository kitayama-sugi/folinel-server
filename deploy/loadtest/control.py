"""隔离压测实例控制器；只允许操作带标记的专用临时目录和测试 unit。"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import time
import urllib.request

UNITS = ['folinel-loadtest-api', 'folinel-loadtest-crdt', 'folinel-loadtest-caddy']
PORTS = (18787, 18790, 18843)


def checked_root(value):
    path = Path(value)
    if not re.fullmatch(r'/var/tmp/folinel-loadtest-[0-9a-f]{12}', str(path)):
        raise ValueError('不是允许的隔离目录')
    if path.is_symlink() or not path.is_dir():
        raise ValueError('隔离目录不存在或是链接')
    if (path / '.loadtest-owner').read_text().strip() != 'folinel-loadtest-v1':
        raise ValueError('隔离目录缺少正确标记')
    return path


def run(root, command, env=None, cwd=None):
    with (root / 'setup.log').open('a') as log:
        result = subprocess.run(command, cwd=cwd or root / 'source', env=env,
                                stdout=log, stderr=log)
    if result.returncode:
        raise RuntimeError(f'隔离命令失败：{Path(command[0]).name}，见 setup.log')


def health(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def units_status(names):
    result = {}
    for name in names:
        output = subprocess.run(
            ['systemctl', 'show', name, '-p', 'MainPID', '-p', 'ActiveState',
             '-p', 'MemoryCurrent', '-p', 'CPUUsageNSec'],
            capture_output=True, text=True, check=False).stdout
        result[name] = dict(line.split('=', 1) for line in output.splitlines() if '=' in line)
    return result


def start_unit(root, name, command, memory):
    subprocess.run([
        'systemd-run', '--collect', '--unit', name,
        '--property', f'WorkingDirectory={root / "source"}',
        '--property', f'EnvironmentFile={root / "test.env"}',
        '--property', f'MemoryMax={memory}', '--property', 'Nice=10',
        '--property', 'RuntimeMaxSec=7200', '--property', 'TimeoutStopSec=15',
        '--property', 'LimitNOFILE=16384', '--property', 'TasksMax=4096',
        '--property', 'UMask=0077', *command], check=True)


def stop():
    subprocess.run(['systemctl', 'stop', *UNITS], check=False, capture_output=True)


def setup(root, source_ip, users=1000):
    if isinstance(users, bool) or not isinstance(users, int) or not 1 <= users <= 4000:
        raise ValueError('隔离账号数必须为 1–4000')
    sse_limit = max(2500, users * 2 + 500)
    # 必须来自本次 SSH 连接，不放开公网来源，也不修改现有 Caddy 或防火墙。
    import ipaddress
    source_ip = str(ipaddress.ip_address(source_ip))
    for port in PORTS:
        with socket.socket() as listener:
            listener.bind(('0.0.0.0', port))
    for name in UNITS:
        if units_status([name])[name].get('ActiveState') == 'active':
            raise RuntimeError('已有测试 unit，拒绝覆盖')
    if (root / 'data').exists():
        raise RuntimeError('测试数据目录已存在，拒绝重新初始化')
    (root / 'data').mkdir(mode=0o700)
    (root / 'caddy-state').mkdir(mode=0o700)
    (root / 'baseline.json').write_text(json.dumps(units_status(
        ['lateron.service', 'lateron-crdt.service', 'caddy.service'])))
    source = root / 'source'
    env = {
        'NODE_ENV': 'production', 'API_PORT': '18787', 'API_HOST': '127.0.0.1',
        'SQLITE_DATABASE_PATH': str(root / 'data/accounts.sqlite'),
        'BETTER_AUTH_SECRET': secrets.token_urlsafe(48),
        'BETTER_AUTH_URL': 'http://127.0.0.1:18787',
        'BETTER_AUTH_TRUSTED_ORIGINS': 'http://127.0.0.1:18787',
        'SMTP_HOST': '127.0.0.1', 'SMTP_PORT': '465', 'SMTP_USER': 'loadtest',
        'SMTP_PASSWORD': secrets.token_urlsafe(32), 'SMTP_FROM': 'noreply@whispera.ink',
        'CRDT_DATABASE_PATH': str(root / 'data/library.sqlite'), 'CRDT_PORT': '18790',
        'CRDT_MAX_GLOBAL_SSE': str(sse_limit),
        'CRDT_AUTH_URL': 'http://127.0.0.1:18787/api/v1/account/library/crdt-access',
        'XDG_CONFIG_HOME': str(root / 'caddy-state'),
        'FOLINEL_LOADTEST_ROOT': str(root),
        'FOLINEL_LOADTEST_USERS': str(users),
    }
    env_path = root / 'test.env'
    env_path.write_text(''.join(f'{key}={value}\n' for key, value in env.items()))
    env_path.chmod(0o600)
    build_env = {**os.environ, **env}
    # 不从正式环境文件复制配置；只安装锁定的现有依赖。
    bun = shutil.which('bun') or '/root/.bun/bin/bun'
    run(root, [bun, 'install', '--frozen-lockfile', '--production', '--filter', '@folinel/api'], build_env)
    run(root, [bun, '--env-file=' + str(env_path), 'apps/api/scripts/init-sqlite.ts'], build_env)
    run(root, [bun, '--env-file=' + str(env_path), 'deploy/loadtest/seed.ts'], build_env)
    dart_dir = source / 'apps/crdt_sync'
    run(root, ['dart', 'pub', 'get', '--enforce-lockfile'], build_env, cwd=dart_dir)
    run(root, ['dart', 'build', 'cli'], build_env, cwd=dart_dir)
    binary = source / 'apps/crdt_sync/build/cli/linux_x64/bundle/bin/crdt_sync'
    run(root, [str(binary), 'init'], build_env)
    run(root, [str(binary), 'check'], build_env)
    caddyfile = (source / 'deploy/Caddyfile').read_text()
    api_fragment = '(folinel_api) {'
    snippet = api_fragment + caddyfile.split(api_fragment, 1)[1].split('api.whispera.ink {', 1)[0]
    snippet = snippet.replace('127.0.0.1:8790', '127.0.0.1:18790').replace('127.0.0.1:8787', '127.0.0.1:18787')
    config = root / 'Caddyfile'
    config.write_text('''{
    admin off
    auto_https disable_redirects
    skip_install_trust
}
''' + snippet + f'''https://72.18.200.218:18843 {{
    tls internal
    @allowed remote_ip {source_ip} 127.0.0.1
    handle @allowed {{
        import folinel_api
    }}
    handle {{
        respond 403
    }}
}}
''')
    run(root, ['caddy', 'validate', '--config', str(config)], build_env)
    try:
        start_unit(root, UNITS[0], [bun, 'apps/api/src/index.ts'], '512M')
        start_unit(root, UNITS[1], [str(binary)], '1536M')
        start_unit(root, UNITS[2], ['caddy', 'run', '--config', str(config)], '1024M')
        for _ in range(60):
            if health('http://127.0.0.1:18787/health') and health('http://127.0.0.1:18790/health'):
                roots = list((root / 'caddy-state').rglob('root.crt'))
                if roots:
                    shutil.copyfile(roots[0], root / 'ca.crt')
                    print(json.dumps({'ready': True, 'root': str(root), 'sseLimit': sse_limit,
                                      'seededUsers': users}), flush=True)
                    return
            time.sleep(1)
        raise RuntimeError('隔离服务未就绪')
    except BaseException:
        stop()
        raise


def cpu_ticks():
    values = [int(value) for value in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
    return sum(values), values[3] + values[4]


def memory_available():
    info = dict((parts[0].rstrip(':'), int(parts[1]))
                for line in Path('/proc/meminfo').read_text().splitlines()
                if len(parts := line.split()) >= 2)
    return info['MemAvailable'] * 1024


def latest_metrics(unit, event):
    result = subprocess.run(['journalctl', '-u', unit, '--since', '2 min ago',
                             '-g', event, '-n', '1', '-o', 'cat', '--no-pager'],
                            capture_output=True, text=True, check=False)
    try:
        value = json.loads(result.stdout)
        return {key: item for key, item in value.items() if isinstance(item, (int, float))}
    except (ValueError, AttributeError):
        return {}


def watch(root, seconds):
    baseline = json.loads((root / 'baseline.json').read_text())
    previous = cpu_ticks()
    high_cpu = unhealthy = 0
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        time.sleep(10)
        current = cpu_ticks()
        delta = current[0] - previous[0]
        cpu = 100 * (1 - (current[1] - previous[1]) / max(delta, 1))
        previous = current
        available = memory_available()
        production = units_status(list(baseline))
        same_pids = all(production[name].get('MainPID') == record.get('MainPID')
                        and production[name].get('ActiveState') == 'active'
                        for name, record in baseline.items())
        healthy = health('http://127.0.0.1:8787/health') and health('http://127.0.0.1:8790/health')
        high_cpu = high_cpu + 1 if cpu > 85 else 0
        unhealthy = unhealthy + 1 if not healthy else 0
        reason = None
        if available < 768 * 1024 * 1024:
            reason = 'server_low_memory'
        elif high_cpu >= 3:
            reason = 'server_sustained_high_cpu'
        elif not same_pids:
            reason = 'production_process_changed'
        elif unhealthy >= 2:
            reason = 'production_health_failed'
        tests = units_status(UNITS)
        if any(item.get('ActiveState') != 'active' for item in tests.values()):
            reason = 'test_process_not_active'
        record = {'time': time.time(), 'cpuPercent': round(cpu, 2),
                  'availableBytes': available, 'productionHealthy': healthy,
                  'productionPidsUnchanged': same_pids,
                  'testServices': tests, 'stopReason': reason,
                  'crdtMetrics': latest_metrics('folinel-loadtest-crdt', 'crdt_metrics'),
                  'sqliteMetrics': latest_metrics('folinel-loadtest-api', 'sqlite_metrics')}
        print(json.dumps(record), flush=True)
        if reason:
            (root / 'STOP').write_text(reason)
            stop()
            return


def cleanup(root):
    stop()
    remaining = units_status(UNITS)
    if any(record.get('ActiveState') == 'active' for record in remaining.values()):
        raise RuntimeError('测试 unit 仍在运行，拒绝删除')
    baseline = json.loads((root / 'baseline.json').read_text()) if (root / 'baseline.json').exists() else {}
    current = units_status(list(baseline))
    same = all(current[name].get('MainPID') == value.get('MainPID') for name, value in baseline.items())
    # 删除的只能是有独立标记的测试根目录；不会匹配 /var/lib 或 /opt/folinel。
    shutil.rmtree(root)
    print(json.dumps({'cleaned': True, 'productionPidsUnchanged': same,
                      'productionApiHealthy': health('http://127.0.0.1:8787/health'),
                      'productionCrdtHealthy': health('http://127.0.0.1:8790/health')}), flush=True)


def start_existing(root):
    if (root / 'STOP').exists():
        raise RuntimeError('安全保护已触发，拒绝直接重启')
    if not (root / 'test.env').is_file() or not (root / 'data/library.sqlite').is_file():
        raise RuntimeError('隔离实例未完整初始化')
    bun = shutil.which('bun') or '/root/.bun/bin/bun'
    binary = root / 'source/apps/crdt_sync/build/cli/linux_x64/bundle/bin/crdt_sync'
    try:
        start_unit(root, UNITS[0], [bun, 'apps/api/src/index.ts'], '512M')
        start_unit(root, UNITS[1], [str(binary)], '1536M')
        start_unit(root, UNITS[2], ['caddy', 'run', '--config', str(root / 'Caddyfile')], '1024M')
        for _ in range(30):
            if health('http://127.0.0.1:18787/health') and health('http://127.0.0.1:18790/health'):
                print(json.dumps({'restartedTestOnly': True}), flush=True)
                return
            time.sleep(1)
        raise RuntimeError('隔离实例重启未就绪')
    except BaseException:
        stop()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['setup', 'start', 'watch', 'cleanup', 'status'])
    parser.add_argument('root')
    parser.add_argument('--source-ip')
    parser.add_argument('--seconds', type=int, default=7200)
    parser.add_argument('--users', type=int, default=1000)
    args = parser.parse_args()
    root = checked_root(args.root)
    if args.action == 'setup':
        if not args.source_ip:
            parser.error('setup 必须指定本次 SSH 来源 IP')
        setup(root, args.source_ip, args.users)
    elif args.action == 'start':
        start_existing(root)
    elif args.action == 'watch':
        watch(root, args.seconds)
    elif args.action == 'cleanup':
        cleanup(root)
    else:
        print(json.dumps(units_status(UNITS)))


if __name__ == '__main__':
    main()
