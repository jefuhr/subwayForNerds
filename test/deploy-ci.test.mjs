import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGhClient, createGitHubClient, verifyDeploymentChecks } from '../deploy/check-ci.mjs';

const repository = 'jefuhr/subwayForNerds';
const sha = '6f82afb71e26fca9c544d12e24547eedb547c51c';
const names = ['Android build, lint, and native tests', 'iOS build and native tests', 'Web E2E (Chromium and WebKit)'];
const context = { repository, sha, ref: 'refs/heads/main', eventName: 'workflow_dispatch', event: {}, dryRun: false };
const run = {
	id: 123, run_attempt: 1, head_sha: sha, head_branch: 'main', event: 'push',
	path: '.github/workflows/pr-checks.yml', head_repository: { full_name: repository },
	status: 'completed', conclusion: 'success',
};
const jobs = names.map((name, index) => ({
	id: index + 1, name, head_sha: sha, run_id: run.id, run_attempt: run.run_attempt,
	status: 'completed', conclusion: 'success',
}));

function fixture(overrides = {}) {
	const state = structuredClone({ runs: [run], jobs, current: run, ...overrides });
	const calls = [];
	const getJSON = async path => {
		calls.push(path);
		if (path.startsWith('/actions/workflows/pr-checks.yml/runs?')) return { total_count: state.runs.length, workflow_runs: state.runs };
		if (path.startsWith(`/actions/runs/${state.current.id}/jobs?`)) return { total_count: state.jobs.length, jobs: state.jobs };
		if (path === `/actions/runs/${state.current.id}`) return state.current;
		throw new Error(`Unexpected API request: ${path}`);
	};
	return { state, calls, getJSON };
}

test('manual deployment requires successful native and web jobs on the exact SHA', async () => {
	const api = fixture();
	const result = await verifyDeploymentChecks(context, api.getJSON);
	assert.equal(result.runId, run.id);
	assert.equal(result.sha, sha);
	assert.match(api.calls[0], new RegExp(`head_sha=${sha}`));
	assert.match(api.calls[0], /event=push/);
	assert.match(api.calls[0], /branch=main/);
	assert.ok(!api.calls[0].includes('status=success'), 'A newer pending or failed run must not be hidden');
	assert.match(api.calls.find(path => path.includes('/jobs?')), /filter=latest/);
});

test('direct deployments require the same successful checks without relying on a workflow event', async () => {
	const direct = { repository, sha, eventName: 'direct', dryRun: false };
	assert.equal((await verifyDeploymentChecks(direct, fixture().getJSON)).runId, run.id);
	await assert.rejects(verifyDeploymentChecks(direct, fixture({ jobs: jobs.slice(1) }).getJSON));
	await assert.rejects(verifyDeploymentChecks({ ...direct, dryRun: true }, fixture().getJSON));
});

test('automatic deployment binds the completion event to the checked run and SHA', async () => {
	const api = fixture();
	const automatic = { ...context, eventName: 'workflow_run', event: { workflow_run: run } };
	assert.equal((await verifyDeploymentChecks(automatic, api.getJSON)).runId, run.id);
	for (const changed of [
		{ id: run.id - 1 }, { run_attempt: 2 }, { head_sha: 'a'.repeat(40) },
		{ head_branch: 'feature' }, { event: 'pull_request' }, { path: '.github/workflows/other.yml' },
		{ head_repository: { full_name: 'someone/fork' } }, { conclusion: 'failure' },
	]) {
		await assert.rejects(verifyDeploymentChecks({ ...automatic, event: { workflow_run: { ...run, ...changed } } }, api.getJSON));
	}
});

test('every non-success run or required job fails closed for both deployment paths', async () => {
	for (const [status, conclusion] of [
		['queued', null], ['pending', null], ['in_progress', null], ['waiting', null],
		['completed', 'failure'], ['completed', 'cancelled'], ['completed', 'skipped'],
		['completed', 'neutral'], ['completed', 'timed_out'], ['completed', 'action_required'],
		['completed', null], ['completed', 'unavailable'],
	]) {
		for (const eventName of ['workflow_dispatch', 'workflow_run']) {
			const event = { workflow_run: run };
			await assert.rejects(verifyDeploymentChecks({ ...context, eventName, event }, fixture({ runs: [{ ...run, status, conclusion }] }).getJSON));
			for (let index = 0; index < jobs.length; index++) {
				const changed = structuredClone(jobs);
				changed[index] = { ...changed[index], status, conclusion };
				await assert.rejects(verifyDeploymentChecks({ ...context, eventName, event }, fixture({ jobs: changed }).getJSON));
			}
		}
	}
});

