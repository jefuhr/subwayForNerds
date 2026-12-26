#!/usr/bin/env python3
"""Exercise deployment scripts with isolated Git repos and simulated SSH/npm/HTTP."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

APP = 'sfn'
SCRIPT = Path(__file__).resolve().parents[1] / f'deploy/deploy-{APP}.sh'

STUB = r"""
import io, json, os, pathlib, subprocess, sys, tarfile
root = pathlib.Path(os.environ['DEPLOY_TEST_ROOT'])
app = os.environ['DEPLOY_TEST_APP']
fail = os.environ.get('DEPLOY_TEST_FAIL', '')
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
def event(kind, **fields):
	with (root / 'events.jsonl').open('a') as output:
		output.write(json.dumps(dict(kind=kind, **fields)) + '\n')
def finish(code=0): sys.exit(code)
if name == 'sleep': finish()
if name == 'npm':
	action = args[-1]
	event('npm', action=action)
	if action == 'test':
		if fail == 'test-diagnostics':
			print('TAP version 13')
			print('not ok 1 - a failing fixture')
			print('  ---')
			print('  failureType: \'testCodeFailure\'')
			print('  error: \'fixture assertion failed\'')
			print('  actual: \'private assertion value\'')
			print('  stack: |-')
			print('    private stack details')
			print('  ...')
			print('    not ok 1 - a failing subtest')
			print('      ---')
			print('      error: |-')
			print('        fixture error summary')
			print('        private multiline assertion details')
			print('      ...')
			print('# private test output')
			print('private stderr output', file=sys.stderr, flush=True)
			print('ok 2 - a passing fixture')
			print('  ---')
			print('  duration_ms: 1')
			print('  ...')
			print('1..2')
			print('# tests 2\n# suites 0\n# pass 1\n# fail 1')
			print('# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 2')
			finish(1)
		finish(1 if fail == 'tests' else 0)
	if action == 'build':
		event('build', code=pathlib.Path('source.txt').read_text(), base=os.environ.get('APP_BASE'))
		if fail == 'build': finish(1)
		pathlib.Path('dist').mkdir()
		pathlib.Path('dist/index.html').write_text('fixture assets')
		pathlib.Path('dist/sw.js').write_text('fixture worker')
		finish()
	finish(97)
if name == 'curl':
	url = args[-1]
	event('https', url=url)
	if '-w' in args:
		count_file = root / 'http-attempts'
		count = int(count_file.read_text()) if count_file.exists() else 0
		count_file.write_text(str(count + 1))
		print('500' if fail == 'https' or (fail == 'warming' and count < 2) else '200', end=''); finish()
	if url.endswith('/api/v1/health'):
		print(json.dumps({'feeds': [{'id': 'fixture', 'timestamp': 1, 'age': 1}], 'stationCount': 1, 'status': 'healthy'}))
	elif app == 'sfn':
		print('<html></html>' if fail == 'assets' else '<script src="/assets/app.js"></script>')
	else:
		print('<script src="app.js?v=123"></script>')
	finish()
if name != 'ssh': finish(98)
command = args[-1]
event('ssh', command=command)
if 'cat ' in command and 'cat >' not in command and 'DEPLOYED_SHA' in command:
	print(os.environ['DEPLOY_TEST_OLD_SHA']); finish()
if 'cat ' in command and 'config/display.json' in command:
	print('{}'); finish()
if 'grep -oP' in command:
	print('/wrong/' if fail == 'base' else '/'); finish()
if 'tar --exclude=' in command and '-czf -' in command:
	event('backup')
	if fail == 'backup': finish(1)
	with tarfile.open(fileobj=sys.stdout.buffer, mode='w|gz') as archive:
		body = b'private fixture configuration'
		entry = tarfile.TarInfo('fixture/config'); entry.size = len(body)
		archive.addfile(entry, io.BytesIO(body))
	finish()
if 'tar -x ' in command or 'tar -xf -' in command:
	data = sys.stdin.buffer.read()
	with tarfile.open(fileobj=io.BytesIO(data)) as archive:
		event('sync', code=archive.extractfile('source.txt').read().decode(), members=archive.getnames(), command=command)
	finish()
