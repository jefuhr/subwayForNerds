import { execFile, execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const workflowPath = '.github/workflows/pr-checks.yml';
const requiredJobs = ['Android build, lint, and native tests', 'iOS build and native tests', 'Web E2E (Chromium and WebKit)'];
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[a-f0-9]{40}$/;
const execute = promisify(execFile);

function validRepository(repository) {
	return typeof repository === 'string' && repositoryPattern.test(repository) && repository.split('/').every(part => part !== '.' && part !== '..');
}

function requireEvidence(condition, message) {
	if (!condition) throw new Error(`Deployment blocked: ${message}`);
}

function sameRepository(actual, expected) {
	return typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase();
}

function verifyRun(run, { repository, sha }) {
	requireEvidence(run && Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0, 'missing workflow run identity or attempt');
	requireEvidence(run.path === workflowPath, 'checks came from the wrong workflow');
	requireEvidence(run.head_sha === sha, 'checks belong to a different SHA');
	requireEvidence(run.head_branch === 'main' && run.event === 'push', 'checks must come from a main push');
	requireEvidence(sameRepository(run.head_repository?.full_name, repository), 'checks belong to a different repository');
	requireEvidence(run.status === 'completed' && run.conclusion === 'success', `PR checks run ${run.id} is ${run.status}/${run.conclusion}`);
}

function completeList(response, field) {
	requireEvidence(response && Array.isArray(response[field]) && Number.isSafeInteger(response.total_count) && response.total_count === response[field].length,
		`missing or incomplete ${field} evidence`);
	return response[field];
}

/** Only successful, complete checks from the latest run of the deployed SHA authorize production. */
export async function verifyDeploymentChecks(context, getJSON) {
	const { repository, sha, ref, eventName, event, dryRun } = context;
	requireEvidence(validRepository(repository), 'invalid repository');
	requireEvidence(shaPattern.test(sha ?? ''), 'a full deployment SHA is required');
	requireEvidence(eventName === 'workflow_dispatch' || eventName === 'workflow_run' || eventName === 'direct', 'unsupported deployment event');
	if (eventName !== 'direct') requireEvidence(ref === 'refs/heads/main', 'deployments must run from main');
	if (dryRun) {
		requireEvidence(eventName === 'workflow_dispatch', 'only manual inspections may bypass CI');
		return { sha, dryRun: true };
	}
	if (eventName === 'workflow_run') verifyRun(event?.workflow_run, context);
	const query = new URLSearchParams({ head_sha: sha, branch: 'main', event: 'push', per_page: '100' });
	async function latestRun() {
		const runs = completeList(await getJSON(`/actions/workflows/pr-checks.yml/runs?${query}`), 'workflow_runs');
		requireEvidence(runs.length > 0, 'no PR checks run exists for the deployment SHA');
		// Do not filter by success: an old success must not hide a newer pending or failed run.
		for (const run of runs) {
			requireEvidence(Number.isSafeInteger(run?.id) && run.id > 0, 'invalid workflow run identity');
		}
		requireEvidence(new Set(runs.map(run => run.id)).size === runs.length, 'duplicate workflow runs');
		return runs.reduce((latest, candidate) => candidate.id > latest.id ? candidate : latest);
	}
	const run = await latestRun();
	verifyRun(run, context);
	if (eventName === 'workflow_run') {
		requireEvidence(event.workflow_run.id === run.id && event.workflow_run.run_attempt === run.run_attempt, 'completion event is from an older run or attempt');
	}
	const jobs = completeList(await getJSON(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`), 'jobs');
	for (const name of requiredJobs) {
		const matches = jobs.filter(job => job?.name === name);
		requireEvidence(matches.length === 1, `missing or duplicate required job: ${name}`);
		const job = matches[0];
		requireEvidence(job.head_sha === sha && job.run_id === run.id && job.run_attempt === run.run_attempt, `wrong SHA, run or attempt for ${name}`);
		requireEvidence(job.status === 'completed' && job.conclusion === 'success', `${name} is ${job.status}/${job.conclusion}`);
	}
	// A rerun can start while jobs are fetched. Re-read before allowing production.
	const current = await getJSON(`/actions/runs/${run.id}`);
	verifyRun(current, context);
	requireEvidence(current.id === run.id && current.run_attempt === run.run_attempt, 'checks were rerun while deployment was being verified');
	const latest = await latestRun();
	verifyRun(latest, context);
	requireEvidence(latest.id === run.id && latest.run_attempt === run.run_attempt, 'a newer checks run appeared while deployment was being verified');
	return { sha, runId: run.id, attempt: run.run_attempt };
}

export function createGitHubClient(repository, token, request = fetch) {
	requireEvidence(validRepository(repository), 'invalid repository');
	requireEvidence(typeof token === 'string' && token.length > 0, 'GitHub token is unavailable');
	return async path => {
		const response = await request(`https://api.github.com/repos/${repository}${path}`, {
			headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2026-03-10' },
			redirect: 'error', signal: AbortSignal.timeout(15_000),
		});
		requireEvidence(response.ok, `GitHub checks API returned HTTP ${response.status}`);
		return response.json();
	};
}

