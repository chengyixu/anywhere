#!/usr/bin/env python3
"""Run the local native UI contract journey on an explicitly selected installed simulator.

No devices/runtimes are created, downloaded, erased, restarted or substituted.
Evidence stays in ignored ios/artifacts/native-acceptance; this does not verify live cloud access.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import time

IOS_ROOT = Path(__file__).resolve().parents[1]


def stop_owned(process):
    """Terminate only a process group created by this runner, including its children."""
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait(timeout=2)


def run_bounded(command, log, timeout, env=None):
    with Path(log).open('w') as output:
        process = subprocess.Popen(command, stdout=output, stderr=subprocess.STDOUT,
                                   cwd=IOS_ROOT.parent, env=env, start_new_session=True)
        try:
            return process.wait(timeout=timeout)
        finally:
            stop_owned(process)


def tests_passed(summary):
    return (summary.get('result') == 'Passed'
            and summary.get('passedTests', 0) > 0
            and summary.get('failedTests') == 0
            and summary.get('skippedTests') == 0
            and summary.get('totalTestCount') == summary.get('passedTests'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--developer-dir', required=True, type=Path,
                        help='Contents/Developer of an already installed Xcode')
    parser.add_argument('--device', required=True, help='Existing simulator UDID; never booted or reset here')
    parser.add_argument('--timeout', type=int, default=120, choices=range(60, 121), metavar='60..120')
    args = parser.parse_args()
    xcodebuild = args.developer_dir / 'usr/bin/xcodebuild'
    if not xcodebuild.is_file():
        parser.error('The selected installed Xcode developer directory has no xcodebuild')
    env = {**os.environ, 'DEVELOPER_DIR': str(args.developer_dir)}
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')
    evidence = IOS_ROOT / 'artifacts/native-acceptance' / stamp
    evidence.mkdir(parents=True)
    deadline = time.monotonic() + args.timeout
    fixture = None
    report = {'result': 'blocked', 'scope': 'local contract fixture; no live cloud acceptance',
              'device': args.device, 'evidence': str(evidence), 'timeoutSeconds': args.timeout}
    exit_code = 1
    try:
        # The diagnostic is useful even when CoreSimulator does not answer. Still attempt xcodebuild once.
        try:
            report['simulatorQueryExitCode'] = run_bounded(
                ['/usr/bin/xcrun', 'simctl', 'list', 'devices', 'available', '-j'],
                evidence / 'simulator-query.json', 8, env)
        except subprocess.TimeoutExpired:
            report['simulatorQuery'] = 'timed out after 8 seconds'
        with (evidence / 'fixture.log').open('w') as fixture_log:
            fixture = subprocess.Popen([sys.executable, '-I', str(IOS_ROOT / 'scripts/ui-contract-server.py')],
                                       stdout=subprocess.PIPE, stderr=fixture_log,
                                       cwd=IOS_ROOT.parent, start_new_session=True)
            with selectors.DefaultSelector() as selector:
                selector.register(fixture.stdout, selectors.EVENT_READ)
                if not selector.select(timeout=2):
                    raise RuntimeError('Local fixture did not become ready within 2 seconds')
                ready = fixture.stdout.readline()
            fixture_log.write(ready.decode(errors='replace'))
            fixture_log.flush()
            if ready.strip() != b'Native UI contract server ready on loopback':
                raise RuntimeError('Local fixture failed to bind; inspect fixture.log')
            command = [str(xcodebuild), '-project', str(IOS_ROOT / 'Anywhere.xcodeproj'),
                       '-scheme', 'Anywhere', '-configuration', 'Debug', '-sdk', 'iphonesimulator',
                       '-destination', 'platform=iOS Simulator,id=' + args.device,
                       '-destination-timeout', '15', '-derivedDataPath', str(IOS_ROOT / '.derivedData'),
                       '-resultBundlePath', str(evidence / 'ui.xcresult'),
                       '-parallel-testing-enabled', 'NO',
                       '-maximum-concurrent-test-simulator-destinations', '1',
                       '-disableAutomaticPackageResolution', '-skipPackageUpdates',
                       '-test-timeouts-enabled', 'YES', '-default-test-execution-time-allowance', '60',
                       '-maximum-test-execution-time-allowance', '90',
                       '-only-testing:AnywhereUITests/AnywhereUITests/testNativeProjectChatSearchRegistryAndDisconnect',
                       'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGNING_REQUIRED=YES', 'CODE_SIGN_IDENTITY=-',
                       'CODE_SIGN_STYLE=Manual', 'DEVELOPMENT_TEAM=', 'test']
            report['xcodebuildExitCode'] = run_bounded(command, evidence / 'xcodebuild.log',
                                                     max(1, deadline - time.monotonic() - 8), env)
            if report['xcodebuildExitCode'] != 0:
                raise RuntimeError('xcodebuild failed; inspect xcodebuild.log')
            summary_path = evidence / 'test-summary.json'
            rc = run_bounded(['/usr/bin/xcrun', 'xcresulttool', 'get', 'test-results', 'summary',
                              '--path', str(evidence / 'ui.xcresult'), '--format', 'json'],
                             summary_path, max(1, deadline - time.monotonic()), env)
            if rc != 0:
                raise RuntimeError('Could not inspect completed UI test results')
            summary = json.loads(summary_path.read_text())
            if not tests_passed(summary):
                raise RuntimeError('UI results contain failures, skips, or no completed tests')
            report.update(result='passed', passedTests=summary['passedTests'])
            exit_code = 0
    except subprocess.TimeoutExpired:
        report['reason'] = 'Native acceptance deadline reached; only owned command processes were stopped'
        exit_code = 124
    except (OSError, RuntimeError, ValueError) as error:
        report['reason'] = str(error)
    finally:
        if fixture is not None:
            stop_owned(fixture)
            if fixture.stdout is not None:
                fixture.stdout.close()
        (evidence / 'outcome.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))
    return exit_code


if __name__ == '__main__':
    raise SystemExit(main())
