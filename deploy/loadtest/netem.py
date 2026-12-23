#!/usr/bin/env python3
"""本机普通用户 rootless Linux 单向出站丢包包装器（仅作用于隔离 netns 内 tap0）。"""
import argparse
from decimal import Decimal
import json
import math
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from typing import Callable, Mapping, Sequence

TAP_NAME = 'tap0'
DEFAULT_MTU = 1500
DEFAULT_TC_CANDIDATES = ('/usr/sbin/tc', '/sbin/tc')
CHILD_READY_TIMEOUT = 10.0
SLIRP_READY_TIMEOUT = 10.0
TC_COMMAND_TIMEOUT = 10.0
SHUTDOWN_GRACE_TIMEOUT = 30.0
CLEANUP_TERM_TIMEOUT = 2.0
CLEANUP_KILL_TIMEOUT = 2.0
POLL_INTERVAL = 0.02

# 仅允许向调用方暴露固定、脱敏的内部错误说明，绝不回显参数或凭据。
CHILD_ERROR_MESSAGES = {
    'slirp_ready_timeout': '隔离命名空间等待 slirp4netns 就绪超时',
    'tc_netem_failed': '在隔离 tap0 上配置 tc netem 丢包规则失败',
    'tc_show_failed': '读取隔离 tap0 实际 qdisc 配置失败',
    'tc_verify_failed': '未能确认隔离 tap0 上已生效 netem qdisc',
    'client_exec_failed': '在隔离命名空间内启动客户端可执行文件失败',
}


class NetemError(RuntimeError):
    """安全固定错误：对外仅输出静态错误码与固定说明，不携带用户参数或凭据。"""

    def __init__(self, code: str, safe_message: str, exit_code: int = 1):
        super().__init__(safe_message)
        self.code = code
        self.safe_message = safe_message
        self.exit_code = exit_code

    def format_stderr(self) -> str:
        return f'[netem] error={self.code} message={self.safe_message}\n'


class _SafeArgumentParser(argparse.ArgumentParser):
    """不回显原始参数值的参数解析器，避免误传凭据泄露到 stderr。"""

    def error(self, message: str) -> None:
        raise NetemError('invalid_arguments', '命令行参数无效或包含未知选项', exit_code=2)

    def exit(self, status: int = 0, message: str | None = None) -> None:
        if status == 0:
            raise SystemExit(0)
        raise NetemError('invalid_arguments', '命令行参数无效', exit_code=2)


def validate_loss_percent(value: object) -> float:
    """校验丢包率：必须是 [0, 100] 内的有限数字，明确拒绝布尔值。"""
    if isinstance(value, bool):
        raise NetemError('invalid_loss_percent', '丢包率不能是布尔值', exit_code=2)
    if isinstance(value, (int, float)):
        numeric = float(value)
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            raise NetemError('invalid_loss_percent', '丢包率不能为空', exit_code=2)
        try:
            numeric = float(text)
        except ValueError as exc:
            raise NetemError(
                'invalid_loss_percent', '丢包率必须是 0 到 100 之间的有限数字', exit_code=2
            ) from exc
    else:
        raise NetemError(
            'invalid_loss_percent', '丢包率必须是 0 到 100 之间的有限数字', exit_code=2
        )
    if not math.isfinite(numeric) or numeric < 0.0 or numeric > 100.0:
        raise NetemError(
            'invalid_loss_percent', '丢包率必须是 0 到 100 之间的有限数字', exit_code=2
        )
    return 0.0 if numeric == 0.0 else numeric


def format_loss_percent(loss: float) -> str:
    """格式化丢包率为 tc netem 接受的非科学计数法百分比文本。"""
    validated = validate_loss_percent(loss)
    text = format(Decimal(str(validated)), 'f')
    if '.' in text:
        text = text.rstrip('0').rstrip('.')
    if not text or text == '-0':
        text = '0'
    return f'{text}%'


def _is_executable_file(path: str) -> bool:
    return os.path.isfile(path) and os.access(path, os.X_OK)


def resolve_tc(candidates: Sequence[str] = DEFAULT_TC_CANDIDATES) -> str:
    """优先查找显式 /usr/sbin/tc、/sbin/tc，其次回退 PATH 中的 tc。"""
    for candidate in candidates:
        if _is_executable_file(candidate):
            return candidate
    found = shutil.which('tc')
    if found and _is_executable_file(found):
        return os.path.abspath(found)
    raise NetemError('missing_tool', '缺少必要工具：tc', exit_code=2)


