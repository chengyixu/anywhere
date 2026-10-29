"""Checks for bounded, locally signed native acceptance execution."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).with_name('native-acceptance.py')
spec = importlib.util.spec_from_file_location('native_acceptance', SCRIPT)
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)


class NativeAcceptanceTests(unittest.TestCase):
    def test_success_and_failure_preserve_process_status(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / 'command.log'
            self.assertEqual(acceptance.run_bounded(
                [sys.executable, '-I', '-c', 'print("bounded command")'], log, 5), 0)
            self.assertIn('bounded command', log.read_text())
            self.assertEqual(acceptance.run_bounded(
                [sys.executable, '-I', '-c', 'raise SystemExit(7)'], log, 5), 7)

    def test_timeout_stops_owned_descendant_and_preserves_unrelated_process(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker = root / 'escaped-child'
            child = 'import time,pathlib; time.sleep(1.5); pathlib.Path(%r).touch()' % str(marker)
            parent = ('import subprocess,sys,time; '
                      'subprocess.Popen([sys.executable,"-I","-c",%r]); '
                      'print("child started",flush=True); time.sleep(10)') % child
            unrelated = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(10)'])
            try:
                started = time.monotonic()
                with self.assertRaises(subprocess.TimeoutExpired):
                    acceptance.run_bounded([sys.executable, '-I', '-c', parent], root / 'timeout.log', .5)
                self.assertLess(time.monotonic() - started, 4)
                self.assertIn('child started', (root / 'timeout.log').read_text())
                time.sleep(1.6)
                self.assertFalse(marker.exists(), 'owned child escaped timeout cleanup')
                self.assertIsNone(unrelated.poll(), 'cleanup affected an unrelated process')
            finally:
                unrelated.terminate()
                unrelated.wait(timeout=5)

    def test_only_completed_nonempty_ui_results_pass(self):
        passed = {'result': 'Passed', 'passedTests': 1, 'failedTests': 0,
                  'skippedTests': 0, 'totalTestCount': 1}
        self.assertTrue(acceptance.tests_passed(passed))
        for update in [
            {'result': 'Failed'}, {'passedTests': 0}, {'failedTests': 1},
            {'skippedTests': 1}, {'totalTestCount': 0}, {'result': 'Unknown'},
        ]:
            with self.subTest(update=update):
                self.assertFalse(acceptance.tests_passed({**passed, **update}))
        self.assertFalse(acceptance.tests_passed({}))


if __name__ == '__main__':
    unittest.main()
