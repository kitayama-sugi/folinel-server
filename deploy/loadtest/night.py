"""从本机一次性准备、运行并清理同机隔离压测，不依赖 AI。"""
import argparse
import json
import math
from pathlib import Path
import secrets
import shlex
import shutil
import signal
import subprocess
import sys

HOST = 'root@72.18.200.218'
PROJECT = Path(__file__).resolve().parents[2]
SSH = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', HOST]


def loss_rates(value):
    try:
        rates = [float(item) for item in value.split(',')]
    except ValueError as error:
        raise argparse.ArgumentTypeError('丢包率必须是逗号分隔的数字') from error
    if not rates or rates[0] != 0 or any(not math.isfinite(x) or not 0 <= x <= 100 for x in rates):
        raise argparse.ArgumentTypeError('丢包率必须从 0 开始，范围为 0–100')
    if any(a >= b for a, b in zip(rates, rates[1:])):
        raise argparse.ArgumentTypeError('丢包率必须严格递增')
    return rates


def validate_plan(plans):
    if not isinstance(plans, list) or not 1 <= len(plans) <= 30:
        raise ValueError('计划必须含 1–30 档')
    allowed = {'users', 'seconds', 'interval', 'ramp-seconds', 'scenario',
               'max-inflight', 'connect-concurrency', 'loss-percent'}
    for plan in plans:
        if not isinstance(plan, dict) or set(plan) - allowed:
            raise ValueError('计划包含未知字段')
        for key, low, high in [('users', 1, 4000), ('seconds', 10, 3600),
                               ('max-inflight', 1, 64), ('connect-concurrency', 1, 16)]:
            value = plan.get(key)
            if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
                raise ValueError(f'{key} 超出隔离测试范围 {low}–{high}')
        for key, low, high in [('interval', 0.5, 300), ('ramp-seconds', 0, 600),
                               ('loss-percent', 0, 100)]:
            value = plan.get(key, 0)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
                raise ValueError(f'{key} 无效')
        if plan.get('scenario') != 'mixed':
            raise ValueError('复跑入口只接受真实双设备 mixed 场景')
    return plans


