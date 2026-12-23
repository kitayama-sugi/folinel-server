"""晚高峰复跑入口与丢包接线的安全回归。"""
import argparse
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / f'loadtest/{name}.py')
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


night = module('night')
runner = module('run')


class NightTests(unittest.TestCase):
    def plan(self):
        return {'users': 1000, 'seconds': 2400, 'interval': 30, 'ramp-seconds': 240,
                'scenario': 'mixed', 'max-inflight': 64, 'connect-concurrency': 8}

    def test_valid_plans(self):
        plan = self.plan()
        self.assertEqual(night.validate_plan([plan]), [plan])
        expanded = {**plan, 'users': 4000, 'connect-concurrency': 16}
        self.assertEqual(night.validate_plan([expanded]), [expanded])
        self.assertEqual(night.loss_rates('0,1,3,5,10'), [0, 1, 3, 5, 10])

    def test_loss_must_be_finite_increasing_and_include_baseline(self):
        for value in ['5,10', '0,5,5', '0,nan', '0,101', '0,-1', '0,inf', 'bad']:
            with self.subTest(value=value), self.assertRaises(argparse.ArgumentTypeError):
                night.loss_rates(value)

    def test_rejects_invalid_or_unbounded_workload(self):
        for key, value in [('users', 4001), ('users', True), ('seconds', 0),
                           ('interval', float('nan')), ('loss-percent', float('inf')),
                           ('max-inflight', 65), ('scenario', 'idle'), ('unknown', 'value')]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                night.validate_plan([{**self.plan(), key: value}])

    def test_output_must_not_be_in_project(self):
        with self.assertRaises(ValueError):
            night.checked_output(str(night.PROJECT / 'private-test-credentials'))

    def test_existing_results_are_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory, self.assertRaises(ValueError):
            night.checked_output(directory)

    def test_loss_requires_explicit_namespace_wrapper(self):
        self.assertEqual(runner.client_command('/client', ['--users', '1'], {}, False),
                         ['/client', '--users', '1'])
        with self.assertRaises(ValueError):
            runner.client_command('/client', [], {'loss-percent': 1}, False)
        command = runner.client_command('/client', ['--users', '1'], {'loss-percent': 5}, True)
        self.assertEqual(command[2:], ['--client', '/client', '--loss-percent', '5', '--', '--users', '1'])
        self.assertTrue(command[1].endswith('/loadtest/netem.py'))

    def test_invalid_loss_rejected_before_remote_watch(self):
        for loss in [True, -1, 101, float('nan'), float('inf'), '5']:
            with self.subTest(loss=loss), self.assertRaises(ValueError):
                runner.client_command('/client', [], {'loss-percent': loss}, True)

    def test_process_tree_rss_only_walks_descendants(self):
        def children(path):
            return {'/proc/1/task/1/children': '2 3', '/proc/2/task/2/children': '4',
                    '/proc/3/task/3/children': '', '/proc/4/task/4/children': ''}[str(path)]
        with patch.object(runner, 'process_rss', side_effect=lambda pid: pid * 10), \
             patch.object(Path, 'read_text', children):
            self.assertEqual(runner.process_tree_rss(1), 100)


if __name__ == '__main__':
    unittest.main()