/** Uses gh's existing authentication without reading or printing its token. */
export function createGhClient(repository, command = execute) {
	requireEvidence(validRepository(repository), 'invalid repository');
	return async path => {
		let stdout;
		try {
			({ stdout } = await command('gh', ['api', '--hostname', 'github.com', '--method', 'GET', '--header', 'X-GitHub-Api-Version: 2026-03-10', `repos/${repository}${path}`],
				{ encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 ** 2 }));
		} catch {
			throw new Error('Deployment blocked: GitHub checks API unavailable; provide GITHUB_TOKEN or authenticate gh');
		}
		return JSON.parse(stdout);
	};
}

function directContext(args) {
	requireEvidence(args.length === 4 && args[0] === '--sha' && args[2] === '--repo', 'expected --sha <full SHA> --repo <checkout>');
	const sha = args[1], directory = resolve(args[3]);
	requireEvidence(shaPattern.test(sha), 'a full deployment SHA is required');
	const selected = execFileSync('git', ['-C', directory, 'rev-parse', '--verify', `${sha}^{commit}`], { encoding: 'utf8' }).trim();
	requireEvidence(selected === sha, 'resolved release does not match the deployment SHA');
	const remote = execFileSync('git', ['-C', directory, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
	const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote);
	requireEvidence(match && validRepository(match[1]), 'origin must identify the GitHub repository whose checks authorize this release');
	return { repository: match[1], sha, eventName: 'direct', dryRun: false };
}

async function main() {
	let context;
	if (process.argv.length > 2) context = directContext(process.argv.slice(2));
	else {
		context = {
			repository: process.env.GITHUB_REPOSITORY, sha: process.env.DEPLOY_SHA, ref: process.env.GITHUB_REF,
			eventName: process.env.GITHUB_EVENT_NAME,
			event: JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')),
			dryRun: process.env.DEPLOY_DRY_RUN === 'true',
		};
		const checkedOutSHA = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
		requireEvidence(checkedOutSHA === context.sha, 'checkout does not match the deployment SHA');
	}
	const getJSON = context.dryRun ? undefined : process.env.GITHUB_TOKEN ? createGitHubClient(context.repository, process.env.GITHUB_TOKEN) :
		context.eventName === 'direct' ? createGhClient(context.repository) : createGitHubClient(context.repository, '');
	const result = await verifyDeploymentChecks(context, getJSON);
	console.log(result.dryRun ? `Dry run for ${result.sha}: CI gate bypassed for inspection only` :
		`CI gate passed for ${result.sha}: PR checks run ${result.runId}, attempt ${result.attempt}, all required jobs successful`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