if 'dist.incoming' in command:
	data = sys.stdin.buffer.read()
	with tarfile.open(fileobj=io.BytesIO(data)) as archive:
		event('dist', members=archive.getnames())
	finish()
if 'npm ci' in command:
	event('dependencies'); finish(1 if fail == 'dependencies' else 0)
if 'systemctl restart' in command:
	event('restart'); finish()
if 'systemctl is-active' in command:
	print('failed' if fail == 'start' else 'active'); finish()
if 'journalctl' in command:
	print('fixture service log'); finish()
if command.startswith('test -d ') or command.startswith('test -f '): finish()
if 'cat >' in command:
	sha = sys.stdin.read().strip()
	event('marker', sha=sha)
	(root / 'DEPLOYED_SHA').write_text(sha)
	finish()
print('Unhandled fixture command: ' + command, file=sys.stderr)
finish(99)
"""


class DeploymentTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix=f'{APP}-deploy-test-')
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.repo = self.root / 'repo'
		self.repo.mkdir()
		self.backups = self.root / 'backups with spaces'
		self.test_logs = self.root / 'private state' / 'test failures'
		for name, body in {
			'source.txt': 'previous source',
			'package.json': '{"version":"1"}',
			'package-lock.json': '{}',
			'config/display.json': '{}',
			'public/data/display-data.json': '{}',
			'vite.config.ts': "export default { base: process.env.APP_BASE || '/subwaysForNerds/' }",
			'test/unit.test.ts': 'fixture test',
			'.gitignore': '.env\nnode_modules/\n',
		}.items():
			file = self.repo / name
			file.parent.mkdir(parents=True, exist_ok=True)
			file.write_text(body)
		(self.repo / 'node_modules').mkdir()
		self.git('init', '-q', '-b', 'mobile' if APP == 'did' else 'main')
		self.git('add', '.')
		self.git('-c', 'user.name=Deploy Test', '-c', 'user.email=deploy@example.invalid', 'commit', '-qm', 'previous')
		self.previous = self.git('rev-parse', 'HEAD').stdout.strip()
		(self.repo / 'source.txt').write_text('committed release')
		(self.repo / 'package.json').write_text('{"version":"2"}')
		self.git('add', '.')
		self.git('-c', 'user.name=Deploy Test', '-c', 'user.email=deploy@example.invalid', 'commit', '-qm', 'release')
		self.sha = self.git('rev-parse', 'HEAD').stdout.strip()
		(self.repo / 'source.txt').write_text('unfinished local work')
		(self.repo / '.env').write_text('LOCAL_SECRET=must-not-ship')
		self.bin = self.root / 'bin'
		self.bin.mkdir()
		stub = self.bin / 'stub'
		stub.write_text(f'#!{sys.executable}\n' + STUB)
		stub.chmod(0o700)
		for name in ('ssh', 'npm', 'curl', 'sleep'):
			(self.bin / name).symlink_to(stub)

	def git(self, *args):
		return subprocess.run(['git', '-C', str(self.repo), *args], check=True, text=True, capture_output=True)

	def run_script(self, *args, fail='', overrides=None, before=''):
		env = dict(os.environ, PATH=str(self.bin) + ':' + os.environ['PATH'],
				   BACKUP_DIR=str(self.backups), SFN_TEST_LOG_DIR=str(self.test_logs),
				   UNRELATED_SECRET='must-not-be-saved', DEPLOY_TEST_ROOT=str(self.root),
				   DEPLOY_TEST_APP=APP, DEPLOY_TEST_FAIL=fail, DEPLOY_TEST_OLD_SHA=self.previous)
		env[APP.upper() + '_REPO'] = str(self.repo)
		env.pop(APP.upper() + '_BRANCH', None)
		for name, value in (overrides or {}).items():
			if value is None:
				env.pop(name, None)
			else:
				env[name] = value
		# The HTTPS failure fixture exercises every retry; self-hosted CI can be busy
		# compiling iOS at the same time, so allow the simulated retries to finish.
		# `before` runs in the same process, so its $$ is the script's own PID.
		return subprocess.run(['/bin/bash', '-c', before + '\nexec /bin/bash "$0" "$@"', str(SCRIPT), '--branch', self.sha, *args],
							  env=env, stdin=subprocess.DEVNULL, text=True, capture_output=True, timeout=60)

	def events(self):
		file = self.root / 'events.jsonl'
		return [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []

	def test_dry_run_does_not_test_build_back_up_or_write(self):
		result = self.run_script('--dry-run')
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		self.assertTrue(all(event['kind'] == 'ssh' for event in self.events()))
		self.assertFalse(self.backups.exists())

	def test_success_ships_selected_commit_and_records_it_after_verification(self):
		result = self.run_script()
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		self.assertEqual((self.root / 'DEPLOYED_SHA').read_text(), self.sha)
		events = self.events()
		sync = next(event for event in events if event['kind'] == 'sync')
		self.assertEqual(sync['code'], 'committed release')
		self.assertNotIn('.env', sync['members'])
		if APP == 'did':
			self.assertIn('--exclude=config/display.json', sync['command'])
			self.assertIn('--exclude=public/data/display-data.json', sync['command'])
		else:
			build = next(event for event in events if event['kind'] == 'build')
			self.assertEqual(build['code'], 'committed release')
			self.assertEqual(build['base'], '/')
			self.assertTrue(any(event.get('url', '').endswith('/assets/app.js') for event in events))
		kinds = [event['kind'] for event in events]
		self.assertLess(kinds.index('backup'), kinds.index('sync'))
		self.assertLess(max(i for i, kind in enumerate(kinds) if kind == 'https'), kinds.index('marker'))
		archives = list(self.backups.glob('*.tgz'))
		self.assertEqual(len(archives), 1)
		self.assertEqual(archives[0].stat().st_mode & 0o777, 0o600)
		self.assertFalse(list(self.backups.glob('*.partial.*')))
		with tarfile.open(archives[0]) as archive:
			self.assertEqual(archive.extractfile('fixture/config').read(), b'private fixture configuration')

	def test_health_checks_wait_for_startup_and_use_current_site(self):
		result = self.run_script(fail='warming')
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		urls = [event['url'] for event in self.events() if event['kind'] == 'https']
		self.assertTrue(urls)
		self.assertTrue(all(url.startswith('https://subwaysfornerds.juliet.nyc/') for url in urls))
		self.assertFalse(any('/ferryTimesMobile/' in url or '/subwaysForNerds/' in url for url in urls))

	def test_git_worktree_is_accepted(self):
		linked = self.root / 'linked'
		self.git('worktree', 'add', '-q', '--detach', str(linked), self.sha)
		self.repo = linked
		result = self.run_script('--dry-run')
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

	def test_test_failure_prevents_backup_and_deployment(self):
		result = self.run_script(fail='tests')
		self.assertNotEqual(result.returncode, 0)
		self.assertFalse(any(event['kind'] in ('backup', 'sync', 'marker') for event in self.events()))

	def test_test_failure_logs_failing_tap_results_and_summary_only(self):
		result = self.run_script(fail='test-diagnostics')
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		for line in ('not ok 1 - a failing fixture', 'fixture assertion failed',
					 'not ok 1 - a failing subtest', 'fixture error summary', '# fail 1'):
			self.assertIn(line, output)
		# Match the fixture's own strings: a printed path may contain "private".
		for text in ('private assertion value', 'private stack details', 'private multiline assertion details',
					 'private test output', 'private stderr output', 'must-not-be-saved'):
			self.assertNotIn(text, output)
		self.assertNotIn('ok 2 - a passing fixture', output)
		self.assertEqual([event['action'] for event in self.events() if event['kind'] == 'npm'], ['test'])
		self.assertTrue(all(event['kind'] in ('ssh', 'npm') for event in self.events()))
		self.assertFalse(self.backups.exists())

	def test_test_failure_keeps_full_output_in_a_private_local_file(self):
		result = self.run_script(fail='test-diagnostics')
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		logs = list(self.test_logs.glob('*')) if self.test_logs.exists() else []
		self.assertEqual(len(logs), 1, output)
		self.assertIn(str(logs[0]), output)
		self.assertIn(self.sha[:7], logs[0].name)
		saved = logs[0].read_text()
		for line in ('TAP version 13', "actual: 'private assertion value'", 'private stack details',
					 'private multiline assertion details', '# private test output', 'private stderr output',
					 'ok 2 - a passing fixture', '# duration_ms 2'):
			self.assertIn(line, saved)
		self.assertNotIn('must-not-be-saved', saved)
		self.assertEqual(logs[0].stat().st_mode & 0o777, 0o600)
		self.assertEqual(self.test_logs.stat().st_mode & 0o777, 0o700)

	def test_only_the_newest_five_failed_test_logs_are_kept(self):
		self.test_logs.mkdir(parents=True)
		for day in range(1, 8):
			(self.test_logs / f'npm-test-2020010{day}T000000Z-abcdef0-1.log').write_text('old')
		(self.test_logs / 'unrelated.log').write_text('keep me')
		result = self.run_script(fail='test-diagnostics')
		self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
		names = sorted(path.name for path in self.test_logs.glob('npm-test-*.log'))
		self.assertEqual(names[:4], [f'npm-test-2020010{day}T000000Z-abcdef0-1.log' for day in range(4, 8)])
		self.assertEqual(len(names), 5)
		self.assertIn(self.sha[:7], names[4])
		self.assertTrue((self.test_logs / 'unrelated.log').exists())

	def add_old_test_logs(self, directory, year=2020):
		names = [f'npm-test-{year}010{day}T000000Z-abcdef0-1.log' for day in range(1, 8)]
		for name in names:
			(directory / name).write_text('old')
		return names

	def test_pruning_ignores_files_and_links_this_script_did_not_write(self):
		self.test_logs.mkdir(parents=True)
		old = self.add_old_test_logs(self.test_logs)
		target = self.root / 'elsewhere.log'
		target.write_text('someone else')
		link = self.test_logs / 'npm-test-20190101T000000Z-abcdef0-1.log'
		link.symlink_to(target)
		(self.test_logs / 'npm-test-20190102T000000Z-abcdef0-1.log').mkdir()
		others = ['npm-test-000-not-ours.log', 'npm-test-20190101T000000Z-notes.log',
				  'npm-test-20190101T000000Z-abcdef0-1-copy.log', 'npm-test-20190103T000000Z-ABCDEF0-1.log',
				  'npm-test-20190101T000000Z-abcdef0-1.log.log']
		for name in others:
			(self.test_logs / name).write_text('keep me')
		result = self.run_script(fail='test-diagnostics')
		self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
		for name in others:
			self.assertTrue((self.test_logs / name).exists(), name)
		self.assertTrue(link.is_symlink())
		self.assertEqual(target.read_text(), 'someone else')
		self.assertTrue((self.test_logs / 'npm-test-20190102T000000Z-abcdef0-1.log').is_dir())
		self.assertEqual([name for name in old if (self.test_logs / name).exists()], old[-4:])

	def test_nothing_is_pruned_through_a_linked_directory(self):
		shared = self.root / 'shared'
		shared.mkdir()
		old = self.add_old_test_logs(shared)
		self.test_logs.parent.mkdir()
		self.test_logs.symlink_to(shared)
		for suffix in ('', '/'):
			with self.subTest(suffix=suffix):
				self.test_logs = str(self.test_logs) + suffix
				result = self.run_script(fail='test-diagnostics')
				output = result.stdout + result.stderr
				self.assertEqual(result.returncode, 1, output)
				self.assertTrue(all((shared / name).exists() for name in old), output)
				self.assertIn('not removing old test output', output)

	def test_newly_saved_log_survives_pruning_when_older_logs_have_later_dates(self):
		self.test_logs.mkdir(parents=True)
		old = self.add_old_test_logs(self.test_logs, year=2099)
		result = self.run_script(fail='test-diagnostics')
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		new = [path for path in self.test_logs.iterdir() if path.name not in old]
		self.assertEqual(len(new), 1, output)
		self.assertIn(str(new[0]), output)
		self.assertIn('private stack details', new[0].read_text())
		self.assertEqual(len(list(self.test_logs.iterdir())), 5)

	def assert_blocked_without_saving(self, result, reason):
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		self.assertIn(reason, output)
		self.assertIn('could not save the full test output', output)
		self.assertNotIn('full test output on this machine', output)
		self.assertIn('not ok 1 - a failing fixture', output)
		self.assertIn('tests failed — not deploying', output)
		self.assertTrue(all(event['kind'] in ('ssh', 'npm') for event in self.events()))

	def test_relative_log_directory_is_refused_and_never_follows_cdpath(self):
		other = self.root / 'other project' / 'logs'
		other.mkdir(parents=True)
		old = self.add_old_test_logs(other)
		for value in ('logs', './logs', 'logs/'):
			with self.subTest(value=value):
				result = self.run_script(fail='test-diagnostics', overrides={
					'SFN_TEST_LOG_DIR': value, 'CDPATH': str(other.parent)})
				self.assertEqual(sorted(path.name for path in other.iterdir()), old)
				self.assertFalse((self.repo / 'logs').exists())
				self.assert_blocked_without_saving(result, 'must be an absolute path')

	def test_ambiguous_log_directory_is_refused_and_nothing_is_pruned(self):
		self.test_logs.mkdir(parents=True)
		old = self.add_old_test_logs(self.test_logs)
		link = self.root / 'link'
		link.symlink_to(self.test_logs)
		for value in (f'{self.test_logs}\n', f'{self.test_logs}\r', f'{link}/.', f'{link}/./',
					  f'{self.test_logs}/../{self.test_logs.name}', '/'):
			with self.subTest(value=value):
				result = self.run_script(fail='test-diagnostics', overrides={'SFN_TEST_LOG_DIR': value})
				self.assertEqual(sorted(path.name for path in self.test_logs.iterdir()), old)
				self.assertEqual([path.name for path in self.test_logs.parent.iterdir()], [self.test_logs.name])
				self.assert_blocked_without_saving(result, 'must be an absolute path')

	def test_absolute_log_directory_with_unusual_characters_is_used_exactly(self):
		directory = self.root / 'logs [a] * ü'
		result = self.run_script(fail='test-diagnostics', overrides={'SFN_TEST_LOG_DIR': f'{directory}//'})
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		logs = list(directory.iterdir())
		self.assertEqual(len(logs), 1, output)
		self.assertIn(f'full test output on this machine: {logs[0]}\n', output)
		self.assertIn('private stack details', logs[0].read_text())

	def test_existing_destination_is_never_replaced(self):
		(self.bin / 'date').write_text('#!/bin/sh\necho 20260101T000000Z\n')
		(self.bin / 'date').chmod(0o700)
		self.test_logs.mkdir(parents=True)
		missing = self.root / 'missing'
		for kind, command in (('file', 'printf original > "$saved"'), ('link', f'ln -s "{missing}" "$saved"')):
			with self.subTest(kind=kind):
				before = f'saved="{self.test_logs}/npm-test-20260101T000000Z-{self.sha[:7]}-$$.log"\n{command}'
				result = self.run_script(fail='test-diagnostics', before=before)
				self.assert_blocked_without_saving(result, 'already exists')
				entries = list(self.test_logs.iterdir())
				self.assertEqual(len(entries), 1)
				if kind == 'file':
					self.assertEqual(entries[0].read_text(), 'original')
				else:
					self.assertTrue(entries[0].is_symlink())
					self.assertFalse(missing.exists())
				entries[0].unlink()

	def test_missing_home_refuses_to_save_without_touching_the_filesystem(self):
		# Record directory creation instead of performing it, in case of a regression.
		requests = self.root / 'mkdir-requests'
		(self.bin / 'mkdir').write_text(f'#!/bin/sh\necho "$@" >> "{requests}"\nexit 1\n')
		(self.bin / 'mkdir').chmod(0o700)
		for home in (None, ''):
			with self.subTest(home=home):
				result = self.run_script(fail='test-diagnostics', overrides={
					'HOME': home, 'SFN_TEST_LOG_DIR': None, 'SFN_KEY': str(self.root / 'key')})
				self.assertFalse(requests.exists(), requests.read_text() if requests.exists() else '')
				self.assert_blocked_without_saving(result, 'HOME is not set')

	def test_default_log_directory_is_under_home(self):
		home = self.root / 'home'
		home.mkdir()
		result = self.run_script(fail='test-diagnostics', overrides={'HOME': str(home), 'SFN_TEST_LOG_DIR': None})
		self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
		self.assertEqual(len(list((home / '.local/state/subways-for-nerds/test-failures').iterdir())), 1)

	def test_unsaved_test_output_still_reports_and_blocks_deployment(self):
		self.test_logs.parent.write_text('a file where the directory should be')
		result = self.run_script(fail='test-diagnostics')
		output = result.stdout + result.stderr
		self.assertEqual(result.returncode, 1, output)
		self.assertIn('could not save the full test output', output)
		self.assertIn('not ok 1 - a failing fixture', output)
		self.assertIn('tests failed — not deploying', output)
		self.assertTrue(all(event['kind'] in ('ssh', 'npm') for event in self.events()))

	def test_passing_tests_leave_no_saved_output(self):
		result = self.run_script()
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		self.assertFalse(self.test_logs.exists())

	def test_backup_failure_prevents_sync_and_leaves_no_partial_archive(self):
		result = self.run_script(fail='backup')
		self.assertNotEqual(result.returncode, 0)
		self.assertFalse(any(event['kind'] in ('sync', 'marker') for event in self.events()))
		self.assertEqual(list(self.backups.iterdir()), [])

	def test_runtime_dependency_failure_never_records_success(self):
		result = self.run_script(fail='dependencies')
		self.assertNotEqual(result.returncode, 0)
		self.assertIn('dependencies', [event['kind'] for event in self.events()])
		self.assertFalse((self.root / 'DEPLOYED_SHA').exists())
		self.assertFalse(any(event['kind'] == 'restart' for event in self.events()))

	def test_service_or_https_failure_never_records_success(self):
		for fail in ('start', 'https'):
			with self.subTest(fail=fail):
				result = self.run_script(fail=fail)
				self.assertNotEqual(result.returncode, 0)
				self.assertFalse((self.root / 'DEPLOYED_SHA').exists())
				self.assertTrue(list(self.backups.glob('*.tgz')))

	def test_build_failure_prevents_backup_and_sync(self):
		result = self.run_script(fail='build')
		self.assertNotEqual(result.returncode, 0)
		self.assertFalse(any(event['kind'] in ('backup', 'sync', 'marker') for event in self.events()))

	def test_mount_point_mismatch_fails_before_backup_or_sync(self):
		result = self.run_script(fail='base')
		self.assertNotEqual(result.returncode, 0)
		self.assertIn('refusing to deploy', result.stdout + result.stderr)
		self.assertFalse(any(event['kind'] in ('backup', 'sync', 'marker') for event in self.events()))

	def test_backup_preserves_availability_and_leaves_feed_state_untouched(self):
		result = self.run_script()
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		command = next(event['command'] for event in self.events() if event['kind'] == 'ssh' and 'tar --exclude=' in event['command'])
		self.assertIn('--exclude=subways-for-nerds/state', command)
		self.assertNotIn('systemctl stop', command)

	def test_missing_assets_prevent_success_marker(self):
		result = self.run_script(fail='assets')
		self.assertNotEqual(result.returncode, 0)
		self.assertIn('references nothing under assets/', result.stdout)
		self.assertFalse((self.root / 'DEPLOYED_SHA').exists())


if __name__ == '__main__':
	unittest.main(verbosity=2)
