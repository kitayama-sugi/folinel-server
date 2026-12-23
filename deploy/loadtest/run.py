"""本机分档执行器：监控两端资源，保存不含凭据的结果，异常时停止测试。"""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import signal
import subprocess
import threading
import time
import sys

spec = importlib.util.spec_from_file_location('loadtest_control', Path(__file__).with_name('control.py'))
control = importlib.util.module_from_spec(spec)
spec.loader.exec_module(control)
HOST = 'root@72.18.200.218'


def remote(command, **kwargs):
    return subprocess.Popen(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
                             HOST, command], **kwargs)


def process_rss(pid):
    try:
        for line in Path(f'/proc/{pid}/status').read_text().splitlines():
            if line.startswith('VmRSS:'):
                return int(line.split()[1]) * 1024
    except OSError:
        pass
    return 0


def process_tree_rss(pid):
    # 丢包包装器包含独立客户端与 slirp；统计受测进程树，而非宿主其它进程。
    seen = set()
    pending = [pid]
    total = 0
    while pending and len(seen) < 64:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        total += process_rss(current)
        try:
            children = Path(f'/proc/{current}/task/{current}/children').read_text().split()
            pending.extend(int(child) for child in children)
        except (OSError, ValueError):
            pass
    return total


def client_command(client, arguments, plan, netem):
    if not netem:
        if 'loss-percent' in plan:
            raise ValueError('丢包计划必须显式指定 --netem')
        return [client, *arguments]
    loss = plan.get('loss-percent', 0)
    if isinstance(loss, bool) or not isinstance(loss, (int, float)) or not 0 <= loss <= 100:
        raise ValueError('丢包率必须是 0–100 的有限数字')
    return [sys.executable, str(Path(__file__).with_name('netem.py')),
            '--client', client, '--loss-percent', str(loss), '--', *arguments]


def report_passed(report):
    if report.get('kind') == 'idle_sse_only':
        return (report.get('activeBeforeClose') == report.get('targetConnections')
                and report.get('failures') == 0 and report.get('unexpectedDrops') == 0
                and not report.get('interrupted'))
    status = report.get('status', {})
    if not status.get('completed') or status.get('aborted'):
        return False
    users = report.get('config', {}).get('users')
    operations = report.get('operations', {})
    if report.get('scenario') == 'mixed' and isinstance(users, int):
        # 新报告精确去重账号；旧报告总成功数不足账号数也确定未覆盖全部账号。
        covered = operations.get('successfulAccounts', operations.get('succeeded', 0))
        if covered < users:
            return False
    for section, keys in {
        'http': ['finalFailures'], 'operations': ['failed'],
        'consistency': ['failures', 'bodyFailures', 'extensionSnapshotFailures'],
        'reconnectDrill': ['failedAccounts', 'consistencyFailures'],
        'sse': ['missedNotifications', 'reconnectFailures'],
    }.items():
        if any(report.get(section, {}).get(key, 0) for key in keys):
            return False
    sse = report.get('sse', {})
    return sse.get('peakActive', 0) >= sse.get('target', 1)