test('missing, duplicate, wrong-SHA and stale-attempt jobs cannot authorize deployment', async () => {
	for (const changed of [
		[], jobs.slice(1), [...jobs, jobs[0]],
		jobs.map(job => ({ ...job, head_sha: 'a'.repeat(40) })),
		jobs.map(job => ({ ...job, run_id: 999 })),
		jobs.map(job => ({ ...job, run_attempt: 0 })),
	]) {
		await assert.rejects(verifyDeploymentChecks(context, fixture({ jobs: changed }).getJSON));
	}
});

test('a newer pending or failed run takes precedence over an older successful run', async () => {
	for (const changed of [{ status: 'queued', conclusion: null }, { status: 'completed', conclusion: 'failure' }]) {
		const newest = { ...run, id: run.id + 1, ...changed };
		await assert.rejects(verifyDeploymentChecks(context, fixture({ runs: [run, newest], current: newest }).getJSON));
	}
});

test('unavailable or mismatched workflow evidence fails closed', async () => {
	for (const runs of [[], [run, run], [{ ...run, head_sha: 'a'.repeat(40) }], [{ ...run, event: 'pull_request' }], [{ ...run, head_branch: 'feature' }], [{ ...run, path: '.github/workflows/other.yml' }], [{ ...run, head_repository: { full_name: 'someone/fork' } }]]) {
		await assert.rejects(verifyDeploymentChecks(context, fixture({ runs }).getJSON));
	}
	for (const response of [{}, { workflow_runs: [] }, { total_count: 2, workflow_runs: [run] }, { total_count: 0, workflow_runs: 'invalid' }]) {
		await assert.rejects(verifyDeploymentChecks(context, async () => response));
	}
	await assert.rejects(verifyDeploymentChecks(context, async () => { throw new Error('API unavailable'); }), /API unavailable/);
});

test('a new checks run created while jobs are inspected invalidates the earlier success', async () => {
	const api = fixture();
	const getJSON = async path => {
		const result = await api.getJSON(path);
		if (path.includes('/jobs?')) api.state.runs.push({ ...run, id: run.id + 1, status: 'queued', conclusion: null });
		return result;
	};
	await assert.rejects(verifyDeploymentChecks(context, getJSON));
});

test('a rerun started while checking jobs invalidates the previous success', async () => {
	for (const current of [
		{ ...run, status: 'in_progress', conclusion: null },
		{ ...run, run_attempt: run.run_attempt + 1 },
		{ ...run, head_sha: 'a'.repeat(40) },
	]) {
		await assert.rejects(verifyDeploymentChecks(context, fixture({ current }).getJSON));
	}
});

test('manual dry-run may inspect without CI evidence and cannot enable deployment', async () => {
	const result = await verifyDeploymentChecks({ ...context, dryRun: true }, () => { throw new Error('CI should not be queried'); });
	assert.deepEqual(result, { sha, dryRun: true });
	await assert.rejects(verifyDeploymentChecks({ ...context, dryRun: true, eventName: 'workflow_run', event: { workflow_run: run } }, fixture().getJSON));
	for (const changed of [{ ref: 'refs/heads/feature' }, { sha: 'main' }, { repository: '../bad' }, { eventName: 'push' }]) {
		await assert.rejects(verifyDeploymentChecks({ ...context, ...changed, dryRun: true }, fixture().getJSON));
	}
});

test('GitHub client requires credentials and rejects HTTP, JSON and transport failures', async () => {
	assert.throws(() => createGitHubClient(repository, ''), /token/i);
	const secret = 'fixture-token-must-not-be-logged';
	let requested;
	const client = createGitHubClient(repository, secret, async (url, options) => {
		requested = { url, options };
		return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
	});
	assert.equal((await client('/actions/workflows/pr-checks.yml/runs')).total_count, 0);
	assert.equal(requested.url, `https://api.github.com/repos/${repository}/actions/workflows/pr-checks.yml/runs`);
	assert.equal(requested.options.headers.Authorization, `Bearer ${secret}`);
	assert.equal(requested.options.redirect, 'error');
	for (const status of [401, 403, 404, 429, 500]) {
		await assert.rejects(createGitHubClient(repository, secret, async () => new Response(secret, { status }))('/anything'), error => {
			assert.ok(!error.message.includes(secret));
			return true;
		});
	}
	await assert.rejects(createGitHubClient(repository, secret, async () => new Response('invalid JSON'))('/anything'));
	await assert.rejects(createGitHubClient(repository, secret, async () => { throw new Error('offline'); })('/anything'));
});