def checked_output(value):
    output = Path(value).expanduser().resolve()
    if output == PROJECT or PROJECT in output.parents:
        raise ValueError('输出目录必须在源码仓库外，防止凭据进入 Git')
    if output.exists():
        raise ValueError('输出目录已存在，请使用新的目录，不能覆盖旧报告')
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, help='仓库外的新目录，自动设为 0700')
    parser.add_argument('--users', type=int, default=1000)
    parser.add_argument('--seconds', type=int, default=2400)
    parser.add_argument('--interval', type=float, default=30)
    parser.add_argument('--ramp-seconds', type=float, default=240)
    parser.add_argument('--loss-rates', type=loss_rates, help='例如 0,1,3,5,10；仅客户端发送方向')
    parser.add_argument('--plan', help='可选分档 JSON；最大 4000 账号／8000 SSE')
    parser.add_argument('--probe', action='store_true', help='质量退化继续升档；资源和正式服务保护不放宽')
    args = parser.parse_args()
    try:
        output = checked_output(args.output)
        if args.plan:
            plans = json.loads(Path(args.plan).read_text())
        else:
            plan = {'users': args.users, 'seconds': args.seconds, 'interval': args.interval,
                    'ramp-seconds': args.ramp_seconds, 'scenario': 'mixed',
                    'max-inflight': 64, 'connect-concurrency': 8}
            plans = [{**plan, 'loss-percent': rate} for rate in args.loss_rates] if args.loss_rates else [plan]
        validate_plan(plans)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    netem = any('loss-percent' in plan for plan in plans)
    if netem:
        for tool in ['slirp4netns', 'unshare', 'ip']:
            if not shutil.which(tool):
                parser.error(f'缺少 {tool}；请先在终端安装，勿向聊天发送密码')
        if not (shutil.which('tc') or Path('/usr/sbin/tc').is_file()):
            parser.error('缺少 tc，请在终端执行 sudo apt install iproute2')
    for tool in ['git', 'ssh', 'scp', 'dart']:
        if not shutil.which(tool):
            parser.error(f'缺少工具 {tool}')
    output.mkdir(parents=True, mode=0o700)
    root = '/var/tmp/folinel-loadtest-' + secrets.token_hex(6)
    created = False
    child = None
    interrupted = False
    result = {'remoteRoot': root, 'sourceRevision': None, 'exitCode': None,
              'cleanup': None, 'networkMode': 'client_egress_only' if netem else 'normal'}

    def on_signal(signum, frame):
        nonlocal interrupted
        interrupted = True
        if child is not None and child.poll() is None:
            child.terminate()

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    def execute(command, log, timeout=120, **kwargs):
        nonlocal child
        if interrupted:
            raise InterruptedError('用户停止')
        child = subprocess.Popen(command, stdout=log, stderr=log,
                                 start_new_session=True, **kwargs)
        try:
            code = child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            child.terminate()
            try:
                child.wait(timeout=90)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            raise RuntimeError('准备或运行超时，停止隔离测试')
        finally:
            child = None
        if interrupted:
            raise InterruptedError('用户停止')
        if code:
            raise RuntimeError(f'步骤失败（退出码 {code}），见 prepare.log 或 run.log')

    try:
        result['sourceRevision'] = subprocess.check_output(
            ['git', '-C', str(PROJECT), 'rev-parse', 'HEAD'], text=True).strip()
        (output / 'plan.json').write_text(json.dumps(plans, indent=2))
        with (output / 'prepare.log').open('w') as log:
            execute(['dart', 'compile', 'exe', 'tool/loadtest.dart', '-o', str(output / 'client')],
                    log, timeout=300, cwd=PROJECT / 'apps/crdt_sync')
            # 服务端只取提交版本；本轮客户端与控制器作为明确的测试工具使用。
            execute(['git', '-C', str(PROJECT), 'archive', 'HEAD', '-o', str(output / 'source.tar')], log)
            command = f"umask 077; mkdir {shlex.quote(root)} && printf 'folinel-loadtest-v1\\n' > {root}/.loadtest-owner && mkdir {root}/source"
            execute([*SSH, command], log)
            created = True
            execute(['scp', '-q', str(output / 'source.tar'), f'{HOST}:{root}/source.tar'], log)
            execute([*SSH, f'tar --no-same-owner -xf {root}/source.tar -C {root}/source && rm {root}/source.tar && mkdir -p {root}/source/deploy/loadtest'], log)
            for name in ['control.py', 'seed.ts']:
                execute(['scp', '-q', str(Path(__file__).with_name(name)),
                         f'{HOST}:{root}/source/deploy/loadtest/{name}'], log)
            users = max(plan['users'] for plan in plans)
            execute([*SSH, f'python3 {root}/source/deploy/loadtest/control.py setup {root} --users {users} --source-ip "${{SSH_CONNECTION%% *}}"'],
                    log, timeout=900)
            for source, target in [('accounts.json', 'accounts.json'), ('ca.crt', 'ca.crt')]:
                execute(['scp', '-q', f'{HOST}:{root}/{source}', str(output / target)], log)
                (output / target).chmod(0o600)
        command = [sys.executable, str(Path(__file__).with_name('run.py')),
                   '--client', str(output / 'client'), '--accounts', str(output / 'accounts.json'),
                   '--ca', str(output / 'ca.crt'), '--output', str(output / 'results'),
                   '--root', root, '--plan', str(output / 'plan.json')]
        if netem:
            command.append('--netem')
        if args.probe:
            command.append('--probe')
        print(json.dumps({'running': True, 'output': str(output), 'networkMode': result['networkMode']}), flush=True)
        with (output / 'run.log').open('w') as log:
            execute(command, log, timeout=sum(p['seconds'] + p['ramp-seconds'] + 600 for p in plans) + 120)
        result['exitCode'] = 0
    except (OSError, RuntimeError, InterruptedError, subprocess.SubprocessError) as error:
        result['exitCode'] = 130 if interrupted else 1
        print(str(error), file=sys.stderr)
    finally:
        if created:
            try:
                cleanup = subprocess.run([*SSH, f'python3 {root}/source/deploy/loadtest/control.py cleanup {root}'],
                                         capture_output=True, text=True, timeout=45)
                if cleanup.returncode:
                    result['cleanup'] = {'cleaned': False, 'manualCleanupRequired': True}
                    result['exitCode'] = 1
                else:
                    result['cleanup'] = json.loads(cleanup.stdout)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                result['cleanup'] = {'cleaned': False, 'manualCleanupRequired': True}
                result['exitCode'] = 1
        for name in ['accounts.json', 'ca.crt', 'source.tar']:
            (output / name).unlink(missing_ok=True)
        (output / 'session.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result), flush=True)
    return result['exitCode']


if __name__ == '__main__':
    raise SystemExit(main())
