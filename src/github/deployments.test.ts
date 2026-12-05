import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SchemaValidationError } from 'ky';
import { fakeRoutes, type FakeResponse } from '../test-support/fetch.ts';
import { createTestLogger } from '../test-support/logger.ts';
import { createGitHubClient } from './client.ts';
import { findDeployment, getRun, listPendingReviews, listReviews, listWaitingRuns } from './deployments.ts';

const repo = { owner: 'evoactivity', name: 'discord-gh-deployment-bot-testing' };
const base = '/repos/evoactivity/discord-gh-deployment-bot-testing';
const sha = 'a0cf331377007208015ea297c220742b25296601';
const runUrl = 'https://github.com/evoactivity/discord-gh-deployment-bot-testing/actions/runs';

function apiRun(overrides: Record<string, unknown> = {}) {
	return {
		id: 11,
		run_attempt: 1,
		name: 'Test deployment',
		display_title: 'Test deployment',
		html_url: `${runUrl}/11`,
		head_branch: 'main',
		head_sha: sha,
		status: 'waiting',
		conclusion: null,
		created_at: '2026-12-04T21:12:04Z',
		actor: { login: 'evoactivity', id: 7 },
		triggering_actor: { login: 'evoactivity', id: 7 },
		run_number: 4,
		...overrides,
	};
}

function statuses(runId: number, jobId: number, states: string[]) {
	return states.map((state) => ({ state, log_url: `${runUrl}/${runId}/job/${jobId}`, description: '' }));
}

function setup(routes: Record<string, FakeResponse>) {
	const fake = fakeRoutes(routes);
	const github = createGitHubClient({ fetch: fake.fetch, logger: createTestLogger().logger, retryDelayMs: () => 0 });

	return { github, fake };
}

describe('listWaitingRuns', () => {
	it('lists waiting runs with the fields the bot uses', async () => {
		const { github } = setup({
			[`${base}/actions/runs?status=waiting&per_page=100`]: {
				body: { total_count: 1, workflow_runs: [apiRun()] },
			},
		});

		assert.deepEqual(await listWaitingRuns(github, repo), [
			{
				attempt: 1,
				branch: 'main',
				conclusion: null,
				createdAt: '2026-12-04T21:12:04Z',
				id: 11,
				triggeredBy: 'evoactivity',
				sha,
				status: 'waiting',
				title: 'Test deployment',
				url: `${runUrl}/11`,
				workflowName: 'Test deployment',
			},
		]);
	});

	it('names whoever started the attempt, falling back to the original actor', async () => {
		const { github } = setup({
			[`${base}/actions/runs?status=waiting&per_page=100`]: {
				body: {
					workflow_runs: [
						apiRun({ id: 1, run_attempt: 2, triggering_actor: { login: 'rerunner' } }),
						apiRun({ id: 2, triggering_actor: null }),
						apiRun({ id: 3, triggering_actor: null, actor: null }),
					],
				},
			},
		});

		const runs = await listWaitingRuns(github, repo);

		assert.deepEqual(
			runs.map((run) => [run.id, run.triggeredBy]),
			[
				[1, 'rerunner'],
				[2, 'evoactivity'],
				[3, null],
			],
		);
	});
});

describe('getRun', () => {
	it('reads a single run', async () => {
		const { github } = setup({
			[`${base}/actions/runs/12`]: {
				body: apiRun({ id: 12, status: 'completed', conclusion: 'cancelled' }),
			},
		});

		const run = await getRun(github, repo, 12);

		assert.equal(run.status, 'completed');
		assert.equal(run.conclusion, 'cancelled');
	});
});

describe('listPendingReviews', () => {
	it('keeps environments with reviewers and drops wait-timer-only environments', async () => {
		const { github } = setup({
			[`${base}/actions/runs/11/pending_deployments`]: {
				body: [
					{
						environment: { id: 31, name: 'production' },
						wait_timer: 0,
						current_user_can_approve: false,
						reviewers: [
							{ type: 'User', reviewer: { login: 'evoactivity', id: 7 } },
							{ type: 'Team', reviewer: { slug: 'deployers', name: 'Deployers', id: 7 } },
						],
					},
					{
						environment: { id: 32, name: 'timer-only' },
						wait_timer: 1,
						current_user_can_approve: false,
						reviewers: [],
					},
				],
			},
		});

		assert.deepEqual(await listPendingReviews(github, repo, 11), [
			{ environmentId: 31, environmentName: 'production', reviewers: ['evoactivity', 'deployers'] },
		]);
	});
});

describe('listReviews', () => {
	it('reads approve and reject decisions, treating an empty comment as none', async () => {
		const { github } = setup({
			[`${base}/actions/runs/13/approvals`]: {
				body: [
					{
						state: 'rejected',
						comment: 'comment test',
						user: { login: 'evoactivity' },
						environments: [{ id: 31, name: 'production' }],
					},
					{
						state: 'approved',
						comment: '',
						user: { login: 'evoactivity' },
						environments: [
							{ id: 33, name: 'production-secondary' },
							{ id: 31, name: 'production' },
						],
					},
				],
			},
		});

		assert.deepEqual(await listReviews(github, repo, 13), [
			{ comment: 'comment test', environmentIds: [31], reviewer: 'evoactivity', state: 'rejected' },
			{ comment: null, environmentIds: [33, 31], reviewer: 'evoactivity', state: 'approved' },
		]);
	});

	it('rejects a review state it does not know', async () => {
		const { github } = setup({
			[`${base}/actions/runs/1/approvals`]: {
				body: [{ state: 'pending', comment: '', user: { login: 'someone' }, environments: [] }],
			},
		});

		await assert.rejects(listReviews(github, repo, 1), SchemaValidationError);
	});
});

describe('findDeployment', () => {
	const deploymentsRoute = `${base}/deployments?sha=${sha}&environment=production&per_page=10`;

	it('finds the deployment whose statuses link to the run', async () => {
		const { github, fake } = setup({
			[deploymentsRoute]: { body: [{ id: 3 }, { id: 2 }, { id: 1 }] },
			[`${base}/deployments/3/statuses?per_page=100`]: {
				body: statuses(14, 24, ['failure', 'in_progress', 'waiting']),
			},
			[`${base}/deployments/2/statuses?per_page=100`]: {
				body: statuses(15, 25, ['failure', 'waiting']),
			},
		});

		assert.deepEqual(await findDeployment(github, repo, { environmentName: 'production', runId: 15, sha }), {
			id: 2,
			jobUrl: `${runUrl}/15/job/25`,
			states: ['failure', 'waiting'],
		});
		// Deployment 1 is older than the match, so it is never fetched.
		assert.equal(fake.requests.length, 3);
	});

	it('does not confuse a run ID with a longer one that starts with the same digits', async () => {
		const { github } = setup({
			[deploymentsRoute]: { body: [{ id: 1 }] },
			[`${base}/deployments/1/statuses?per_page=100`]: { body: statuses(150, 1, ['waiting']) },
		});

		assert.equal(await findDeployment(github, repo, { environmentName: 'production', runId: 15, sha }), undefined);
	});

	it('returns undefined when no deployment belongs to the run', async () => {
		const { github } = setup({ [deploymentsRoute]: { body: [] } });

		assert.equal(await findDeployment(github, repo, { environmentName: 'production', runId: 1, sha }), undefined);
	});
});
