"""压测隔离目录、停止范围与资源统计的安全回归。"""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'loadtest_control', Path(__file__).resolve().parents[1] / 'loadtest/control.py')
control = importlib.util.module_from_spec(spec)
spec.loader.exec_module(control)


class LoadtestControlTests(unittest.TestCase):
    def test_rejects_production_and_ambiguous_paths(self):
        for path in ['/var/lib/folinel', '/opt/folinel/current',
                     '/var/tmp/folinel-loadtest-123', '/var/tmp/folinel-loadtest-0123456789ab/../']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                control.checked_root(path)

    def test_rejects_symlink(self):
        with patch.object(Path, 'is_symlink', return_value=True), self.assertRaises(ValueError):
            control.checked_root('/var/tmp/folinel-loadtest-0123456789ab')

    def test_rejects_wrong_marker(self):
        with patch.object(Path, 'is_symlink', return_value=False), \
             patch.object(Path, 'is_dir', return_value=True), \
             patch.object(Path, 'read_text', return_value='other'), self.assertRaises(ValueError):
            control.checked_root('/var/tmp/folinel-loadtest-0123456789ab')

    def test_accepts_marked_test_root(self):
        with patch.object(Path, 'is_symlink', return_value=False), \
             patch.object(Path, 'is_dir', return_value=True), \
             patch.object(Path, 'read_text', return_value='folinel-loadtest-v1\n'):
            self.assertEqual(str(control.checked_root('/var/tmp/folinel-loadtest-0123456789ab')),
                             '/var/tmp/folinel-loadtest-0123456789ab')

    def test_stop_only_targets_test_units(self):
        with patch.object(control.subprocess, 'run') as run:
            control.stop()
        self.assertEqual(run.call_args.args[0], ['systemctl', 'stop', *control.UNITS])
        self.assertTrue(all(name.startswith('folinel-loadtest-') for name in control.UNITS))

    def test_cleanup_refuses_active_test_process(self):
        with patch.object(control, 'stop'), \
             patch.object(control, 'units_status', return_value={'test': {'ActiveState': 'active'}}), \
             patch.object(control.shutil, 'rmtree') as remove, self.assertRaises(RuntimeError):
            control.cleanup(Path('/var/tmp/folinel-loadtest-0123456789ab'))
        remove.assert_not_called()

    def test_restart_limits_only_test_proxy_to_1024m(self):
        with patch.object(Path, 'exists', return_value=False), \
             patch.object(Path, 'is_file', return_value=True), \
             patch.object(control, 'health', return_value=True), \
             patch.object(control, 'start_unit') as start:
            control.start_existing(Path('/var/tmp/folinel-loadtest-0123456789ab'))
        self.assertEqual([call.args[1] for call in start.call_args_list], control.UNITS)
        self.assertEqual([call.args[3] for call in start.call_args_list],
                         ['512M', '1536M', '1024M'])

    def test_setup_rejects_unbounded_users_before_any_io(self):
        for value in (0, 4001, True, 1.5):
            with self.subTest(value=value), self.assertRaises(ValueError):
                control.setup(Path('/var/tmp/folinel-loadtest-0123456789ab'), '127.0.0.1', value)

    def test_cpu_counts_iowait_as_idle(self):
        with patch.object(Path, 'read_text', return_value='cpu 10 2 3 20 5 1 1 0\n'):
            self.assertEqual(control.cpu_ticks(), (42, 25))

    def test_available_memory_is_bytes(self):
        with patch.object(Path, 'read_text', return_value='MemTotal: 1000 kB\nMemAvailable: 700 kB\n'):
            self.assertEqual(control.memory_available(), 700 * 1024)


if __name__ == '__main__':
    unittest.main()