def resolve_tool(name: str) -> str:
    """查找必要外部命令；缺失时返回明确固定错误。"""
    found = shutil.which(name)
    if found and _is_executable_file(found):
        return os.path.abspath(found)
    raise NetemError('missing_tool', f'缺少必要工具：{name}', exit_code=2)


def resolve_client(client: object) -> str:
    """解析客户端可执行路径：允许绝对路径或 PATH 中的裸命令名，拒绝相对路径。"""
    if not isinstance(client, str) or not client.strip() or client != client.strip():
        raise NetemError('invalid_client', '客户端可执行路径无效', exit_code=2)
    if os.path.isabs(client):
        if not _is_executable_file(client):
            raise NetemError('invalid_client', '客户端可执行文件不存在或不可执行', exit_code=2)
        return client
    if '/' in client or client in ('.', '..'):
        raise NetemError(
            'invalid_client', '客户端路径必须为绝对路径或 PATH 中的命令名', exit_code=2
        )
    found = shutil.which(client)
    if found and _is_executable_file(found):
        return os.path.abspath(found)
    raise NetemError('invalid_client', '客户端命令不存在或不可执行', exit_code=2)


def resolve_scratch_root(env: Mapping[str, str] | None = None) -> str | None:
    """优先使用可用的 PI_SCRATCH_DIR 绝对目录，否则交由 tempfile 使用系统默认临时目录。"""
    source = os.environ if env is None else env
    raw = source.get('PI_SCRATCH_DIR', '').strip()
    if raw and os.path.isabs(raw) and os.path.isdir(raw) and os.access(raw, os.W_OK | os.X_OK):
        return raw
    return None


def create_state_dir(env: Mapping[str, str] | None = None) -> Path:
    """创建权限 0700 的 scratch 状态目录，绝不在项目目录中落盘。"""
    root = resolve_scratch_root(env)
    created = tempfile.mkdtemp(prefix='folinel-netem-', dir=root)
    os.chmod(created, 0o700)
    return Path(created)


def build_unshare_command(
    unshare_bin: str,
    python_bin: str,
    script_path: str | Path,
    state_dir: str | Path,
    tc_bin: str,
    loss_percent: float,
    client_path: str,
    client_args: Sequence[str],
    parent_pid: int | None = None,
) -> list[str]:
    """构造在隔离用户与网络命名空间内运行本文件 child 模式的命令。"""
    loss_numeric = format_loss_percent(loss_percent).rstrip('%')
    command = [
        unshare_bin,
        '-Urn',
        python_bin,
        str(script_path),
        '--internal-child',
        '--state-dir',
        str(state_dir),
        '--tc',
        tc_bin,
        '--loss-percent',
        loss_numeric,
        '--client',
        client_path,
    ]
    if parent_pid is not None:
        command.extend(['--parent-pid', str(parent_pid)])
    command.append('--')
    command.extend(client_args)
    return command


def build_slirp_command(
    slirp_bin: str,
    ready_fd: int,
    namespace_pid: int,
    tap_name: str = TAP_NAME,
) -> list[str]:
    """构造 namespace 外父进程启动的 slirp4netns 命令。"""
    if tap_name != TAP_NAME:
        raise NetemError('invalid_tap_device', '只允许在隔离 tap0 上配置网络', exit_code=2)
    if isinstance(ready_fd, bool) or ready_fd < 0:
        raise NetemError('invalid_ready_fd', 'slirp4netns ready-fd 无效', exit_code=2)
    if isinstance(namespace_pid, bool) or namespace_pid <= 0:
        raise NetemError('invalid_namespace_pid', '隔离命名空间 PID 无效', exit_code=2)
    return [
        slirp_bin,
        '--configure',
        '--disable-host-loopback',
        f'--mtu={DEFAULT_MTU}',
        '--ready-fd',
        str(ready_fd),
        str(namespace_pid),
        tap_name,
    ]


def build_tc_replace_command(
    tc_bin: str,
    loss_percent: float,
    tap_name: str = TAP_NAME,
) -> list[str]:
    """构造仅作用于隔离 tap0 根队列的 tc netem 丢包命令。"""
    if tap_name != TAP_NAME:
        raise NetemError('invalid_tap_device', '只允许在隔离 tap0 上配置 tc netem', exit_code=2)
    return [
        tc_bin,
        'qdisc',
        'replace',
        'dev',
        tap_name,
        'root',
        'netem',
        'loss',
        format_loss_percent(loss_percent),
    ]


