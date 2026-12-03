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
if name == 'gh':
	path = args[-1]
	event('ci', path=path)
	if fail == 'ci-unavailable': finish(1)
	sha = os.environ['DEPLOY_TEST_SHA']
	run = dict(id=123, run_attempt=1, head_sha=sha, head_branch='main', event='push',
		path='.github/workflows/pr-checks.yml', head_repository={'full_name': 'jefuhr/subwayForNerds'},
		status='completed', conclusion='success')
	if fail == 'ci-pending': run.update(status='queued', conclusion=None)
	if fail == 'ci-failed': run['conclusion'] = 'failure'
	if fail == 'ci-wrong-sha': run['head_sha'] = 'a' * 40
	if '/workflows/pr-checks.yml/runs?' in path:
		print(json.dumps({'total_count': 1, 'workflow_runs': [run]}))
	elif '/runs/123/jobs?' in path:
		names = ['Android build, lint, and native tests', 'iOS build and native tests', 'Web E2E (Chromium and WebKit)']
		jobs = [dict(id=i+1, name=name, head_sha=sha, run_id=123, run_attempt=1, status='completed', conclusion='success') for i, name in enumerate(names)]
		if fail == 'ci-skipped': jobs[1]['conclusion'] = 'skipped'
		if fail == 'ci-missing': jobs.pop()
		if fail == 'ci-duplicate': jobs.append(jobs[0])
		if fail == 'ci-stale-attempt': jobs[1]['run_attempt'] = 0
		print(json.dumps({'total_count': len(jobs), 'jobs': jobs}))
	elif path.endswith('/runs/123'):
		print(json.dumps(run))
	else: finish(96)
	finish()
if name == 'npm':
	action = args[-1]
	event('npm', action=action)
	if action == 'test': finish(1 if fail == 'tests' else 0)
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
		self.git('remote', 'add', 'origin', 'https://github.com/jefuhr/subwayForNerds.git')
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
		for name in ('ssh', 'npm', 'curl', 'sleep', 'gh'):
			(self.bin / name).symlink_to(stub)

	def git(self, *args):
		return subprocess.run(['git', '-C', str(self.repo), *args], check=True, text=True, capture_output=True)

	def run_script(self, *args, fail='', ci_sha=None):
		env = dict(os.environ, PATH=str(self.bin) + ':' + os.environ['PATH'],
				   BACKUP_DIR=str(self.backups), DEPLOY_TEST_ROOT=str(self.root),
				   DEPLOY_TEST_APP=APP, DEPLOY_TEST_FAIL=fail, DEPLOY_TEST_OLD_SHA=self.previous,
				   DEPLOY_TEST_SHA=ci_sha or self.sha, GITHUB_TOKEN='', GH_TOKEN='')
		env[APP.upper() + '_REPO'] = str(self.repo)
		env.pop(APP.upper() + '_BRANCH', None)
		# The HTTPS failure fixture exercises every retry; self-hosted CI can be busy
		# compiling iOS at the same time, so allow the simulated retries to finish.
		return subprocess.run(['/bin/bash', str(SCRIPT), '--branch', self.sha, *args],
							  env=env, stdin=subprocess.DEVNULL, text=True, capture_output=True, timeout=60)

	def events(self):
		file = self.root / 'events.jsonl'
		return [json.loads(line) for line in file.read_text().splitlines()] if file.exists() else []

	def test_dry_run_does_not_test_build_back_up_or_write(self):
		result = self.run_script('--dry-run')
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		self.assertTrue(all(event['kind'] == 'ssh' for event in self.events()))
		self.assertFalse(self.backups.exists())

	def test_ci_gate_blocks_host_access_even_when_local_checks_are_skipped(self):
		for fail in ('ci-unavailable', 'ci-pending', 'ci-failed', 'ci-skipped', 'ci-missing', 'ci-wrong-sha', 'ci-duplicate', 'ci-stale-attempt'):
			for args in ((), ('--skip-tests', '--no-build', '--force')):
				with self.subTest(fail=fail, args=args):
					result = self.run_script(*args, fail=fail)
					self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
					self.assertTrue(all(event['kind'] == 'ci' for event in self.events()), self.events())
					self.assertFalse(self.backups.exists())

	def test_ci_gate_checks_the_resolved_release_sha_instead_of_checkout_head(self):
		result = self.run_script('--branch', self.previous, ci_sha=self.previous)
		self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
		events = self.events()
		self.assertEqual(events[0]['kind'], 'ci')
		self.assertIn('head_sha=' + self.previous, events[0]['path'])
		self.assertLess(next(i for i, event in enumerate(events) if event['kind'] == 'ci'),
			next(i for i, event in enumerate(events) if event['kind'] == 'ssh'))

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
