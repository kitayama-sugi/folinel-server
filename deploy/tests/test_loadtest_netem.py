"""rootless slirp4netns + tc netem 单向丢包包装器测试。"""
import importlib.util
import io
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

NETEM_PATH = Path(__file__).resolve().parents[1] / 'loadtest/netem.py'
spec = importlib.util.spec_from_file_location('loadtest_netem', NETEM_PATH)
netem = importlib.util.module_from_spec(spec)
spec.loader.exec_module(netem)


def _rootless_netem_available() -> tuple[bool, str]:
    """检测本机是否具备运行真实 rootless slirp4netns + netem smoke 的依赖。"""
    if sys.platform != 'linux':
        return False, '仅 Linux 支持 user/network namespace 与 tc netem'
    for name in ('unshare', 'slirp4netns'):
        if not shutil.which(name):
            return False, f'缺少必要工具：{name}'
    try:
        tc_bin = netem.resolve_tc()
    except netem.NetemError:
        return False, '缺少必要工具：tc'
    probe = subprocess.run(
        ['unshare', '-Urn', tc_bin, 'qdisc', 'replace', 'dev', 'lo', 'root', 'netem', 'loss', '0%'],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    if probe.returncode != 0:
        return False, '当前环境不支持无特权 unshare -Urn 或 netem qdisc'
    return True, ''


class NetemUnitTests(unittest.TestCase):
    def test_validate_loss_percent_accepts_finite_bounds(self):
        self.assertEqual(netem.validate_loss_percent(0), 0.0)
        self.assertEqual(netem.validate_loss_percent('0'), 0.0)
        self.assertEqual(netem.validate_loss_percent('-0.0'), 0.0)
        self.assertEqual(netem.validate_loss_percent(5), 5.0)
        self.assertEqual(netem.validate_loss_percent('2.5'), 2.5)
        self.assertEqual(netem.validate_loss_percent(100), 100.0)
        self.assertEqual(netem.format_loss_percent(0), '0%')
        self.assertEqual(netem.format_loss_percent(5.0), '5%')
        self.assertEqual(netem.format_loss_percent(0.0001), '0.0001%')

    def test_validate_loss_percent_rejects_bool_nan_inf_and_out_of_range(self):
        invalid_values = [
            True,
            False,
            -0.1,
            -1,
            100.01,
            101,
            float('nan'),
            float('inf'),
            float('-inf'),
            'nan',
            'inf',
            '-inf',
            '',
            '   ',
            'abc',
            '5%',
            None,
        ]
        for value in invalid_values:
            with self.subTest(value=value):
                with self.assertRaises(netem.NetemError) as ctx:
                    netem.validate_loss_percent(value)
                self.assertEqual(ctx.exception.code, 'invalid_loss_percent')

    def test_resolve_tc_prefers_explicit_sbin_then_falls_back_to_which(self):
        with patch.object(netem, '_is_executable_file', side_effect=lambda p: p == '/usr/sbin/tc'):
            self.assertEqual(netem.resolve_tc(), '/usr/sbin/tc')

        with patch.object(netem, '_is_executable_file', side_effect=lambda p: p == '/sbin/tc'):
            self.assertEqual(netem.resolve_tc(), '/sbin/tc')

        with patch.object(netem, '_is_executable_file', side_effect=lambda p: p == '/custom/bin/tc'), \
             patch.object(netem.shutil, 'which', return_value='/custom/bin/tc'):
            self.assertEqual(netem.resolve_tc(), '/custom/bin/tc')

        with patch.object(netem, '_is_executable_file', return_value=False), \
             patch.object(netem.shutil, 'which', return_value=None):
            with self.assertRaises(netem.NetemError) as ctx:
                netem.resolve_tc()
            self.assertEqual(ctx.exception.code, 'missing_tool')
            self.assertIn('tc', ctx.exception.safe_message)

    def test_resolve_tool_missing_reports_fixed_error(self):
        with patch.object(netem.shutil, 'which', return_value=None):
            with self.assertRaises(netem.NetemError) as ctx:
                netem.resolve_tool('slirp4netns')
            self.assertEqual(ctx.exception.code, 'missing_tool')
            self.assertIn('slirp4netns', ctx.exception.safe_message)

    def test_resolve_client_allows_absolute_or_bare_command_and_rejects_relative_path(self):
        self.assertEqual(netem.resolve_client(sys.executable), sys.executable)
        with patch.object(netem.shutil, 'which', return_value=sys.executable):
            self.assertEqual(netem.resolve_client('python3'), os.path.abspath(sys.executable))

        for bad in ('', '  ', './python3', '../python3', 'sub/python3', '/nonexistent/netem-client-xyz'):
            with self.subTest(client=bad):
                with self.assertRaises(netem.NetemError) as ctx:
                    netem.resolve_client(bad)
                self.assertEqual(ctx.exception.code, 'invalid_client')

    def test_scratch_dir_prefers_pi_scratch_dir_and_uses_0700(self):
        with tempfile.TemporaryDirectory() as fake_scratch:
            created = netem.create_state_dir({'PI_SCRATCH_DIR': fake_scratch})
            try:
                self.assertEqual(created.parent, Path(fake_scratch))
                mode = stat.S_IMODE(os.stat(created).st_mode)
                self.assertEqual(mode, 0o700)
            finally:
                shutil.rmtree(created, ignore_errors=True)

        self.assertIsNone(netem.resolve_scratch_root({'PI_SCRATCH_DIR': 'relative/path'}))
        self.assertIsNone(netem.resolve_scratch_root({'PI_SCRATCH_DIR': '/nonexistent-dir-999999'}))
        fallback = netem.create_state_dir({'PI_SCRATCH_DIR': ''})
        try:
            self.assertEqual(fallback.parent, Path(tempfile.gettempdir()))
            self.assertEqual(stat.S_IMODE(os.stat(fallback).st_mode), 0o700)
        finally:
            shutil.rmtree(fallback, ignore_errors=True)

    def test_command_builders_strictly_target_tap0_and_expected_flags(self):
        slirp_cmd = netem.build_slirp_command('/usr/bin/slirp4netns', 7, 43210, 'tap0')
        self.assertEqual(
            slirp_cmd,
            [
                '/usr/bin/slirp4netns',
                '--configure',
                '--disable-host-loopback',
                '--mtu=1500',
                '--ready-fd',
                '7',
                '43210',
                'tap0',
            ],
        )
        with self.assertRaises(netem.NetemError):
            netem.build_slirp_command('/usr/bin/slirp4netns', 7, 43210, 'eth0')
        with self.assertRaises(netem.NetemError):
            netem.build_slirp_command('/usr/bin/slirp4netns', True, 43210, 'tap0')

        tc_replace = netem.build_tc_replace_command('/usr/sbin/tc', 5, 'tap0')
        self.assertEqual(
            tc_replace,
            ['/usr/sbin/tc', 'qdisc', 'replace', 'dev', 'tap0', 'root', 'netem', 'loss', '5%'],
        )
        tc_show = netem.build_tc_show_command('/usr/sbin/tc', 'tap0')
        self.assertEqual(tc_show, ['/usr/sbin/tc', 'qdisc', 'show', 'dev', 'tap0'])
        with self.assertRaises(netem.NetemError):
            netem.build_tc_replace_command('/usr/sbin/tc', 5, 'eth0')

        unshare_cmd = netem.build_unshare_command(
            unshare_bin='/usr/bin/unshare',
            python_bin='/usr/bin/python3',
            script_path='/opt/netem.py',
            state_dir='/tmp/state-1',
            tc_bin='/usr/sbin/tc',
            loss_percent=5,
            client_path='/usr/bin/python3',
            client_args=['-c', 'print(1)', '--token', 'secret'],
            parent_pid=999,
        )
        self.assertEqual(unshare_cmd[:5], ['/usr/bin/unshare', '-Urn', '/usr/bin/python3', '/opt/netem.py', '--internal-child'])
        self.assertIn('--', unshare_cmd)
        sep = unshare_cmd.index('--')
        self.assertEqual(unshare_cmd[sep + 1:], ['-c', 'print(1)', '--token', 'secret'])

    def test_parse_args_rejects_unknown_and_internal_flags_without_leaking_secrets(self):
        secret = 'SUPER_SECRET_BEARER_TOKEN_987654'
        stderr_buf = io.StringIO()
        with patch.object(sys, 'stderr', stderr_buf):
            rc = netem.main(['--client', sys.executable, '--unknown-flag', secret, '--', '--token', secret])
        self.assertEqual(rc, 2)
        self.assertNotIn(secret, stderr_buf.getvalue())
        self.assertIn('[netem] error=invalid_arguments', stderr_buf.getvalue())

        stderr_buf = io.StringIO()
        with patch.object(sys, 'stderr', stderr_buf):
            rc = netem.main(['--client', sys.executable, '--state-dir', f'/tmp/{secret}'])
        self.assertEqual(rc, 2)
        self.assertNotIn(secret, stderr_buf.getvalue())

        stderr_buf = io.StringIO()
        with patch.object(sys, 'stderr', stderr_buf):
            rc = netem.main(['--client', f'/no/such/{secret}', '--loss-percent', '5', '--', secret])
        self.assertEqual(rc, 2)
        self.assertNotIn(secret, stderr_buf.getvalue())
        self.assertIn('[netem] error=invalid_client', stderr_buf.getvalue())

    def test_wait_for_child_ready_requires_new_netns_and_matching_pid(self):
        class FakeProc:
            def __init__(self, pid, rc=None):
                self.pid = pid
                self._rc = rc

            def poll(self):
                return self._rc

        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            netem.write_state_json(state_dir / 'child_ready', {'pid': 1234, 'netns': 'net:[111]'})
            with self.assertRaises(netem.NetemError) as ctx:
                netem.wait_for_child_ready(state_dir, FakeProc(1234), host_netns='net:[111]', timeout=0.5)
            self.assertEqual(ctx.exception.code, 'child_namespace_invalid')

            netem.write_state_json(state_dir / 'child_ready', {'pid': 1234, 'netns': 'net:[222]'})
            pid = netem.wait_for_child_ready(state_dir, FakeProc(1234), host_netns='net:[111]', timeout=0.5)
            self.assertEqual(pid, 1234)

    def test_wait_for_slirp_ready_semantics_for_ready_fd(self):
        class FakeProc:
            def __init__(self, rc=None):
                self._rc = rc

            def poll(self):
                return self._rc

        # 正常路径：slirp4netns 写入 b'1' 后关闭写端并保持运行。
        r_fd, w_fd = os.pipe()
        try:
            def writer():
                time.sleep(0.03)
                os.write(w_fd, b'1')
                os.close(w_fd)

            t = threading.Thread(target=writer)
            t.start()
            netem.wait_for_slirp_ready(r_fd, FakeProc(None), FakeProc(None), timeout=1.0)
            t.join()
        finally:
            os.close(r_fd)

        # 异常路径：slirp4netns 未写入 '1' 就关闭写端/退出。
        r_fd, w_fd = os.pipe()
        try:
            os.close(w_fd)
            with self.assertRaises(netem.NetemError) as ctx:
                netem.wait_for_slirp_ready(r_fd, FakeProc(1), FakeProc(None), timeout=0.5)
            self.assertEqual(ctx.exception.code, 'slirp_start_failed')
        finally:
            os.close(r_fd)

        # 超时路径：无写入且进程未退出。
        r_fd, w_fd = os.pipe()
        try:
            with self.assertRaises(netem.NetemError) as ctx:
                netem.wait_for_slirp_ready(r_fd, FakeProc(None), FakeProc(None), timeout=0.06)
            self.assertEqual(ctx.exception.code, 'slirp_ready_timeout')
        finally:
            os.close(r_fd)
            os.close(w_fd)


class NetemRootlessSmokeTests(unittest.TestCase):
    def setUp(self):
        available, reason = _rootless_netem_available()
        if not available:
            self.skipTest(reason)

    def test_real_rootless_netem_applies_tap0_loss_and_cleans_up(self):
        tc_bin = netem.resolve_tc()
        host_netns = netem.read_netns_id()
        host_qdisc_before = subprocess.run(
            [tc_bin, 'qdisc', 'show'], capture_output=True, text=True, check=True
        ).stdout

        with tempfile.TemporaryDirectory(dir=netem.resolve_scratch_root()) as scratch_dir:
            env = {**os.environ, 'PI_SCRATCH_DIR': scratch_dir}
            probe_code = (
                'import os, subprocess, sys; '
                'ns = os.readlink("/proc/self/ns/net"); '
                'q = subprocess.check_output([sys.argv[1], "qdisc", "show", "dev", "tap0"], text=True).strip(); '
                'print(f"NETNS={ns}"); '
                'print(f"QDISC={q}"); '
                'sys.exit(0)'
            )
            result = subprocess.run(
                [
                    sys.executable,
                    str(NETEM_PATH),
                    '--client',
                    sys.executable,
                    '--loss-percent',
                    '5',
                    '--',
                    '-c',
                    probe_code,
                    tc_bin,
                ],
                capture_output=True,
                text=True,
                env=env,
                timeout=20,
                check=False,
            )
            self.assertEqual(result.returncode, 0, msg=result.stderr)
            self.assertIn('direction=client_egress_only', result.stderr)
            self.assertIn('dev=tap0', result.stderr)
            self.assertIn('loss=5%', result.stderr)
            self.assertIn('netem', result.stderr)
            self.assertIn('NETNS=net:[', result.stdout)
            self.assertNotIn(f'NETNS={host_netns}', result.stdout)
            self.assertIn('qdisc netem', result.stdout)
            self.assertIn('loss 5%', result.stdout)
            # 确认临时状态目录已被完全清理。
            self.assertEqual(list(Path(scratch_dir).iterdir()), [])

        host_qdisc_after = subprocess.run(
            [tc_bin, 'qdisc', 'show'], capture_output=True, text=True, check=True
        ).stdout
        self.assertEqual(host_qdisc_before, host_qdisc_after)

    def test_passthrough_client_nonzero_exit_code_without_leaking_args(self):
        secret = 'SECRET_CLIENT_ARG_DO_NOT_ECHO'
        result = subprocess.run(
            [
                sys.executable,
                str(NETEM_PATH),
                '--client',
                sys.executable,
                '--loss-percent',
                '0',
                '--',
                '-c',
                'import sys; sys.exit(17)',
                secret,
            ],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(result.returncode, 17)
        self.assertIn('direction=client_egress_only', result.stderr)
        self.assertNotIn(secret, result.stderr)
        self.assertNotIn(secret, result.stdout)

    def test_sigint_and_sigterm_forward_sigterm_once_for_graceful_report(self):
        child_script = (
            'import signal, sys, time; '
            'count = 0\n'
            'def on_term(signum, _):\n'
            '    global count\n'
            '    count += 1\n'
            '    print(f"GOT_TERM={count}", flush=True)\n'
            'signal.signal(signal.SIGTERM, on_term)\n'
            'print("CLIENT_READY", flush=True)\n'
            'deadline = time.monotonic() + 10\n'
            'while count == 0 and time.monotonic() < deadline:\n'
            '    time.sleep(0.05)\n'
            'time.sleep(0.3)\n'
            'print(f"FINAL_REPORT count={count}", flush=True)\n'
            'sys.exit(0)\n'
        )
        proc = subprocess.Popen(
            [
                sys.executable,
                str(NETEM_PATH),
                '--client',
                sys.executable,
                '--loss-percent',
                '0',
                '--',
                '-c',
                child_script,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            ready_line = ''
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                line = proc.stdout.readline()
                if line:
                    ready_line = line.strip()
                    if ready_line == 'CLIENT_READY':
                        break
                elif proc.poll() is not None:
                    break
            self.assertEqual(ready_line, 'CLIENT_READY')

            # 连续发送 SIGINT 与 SIGTERM，包装器应仅向真实子进程转发一次 SIGTERM。
            proc.send_signal(signal.SIGINT)
            time.sleep(0.05)
            proc.send_signal(signal.SIGTERM)

            stdout_rest, stderr_out = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode, 0, msg=stderr_out)
            self.assertIn('FINAL_REPORT count=1', stdout_rest)
            self.assertIn('direction=client_egress_only', stderr_out)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