def build_tc_show_command(tc_bin: str, tap_name: str = TAP_NAME) -> list[str]:
    """构造查询隔离 tap0 实际 qdisc 配置的 tc 命令。"""
    if tap_name != TAP_NAME:
        raise NetemError('invalid_tap_device', '只允许查询隔离 tap0 的 qdisc', exit_code=2)
    return [tc_bin, 'qdisc', 'show', 'dev', tap_name]


def split_argv(argv: Sequence[str]) -> tuple[list[str], list[str]]:
    """按首个 `--` 切分包装器参数与透传客户端参数，避免客户端选项被误解析。"""
    items = list(argv)
    if '--' in items:
        index = items.index('--')
        return items[:index], items[index + 1:]
    return items, []


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    """解析命令行参数；公开模式拒绝内部选项，且绝不回显敏感值。"""
    wrapper_argv, client_args = split_argv(argv)
    parser = _SafeArgumentParser(
        prog='netem.py',
        description='在隔离 rootless slirp4netns 网络命名空间的 tap0 上施加单向出站 netem 丢包。',
    )
    parser.add_argument('--client', required=True, help='客户端绝对可执行路径或 PATH 中的命令名')
    parser.add_argument('--loss-percent', default='0', help='单向出站丢包百分比，范围 0..100')
    parser.add_argument('--internal-child', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--state-dir', default=None, help=argparse.SUPPRESS)
    parser.add_argument('--tc', default=None, help=argparse.SUPPRESS)
    parser.add_argument('--parent-pid', type=int, default=None, help=argparse.SUPPRESS)

    parsed = parser.parse_args(wrapper_argv)
    parsed.loss_percent = validate_loss_percent(parsed.loss_percent)
    parsed.client_args = client_args

    if parsed.internal_child:
        if not parsed.state_dir or not parsed.tc:
            raise NetemError('invalid_arguments', '内部子进程参数不完整', exit_code=2)
    else:
        if parsed.state_dir is not None or parsed.tc is not None or parsed.parent_pid is not None:
            raise NetemError('invalid_arguments', '命令行参数无效或包含未知选项', exit_code=2)
    return parsed


def write_state_json(path: Path, payload: Mapping[str, object]) -> None:
    """以 0600 权限原子写入 scratch 状态文件。"""
    tmp_path = path.with_name(f'.{path.name}.tmp')
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        data = json.dumps(payload, separators=(',', ':')).encode('utf-8')
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp_path, path)


def read_state_json(path: Path) -> dict[str, object] | None:
    """读取 JSON 状态文件；不存在返回 None。"""
    if not path.exists():
        return None
    try:
        loaded = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return None
    return loaded if isinstance(loaded, dict) else None


def read_netns_id() -> str:
    """读取当前进程的网络命名空间标识。"""
    try:
        return os.readlink('/proc/self/ns/net')
    except OSError as exc:
        raise NetemError('netns_unavailable', '无法读取当前网络命名空间标识') from exc


def wait_for_child_ready(
    state_dir: Path,
    child_proc: subprocess.Popen,
    host_netns: str,
    timeout: float = CHILD_READY_TIMEOUT,
    should_abort: Callable[[], bool] | None = None,
) -> int:
    """等待子进程确认已进入与宿主不同的新 netns，再返回其 PID 供 slirp4netns 挂载。"""
    ready_path = state_dir / 'child_ready'
    deadline = time.monotonic() + timeout
    while True:
        if should_abort is not None and should_abort():
            raise NetemError('interrupted', '启动阶段收到中止信号')
        payload = read_state_json(ready_path)
        if payload is not None:
            reported_pid = payload.get('pid')
            reported_netns = payload.get('netns')
            if (
                isinstance(reported_pid, int)
                and not isinstance(reported_pid, bool)
                and reported_pid == child_proc.pid
                and isinstance(reported_netns, str)
                and reported_netns
                and reported_netns != host_netns
            ):
                return reported_pid
            raise NetemError('child_namespace_invalid', '子进程未进入独立网络命名空间')
        if child_proc.poll() is not None:
            raise NetemError('child_namespace_failed', '隔离网络命名空间子进程提前退出')
        if time.monotonic() >= deadline:
            raise NetemError('child_namespace_timeout', '等待子进程进入隔离网络命名空间超时')
        time.sleep(POLL_INTERVAL)


