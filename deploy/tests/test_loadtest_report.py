"""压测报告中的部分失败不能因为退出码为零而被当作通过。"""
import copy
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    'loadtest_run', Path(__file__).resolve().parents[1] / 'loadtest/run.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class LoadtestReportTests(unittest.TestCase):
    def setUp(self):
        self.report = {'status': {'completed': True, 'aborted': False},
                       'sse': {'target': 10, 'peakActive': 10}}

    def test_complete_report_passes(self):
        self.assertTrue(runner.report_passed(self.report))

    def test_missing_connections_do_not_pass(self):
        self.report['sse']['peakActive'] = 9
        self.assertFalse(runner.report_passed(self.report))

    def test_partial_failures_do_not_pass(self):
        for section, field in [('operations', 'failed'), ('http', 'finalFailures'),
                               ('consistency', 'failures'), ('consistency', 'bodyFailures'),
                               ('consistency', 'extensionSnapshotFailures'),
                               ('reconnectDrill', 'failedAccounts'), ('sse', 'missedNotifications')]:
            report = copy.deepcopy(self.report)
            report[section] = {field: 1}
            with self.subTest(section=section, field=field):
                self.assertFalse(runner.report_passed(report))

    def test_aborted_or_incomplete_does_not_pass(self):
        self.report['status']['aborted'] = True
        self.assertFalse(runner.report_passed(self.report))
        self.report['status'] = {'completed': False}
        self.assertFalse(runner.report_passed(self.report))

    def test_idle_probe_must_reach_full_target(self):
        report = {'kind': 'idle_sse_only', 'activeBeforeClose': 199,
                  'targetConnections': 200, 'failures': 1, 'unexpectedDrops': 0}
        self.assertFalse(runner.report_passed(report))
        report.update(activeBeforeClose=200, failures=0)
        self.assertTrue(runner.report_passed(report))

    def test_access_rejection_is_not_a_capacity_failure(self):
        self.report.update(status={'aborted': True, 'abortReason': 'all_operations_failed'})
        self.report['http'] = {'finalFailures': 10, 'statusDistribution': {'403': 10}}
        self.assertEqual(runner.classify_report(self.report), 'access_rejected_not_capacity')

    def test_incomplete_business_coverage_is_not_a_capacity_pass(self):
        self.report.update(scenario='mixed', config={'users': 5})
        self.report['operations'] = {'succeeded': 4}
        self.assertFalse(runner.report_passed(self.report))
        self.assertEqual(runner.classify_report(self.report), 'inadequate_business_coverage')
        self.report['operations'] = {'succeeded': 40, 'successfulAccounts': 4}
        self.assertFalse(runner.report_passed(self.report))
        self.report['operations']['successfulAccounts'] = 5
        self.assertTrue(runner.report_passed(self.report))

    def test_probe_keeps_quality_and_availability_distinct(self):
        self.assertEqual(runner.classify_report(self.report), 'strict_pass')
        self.report['operations'] = {'succeeded': 50, 'failed': 1}
        self.assertEqual(runner.classify_report(self.report), 'degraded_but_business_succeeded')
        self.report['status'] = {'aborted': True, 'abortReason': 'startup_connection_failure'}
        self.assertEqual(runner.classify_report(self.report), 'initialization_failed_or_partial')
        self.report['status']['abortReason'] = 'all_operations_failed'
        self.report['operations'] = {'succeeded': 0, 'failed': 20}
        self.assertEqual(runner.classify_report(self.report), 'no_successful_business_after_retries')


if __name__ == '__main__':
    unittest.main()