def classify_report(report):
    """质量失败不等于完全不可用；初始化失败单独报告。"""
    if report_passed(report):
        return 'strict_pass'
    status = report.get('status', {})
    reason = status.get('abortReason')
    succeeded = report.get('operations', {}).get('succeeded', 0)
    if report.get('http', {}).get('statusDistribution', {}).get('403', 0):
        return 'access_rejected_not_capacity'
    if reason == 'all_operations_failed' and succeeded == 0:
        return 'no_successful_business_after_retries'
    if reason in ('health_check_failed', 'startup_connection_failure'):
        return 'initialization_failed_or_partial'
    users = report.get('config', {}).get('users')
    covered = report.get('operations', {}).get('successfulAccounts', succeeded)
    if succeeded > 0 and isinstance(users, int) and covered < users:
        return 'inadequate_business_coverage'
    if succeeded > 0:
        return 'degraded_but_business_succeeded'
    return 'incomplete_or_no_business_evidence'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['client', 'accounts', 'ca', 'output', 'root', 'plan']:
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--netem', action='store_true', help='独立客户端发送方向真实丢包')
    parser.add_argument('--probe', action='store_true', help='仅质量退化允许继续升档')
    args = parser.parse_args()
    if not re.fullmatch(r'/var/tmp/folinel-loadtest-[0-9a-f]{12}', args.root):
        parser.error('不允许的远端隔离目录')
    output = Path(args.output)
    output.mkdir(parents=True, exist_ok=True)
    plans = json.loads(Path(args.plan).read_text())
    if not isinstance(plans, list) or not plans:
        parser.error('压测计划必须是非空数组')
    try:
        for plan in plans:
            client_command(args.client, [], plan, args.netem)
    except (ValueError, AttributeError) as error:
        parser.error(str(error))
    stop_event = threading.Event()
    reasons = []
    child = None
    watcher = None
    summary = []

    def request_stop(reason):
        if not stop_event.is_set():
            reasons.append(reason)
        stop_event.set()

    def watch_remote():
        with (output / 'server-metrics.jsonl').open('w') as log:
            for line in watcher.stdout:
                log.write(line)
                log.flush()
                try:
                    item = json.loads(line)
                    if item.get('stopReason'):
                        request_stop(item['stopReason'])
                except json.JSONDecodeError:
                    request_stop('invalid_server_monitor_output')
            if not stop_event.is_set():
                request_stop('server_monitor_disconnected')

    def handle_signal(signum, frame):
        request_stop('user_signal')

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    try:
        watcher = remote(f"python3 {args.root}/source/deploy/loadtest/control.py watch {args.root}",
                         stdout=subprocess.PIPE, stderr=(output / 'server-monitor-errors.log').open('w'), text=True)
        thread = threading.Thread(target=watch_remote, daemon=True)
        thread.start()
        previous = control.cpu_ticks()
        high_cpu = 0
        with (output / 'local-metrics.jsonl').open('w') as local:
            for index, plan in enumerate(plans):
                if stop_event.is_set():
                    break
                report = output / f'stage-{index + 1}.json'
                command = [args.client, '--accounts', args.accounts, '--ca', args.ca,
                           '--base', 'https://72.18.200.218:18843', '--report', str(report),
                           '--run-id', f'loadtest-{int(time.time())}-{index + 1}']
                for key, value in plan.items():
                    if key != 'loss-percent':
                        command.extend(['--' + key, str(value)])
                command = client_command(command[0], command[1:], plan, args.netem)
                print(json.dumps({'stageStarted': index + 1, 'plan': plan}), flush=True)
                with (output / f'stage-{index + 1}.log').open('w') as log:
                    child = subprocess.Popen(command, stdout=log, stderr=log)
                    deadline = time.monotonic() + int(plan['seconds']) + int(plan['ramp-seconds']) + 600
                    while child.poll() is None:
                        time.sleep(5)
                        current = control.cpu_ticks()
                        delta = current[0] - previous[0]
                        cpu = 100 * (1 - (current[1] - previous[1]) / max(delta, 1))
                        previous = current
                        available = control.memory_available()
                        high_cpu = high_cpu + 1 if cpu > 85 else 0
                        item = {'time': time.time(), 'stage': index + 1,
                                'cpuPercent': round(cpu, 2), 'availableBytes': available,
                                'clientRssBytes': (process_tree_rss(child.pid) if args.netem else process_rss(child.pid)),
                                'rssScope': 'client_process_tree' if args.netem else 'client_process',
                                'lossPercent': plan.get('loss-percent') if args.netem else None}
                        local.write(json.dumps(item) + '\n')
                        local.flush()
                        if available < 2 * 1024 ** 3:
                            request_stop('local_low_memory')
                        elif high_cpu >= 6:
                            request_stop('local_sustained_high_cpu')
                        elif time.monotonic() > deadline:
                            request_stop('stage_timeout')
                        if stop_event.is_set():
                            child.terminate()
                            try:
                                child.wait(timeout=60)
                            except subprocess.TimeoutExpired:
                                child.kill()
                                child.wait()
                            break
                summary.append({'stage': index + 1, 'plan': plan, 'exitCode': child.returncode,
                                'classification': 'missing_report',
                                'report': str(report), 'reportExists': report.is_file()})
                print(json.dumps({'stageFinished': index + 1, 'exitCode': child.returncode}), flush=True)
                passed = False
                if report.is_file():
                    try:
                        data = json.loads(report.read_text())
                        data['networkTest'] = {'mode': 'client_egress_only' if args.netem else 'normal',
                                               'lossPercent': plan.get('loss-percent', 0) if args.netem else None}
                        report.write_text(json.dumps(data, indent=2))
                        passed = report_passed(data)
                        summary[-1]['classification'] = classify_report(data)
                        summary[-1]['businessReportPassed'] = passed
                        summary[-1]['strictPassed'] = passed and child.returncode == 0
                        if passed and child.returncode != 0:
                            summary[-1]['classification'] = 'test_client_shutdown_error'
                    except (ValueError, AttributeError):
                        pass
                if summary[-1]['classification'] == 'access_rejected_not_capacity':
                    request_stop('isolated_access_rejected')
                if summary[-1]['classification'] == 'missing_report' or (not args.probe and (child.returncode != 0 or not passed)):
                    request_stop('client_stage_failed')
                child = None
    finally:
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=60)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        stop_event.set()
        if watcher is not None:
            watcher.terminate()
            try:
                watcher.wait(timeout=10)
            except subprocess.TimeoutExpired:
                watcher.kill()
                watcher.wait()
        # 保留隔离文件供提取与核对，但不保留运行中的测试实例。
        stopper = remote('systemctl stop ' + ' '.join(control.UNITS),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            stopper.wait(timeout=30)
        except subprocess.TimeoutExpired:
            stopper.kill()
            reasons.append('test_stop_command_timed_out')
        result = {'stages': summary, 'stopReasons': reasons, 'probeMode': args.probe}
        (output / 'run-summary.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result), flush=True)
    return 1 if reasons else 0


if __name__ == '__main__':
    raise SystemExit(main())