def wait_for_slirp_ready(
    ready_r: int,
    slirp_proc: subprocess.Popen,
    child_proc: subprocess.Popen,
    timeout: float = SLIRP_READY_TIMEOUT,
    should_abort: Callable[[], bool] | None = None,
) -> None:
    """按 slirp4netns --ready-fd 语义等待其写入 '1' 并完成 tap0 初始化。"""
    deadline = time.monotonic() + timeout
    received = bytearray()
    while True:
        if should_abort is not None and should_abort():
            raise NetemError('interrupted', '等待 slirp4netns 就绪时收到中止信号')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise NetemError('slirp_ready_timeout', '等待 slirp4netns 网络就绪超时')
        slice_timeout = min(POLL_INTERVAL, remaining)
        readable, _, _ = select.select([ready_r], [], [], slice_timeout)
        if readable:
            chunk = os.read(ready_r, 64)
            if chunk:
                received.extend(chunk)
                if b'1' in received:
                    if slirp_proc.poll() is not None:
                        raise NetemError('slirp_start_failed', 'slirp4netns 初始化后立即退出')
                    return
            else:
                if b'1' in received and slirp_proc.poll() is None:
                    return
                raise NetemError('slirp_start_failed', 'slirp4netns 初始化失败')
        if slirp_proc.poll() is not None:
            # 退出前可能已写入 ready_fd，再做一次非阻塞检查。
            readable_after, _, _ = select.select([ready_r], [], [], 0)
            if readable_after:
                received.extend(os.read(ready_r, 64))
            raise NetemError('slirp_start_failed', 'slirp4netns 提前退出')
        if child_proc.poll() is not None:
            raise NetemError('child_namespace_failed', '隔离命名空间子进程在网络就绪前退出')