test('direct gh authentication uses only the read API and does not expose credentials or error bodies', async () => {
	let called;
	const client = createGhClient(repository, async (...args) => {
		called = args;
		return { stdout: '{"total_count":0,"workflow_runs":[]}' };
	});
	assert.equal((await client('/actions/workflows/pr-checks.yml/runs')).total_count, 0);
	assert.equal(called[0], 'gh');
	assert.deepEqual(called[1], ['api', '--hostname', 'github.com', '--method', 'GET', '--header', 'X-GitHub-Api-Version: 2026-03-10', `repos/${repository}/actions/workflows/pr-checks.yml/runs`]);
	await assert.rejects(createGhClient(repository, async () => { throw new Error('private credential fixture'); })('/anything'), error => {
		assert.match(error.message, /GitHub checks API unavailable/);
		assert.ok(!error.message.includes('private credential fixture'));
		return true;
	});
	await assert.rejects(createGhClient(repository, async () => ({ stdout: '{}' }))('/anything').then(response => verifyDeploymentChecks(context, async () => response)));
});

test('CLI binds the checkout SHA and only the true manual dry-run input bypasses unavailable checks', () => {
	const directory = mkdtempSync(join(tmpdir(), 'sfn-ci-gate-'));
	try {
		const eventPath = join(directory, 'event.json');
		writeFileSync(eventPath, '{}');
		const checkedOut = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
		const env = {
			...process.env, GITHUB_REPOSITORY: repository, DEPLOY_SHA: checkedOut, GITHUB_REF: 'refs/heads/main',
			GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: eventPath, GITHUB_TOKEN: '', DEPLOY_DRY_RUN: 'true',
		};
		const execute = overrides => spawnSync(process.execPath, ['deploy/check-ci.mjs'], { env: { ...env, ...overrides }, encoding: 'utf8' });
		const inspection = execute({});
		assert.equal(inspection.status, 0, inspection.stderr);
		assert.match(inspection.stdout, /inspection only/);
		for (const DEPLOY_DRY_RUN of ['false', '', '1']) {
			const result = execute({ DEPLOY_DRY_RUN });
			assert.equal(result.status, 1);
			assert.match(result.stderr, /token is unavailable/);
		}
		const wrongSHA = execute({ DEPLOY_SHA: 'a'.repeat(40) });
		assert.equal(wrongSHA.status, 1);
		assert.match(wrongSHA.stderr, /checkout does not match/);
		const automatic = execute({ GITHUB_EVENT_NAME: 'workflow_run' });
		assert.equal(automatic.status, 1);
		assert.match(automatic.stderr, /only manual inspections/);
	} finally { rmSync(directory, { recursive: true, force: true }); }
});

test('deployment workflow gates both paths immediately before invoking the production script', () => {
	const workflow = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
	assert.match(workflow, /workflow_run:\s*\n\s*workflows: \['PR checks'\]/);
	assert.match(workflow, /types: \[completed\]/);
	assert.match(workflow, /workflow_dispatch:/);
	assert.doesNotMatch(workflow, /\n\s*push:/);
	assert.match(workflow, /actions: read/);
	assert.match(workflow, /DEPLOY_SHA: \$\{\{ github.event.workflow_run.head_sha \|\| github.sha \}\}/);
	assert.match(workflow, /ref: \$\{\{ env.DEPLOY_SHA \}\}/);
	assert.match(workflow, /head_repository.full_name == github.repository/);
	assert.match(workflow, /github.event.workflow_run.event == 'push'/);
	assert.match(workflow, /github.event_name == 'workflow_dispatch' && inputs.dry_run/);
	const gate = workflow.indexOf('run: node deploy/check-ci.mjs');
	const deploy = workflow.indexOf('bash deploy/deploy-sfn.sh');
	assert.ok(gate > 0 && deploy > gate);
	assert.doesNotMatch(workflow.slice(gate, deploy), /continue-on-error:|if: always\(\)/);
	assert.match(workflow.slice(gate, deploy), /task_args=\(--branch "\$DEPLOY_SHA"\)/);
	assert.match(workflow.slice(gate, deploy), /task_args\+=\(--dry-run\)/);
	const ci = readFileSync(new URL('../.github/workflows/pr-checks.yml', import.meta.url), 'utf8');
	for (const name of names) assert.ok(ci.includes(`name: ${name}`));
});