def _safe_signal_pgrp(pid: int, sig: int) -> None:
    """仅对独立子进程组发送信号，避免误伤当前进程组。"""
    if pid <= 1 or pid == os.getpid():
        return
    try:
        if pid == os.getpgrp():
            return
        os.killpg(pid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def terminate_process_bounded(
    proc: subprocess.Popen | None,
    *,
    term_timeout: float = CLEANUP_TERM_TIMEOUT,
    kill_timeout: float = CLEANUP_KILL_TIMEOUT,
    already_termed: bool = False,
    kill_pgrp: bool = True,
) -> None:
    """有界回收子进程及其独立会话进程组，确保不遗留孤儿进程。"""
    if proc is None:
        return
    if proc.poll() is not None:
        return

    if not already_termed:
        if kill_pgrp:
            _safe_signal_pgrp(proc.pid, signal.SIGTERM)
        try:
            proc.terminate()
        except (ProcessLookupError, OSError):
            pass

    try:
        proc.wait(timeout=term_timeout)
        return
    except subprocess.TimeoutExpired:
        pass

    if kill_pgrp:
        _safe_signal_pgrp(proc.pid, signal.SIGKILL)
    try:
        proc.kill()
    except (ProcessLookupError, OSError):
        pass

    try:
        proc.wait(timeout=kill_timeout)
    except subprocess.TimeoutExpired:
        pass


def format_netem_report(loss_percent: float, qdisc_summary: str) -> str:
    """生成清晰的 stderr 报告，明确标注 client_egress_only 与实际 qdisc 配置。"""
    return (
        f'[netem] direction=client_egress_only dev={TAP_NAME} '
        f'loss={format_loss_percent(loss_percent)} qdisc={qdisc_summary}\n'
    )


def run_internal_child(
    state_dir: Path,
    tc_bin: str,
    loss_percent: float,
    client_path: str,
    client_args: Sequence[str],
    parent_pid: int | None = None,
    slirp_wait_timeout: float = SLIRP_READY_TIMEOUT + 5.0,
) -> int:
    """在 unshare -Urn 隔离命名空间内运行：握手 -> 配置 tap0 netem -> execv 客户端。"""
    if state_dir.is_symlink() or not state_dir.is_dir():
        return 1

    def record_child_error(code: str) -> int:
        try:
            write_state_json(state_dir / 'child_error', {'code': code})
        except OSError:
            pass
        return 1

    write_state_json(
        state_dir / 'child_ready',
        {'pid': os.getpid(), 'netns': read_netns_id()},
    )

    slirp_ready_path = state_dir / 'slirp_ready'
    abort_path = state_dir / 'abort'
    deadline = time.monotonic() + slirp_wait_timeout
    while not slirp_ready_path.exists():
        if abort_path.exists():
            return 1
        if parent_pid is not None and os.getppid() != parent_pid:
            return 1
        if time.monotonic() >= deadline:
            return record_child_error('slirp_ready_timeout')
        time.sleep(POLL_INTERVAL)

    replace_cmd = build_tc_replace_command(tc_bin, loss_percent, TAP_NAME)
    try:
        replace_result = subprocess.run(
            replace_cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=TC_COMMAND_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return record_child_error('tc_netem_failed')
    if replace_result.returncode != 0:
        return record_child_error('tc_netem_failed')

    show_cmd = build_tc_show_command(tc_bin, TAP_NAME)
    try:
        show_result = subprocess.run(
            show_cmd,
            capture_output=True,
            text=True,
            timeout=TC_COMMAND_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return record_child_error('tc_show_failed')
    if show_result.returncode != 0:
        return record_child_error('tc_show_failed')

    qdisc_lines = [line.strip() for line in show_result.stdout.splitlines() if line.strip()]
    qdisc_summary = '; '.join(qdisc_lines)
    if 'netem' not in qdisc_summary:
        return record_child_error('tc_verify_failed')

    write_state_json(
        state_dir / 'exec_ready',
        {
            'direction': 'client_egress_only',
            'dev': TAP_NAME,
            'loss': format_loss_percent(loss_percent),
            'qdisc': qdisc_summary,
        },
    )
    sys.stderr.write(format_netem_report(loss_percent, qdisc_summary))
    sys.stderr.flush()

    try:
        os.execv(client_path, [client_path, *client_args])
    except OSError:
        record_child_error('client_exec_failed')
        return 126
    return 126


def _close_fd_safely(fd: int | None) -> None:
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass


def run_wrapper(
    client: str,
    loss_percent: float,
    client_args: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
    child_ready_timeout: float = CHILD_READY_TIMEOUT,
    slirp_ready_timeout: float = SLIRP_READY_TIMEOUT,
    shutdown_grace_timeout: float = SHUTDOWN_GRACE_TIMEOUT,
) -> int:
    """父进程编排：启动隔离命名空间子进程、挂载 slirp4netns、转发信号并有界回收。"""
    validated_loss = validate_loss_percent(loss_percent)
    client_path = resolve_client(client)
    tc_bin = resolve_tc()
    slirp_bin = resolve_tool('slirp4netns')
    unshare_bin = resolve_tool('unshare')
    host_netns = read_netns_id()
    state_dir = create_state_dir(env)

    child_proc: subprocess.Popen | None = None
    slirp_proc: subprocess.Popen | None = None
    ready_r: int | None = None
    ready_w: int | None = None
    slirp_log_fd: int | None = None

    sigterm_sent = False
    signal_received: int | None = None
    shutdown_deadline: float | None = None

    def forward_sigterm_once() -> None:
        nonlocal sigterm_sent, shutdown_deadline
        if sigterm_sent:
            return
        sigterm_sent = True
        shutdown_deadline = time.monotonic() + shutdown_grace_timeout
        if child_proc is not None and child_proc.poll() is None:
            try:
                os.kill(child_proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                pass

    def handle_signal(signum: int, _frame: object) -> None:
        nonlocal signal_received
        if signal_received is None:
            signal_received = signum
        forward_sigterm_once()

    can_install_signals = threading.current_thread() is threading.main_thread()
    prev_sigint = None
    prev_sigterm = None
    if can_install_signals:
        prev_sigint = signal.signal(signal.SIGINT, handle_signal)
        prev_sigterm = signal.signal(signal.SIGTERM, handle_signal)

    try:
        child_cmd = build_unshare_command(
            unshare_bin=unshare_bin,
            python_bin=sys.executable,
            script_path=Path(__file__).resolve(),
            state_dir=state_dir,
            tc_bin=tc_bin,
            loss_percent=validated_loss,
            client_path=client_path,
            client_args=client_args,
            parent_pid=os.getpid(),
        )
        child_proc = subprocess.Popen(child_cmd, start_new_session=True)

        if signal_received is not None:
            forward_sigterm_once()
            return 128 + signal_received

        namespace_pid = wait_for_child_ready(
            state_dir=state_dir,
            child_proc=child_proc,
            host_netns=host_netns,
            timeout=child_ready_timeout,
            should_abort=lambda: signal_received is not None,
        )

        ready_r, ready_w = os.pipe()
        slirp_log_fd = os.open(
            state_dir / 'slirp.stderr.log',
            os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
            0o600,
        )
        slirp_cmd = build_slirp_command(slirp_bin, ready_w, namespace_pid, TAP_NAME)
        slirp_proc = subprocess.Popen(
            slirp_cmd,
            pass_fds=(ready_w,),
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=slirp_log_fd,
        )
        _close_fd_safely(ready_w)
        ready_w = None
        _close_fd_safely(slirp_log_fd)
        slirp_log_fd = None

        wait_for_slirp_ready(
            ready_r=ready_r,
            slirp_proc=slirp_proc,
            child_proc=child_proc,
            timeout=slirp_ready_timeout,
            should_abort=lambda: signal_received is not None,
        )
        _close_fd_safely(ready_r)
        ready_r = None

        write_state_json(state_dir / 'slirp_ready', {'ready': True})

        while True:
            returncode = child_proc.poll()
            if returncode is not None:
                break
            if signal_received is not None:
                if not sigterm_sent:
                    forward_sigterm_once()
                if shutdown_deadline is not None and time.monotonic() >= shutdown_deadline:
                    raise NetemError('shutdown_timeout', '等待客户端优雅退出超时')
            elif slirp_proc.poll() is not None:
                try:
                    returncode = child_proc.wait(timeout=0.2)
                    break
                except subprocess.TimeoutExpired:
                    raise NetemError(
                        'slirp_exited_unexpectedly', 'slirp4netns 在客户端运行期间意外退出'
                    )
            try:
                child_proc.wait(timeout=0.1)
            except subprocess.TimeoutExpired:
                pass

        child_error = read_state_json(state_dir / 'child_error')
        if child_error is not None:
            raw_code = str(child_error.get('code', ''))
            safe_msg = CHILD_ERROR_MESSAGES.get(raw_code, '隔离命名空间初始化失败')
            safe_code = raw_code if raw_code in CHILD_ERROR_MESSAGES else 'child_setup_failed'
            raise NetemError(safe_code, safe_msg)

        if not (state_dir / 'exec_ready').exists():
            if signal_received is not None:
                return 128 + signal_received
            raise NetemError('child_setup_failed', '隔离命名空间初始化失败')

        return returncode if returncode >= 0 else 128 + abs(returncode)
    finally:
        if state_dir.exists() and not (state_dir / 'slirp_ready').exists():
            try:
                write_state_json(state_dir / 'abort', {'abort': True})
            except OSError:
                pass
        _close_fd_safely(ready_w)
        _close_fd_safely(ready_r)
        _close_fd_safely(slirp_log_fd)
        terminate_process_bounded(
            child_proc,
            term_timeout=CLEANUP_TERM_TIMEOUT,
            kill_timeout=CLEANUP_KILL_TIMEOUT,
            already_termed=sigterm_sent,
            kill_pgrp=True,
        )
        terminate_process_bounded(
            slirp_proc,
            term_timeout=CLEANUP_TERM_TIMEOUT,
            kill_timeout=CLEANUP_KILL_TIMEOUT,
            already_termed=False,
            kill_pgrp=True,
        )
        if can_install_signals:
            if prev_sigint is not None:
                signal.signal(signal.SIGINT, prev_sigint)
            if prev_sigterm is not None:
                signal.signal(signal.SIGTERM, prev_sigterm)
        shutil.rmtree(state_dir, ignore_errors=True)


def main(argv: Sequence[str] | None = None) -> int:
    """命令行入口：统一捕获错误，确保非零返回只输出安全固定错误。"""
    try:
        args = parse_args(sys.argv[1:] if argv is None else argv)
        if args.internal_child:
            return run_internal_child(
                state_dir=Path(args.state_dir),
                tc_bin=args.tc,
                loss_percent=args.loss_percent,
                client_path=args.client,
                client_args=args.client_args,
                parent_pid=args.parent_pid,
            )
        return run_wrapper(
            client=args.client,
            loss_percent=args.loss_percent,
            client_args=args.client_args,
        )
    except NetemError as exc:
        sys.stderr.write(exc.format_stderr())
        sys.stderr.flush()
        return exc.exit_code
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 1
        return code
    except Exception:
        sys.stderr.write('[netem] error=internal_error message=隔离丢包包装器发生未预期错误\n')
        sys.stderr.flush()
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
