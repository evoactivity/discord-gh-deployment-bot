import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HTTPError } from 'ky';
import { fakeRoutes, type FakeResponse } from '../test-support/fetch.ts';
import { createTestLogger } from '../test-support/logger.ts';
import { createGitHubClient } from './client.ts';
import { checkRepo, checkRepoWithRetry, RepoCheckError } from './repo-check.ts';

const repo = { owner: 'emberjs', name: 'ember.js' };
const publicRepo = { body: { full_name: 'emberjs/ember.js', private: false } };

function setup(routes: Record<string, FakeResponse | FakeResponse[]>) {
	const fake = fakeRoutes(routes);
	const log = createTestLogger();
	const github = createGitHubClient({ fetch: fake.fetch, logger: log.logger, retryDelayMs: () => 0 });

	return { github, fake, log };
}

const environmentsRoute = '/repos/emberjs/ember.js/environments?per_page=100';
const gatedEnvironments = {
	body: { environments: [{ id: 2, name: 'deploy', protection_rules: [{ type: 'required_reviewers' }] }] },
};
const rateLimited = {
	status: 403,
	body: { message: 'API rate limit exceeded' },
	// 2026-12-04T22:00:00Z
	headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796421600' },
};

describe('checkRepo', () => {
	it('returns only the environments that require a reviewer', async () => {
		const { github } = setup({
			'/repos/emberjs/ember.js': publicRepo,
			'/repos/emberjs/ember.js/environments?per_page=100': {
				body: {
					total_count: 4,
					environments: [
						{ id: 1, name: 'copilot', protection_rules: [] },
						{ id: 2, name: 'deploy', protection_rules: [{ id: 9, type: 'required_reviewers' }] },
						{ id: 3, name: 'timer-only', protection_rules: [{ id: 10, type: 'wait_timer' }] },
						{ id: 4, name: 'no-rules-field' },
					],
				},
			},
		});

		assert.deepEqual(await checkRepo(github, repo), [{ id: 2, name: 'deploy' }]);
	});

	it('returns an empty list when no environment requires a reviewer', async () => {
		const { github } = setup({
			'/repos/emberjs/ember.js': publicRepo,
			'/repos/emberjs/ember.js/environments?per_page=100': { body: { total_count: 0, environments: [] } },
		});

		assert.deepEqual(await checkRepo(github, repo), []);
	});

	it('explains a 404 as a missing or private repo', async () => {
		const { github } = setup({ '/repos/emberjs/ember.js': { status: 404, body: { message: 'Not Found' } } });

		await assert.rejects(checkRepo(github, repo), {
			name: 'RepoCheckError',
			message: 'emberjs/ember.js was not found. Check GITHUB_REPO, and note that private repos are not supported',
		});
	});

	it('refuses a private repo', async () => {
		const { github, fake } = setup({
			'/repos/emberjs/ember.js': { body: { full_name: 'emberjs/ember.js', private: true } },
		});

		await assert.rejects(checkRepo(github, repo), (error) => {
			assert.ok(error instanceof RepoCheckError);
			assert.equal(error.message, 'emberjs/ember.js is private, and this bot only supports public repos');
			return true;
		});
		assert.equal(fake.requests.length, 1);
	});

	it('passes other HTTP errors through unchanged', async () => {
		const { github } = setup({ '/repos/emberjs/ember.js': { status: 401, body: { message: 'Bad credentials' } } });

		await assert.rejects(checkRepo(github, repo), HTTPError);
	});
});

function retryOptions(log: ReturnType<typeof createTestLogger>, signal = new AbortController().signal) {
	const sleeps: number[] = [];

	return {
		sleeps,
		options: {
			logger: log.logger,
			// 2026-12-04T21:30:00Z, half an hour before the reset.
			now: () => 1_796_419_800_000,
			retryDelayMs: 180_000,
			signal,
			async sleep(ms: number) {
				sleeps.push(ms);
			},
		},
	};
}

describe('checkRepoWithRetry', () => {
	it('waits for the reset when rate limited, then checks again', async () => {
		const { github, log } = setup({
			'/repos/emberjs/ember.js': [rateLimited, publicRepo],
			[environmentsRoute]: gatedEnvironments,
		});
		const { options, sleeps } = retryOptions(log);
		const waits: string[] = [];

		assert.deepEqual(
			await checkRepoWithRetry(github, repo, {
				...options,
				onWait: (nextAttemptAt) => waits.push(nextAttemptAt.toISOString()),
			}),
			[{ id: 2, name: 'deploy' }],
		);
		assert.deepEqual(sleeps, [30 * 60 * 1_000 + 5_000]);
		assert.deepEqual(waits, ['2026-12-04T22:00:05.000Z']);
		assert.equal(
			log.stderr.lines()[0]?.msg,
			'GitHub rate limit reached while checking the repo, waiting for the reset',
		);
	});

	it('waits one interval after a server error, then checks again', async () => {
		const unavailable = { status: 503, body: { message: 'Unavailable' } };
		const { github, log } = setup({
			'/repos/emberjs/ember.js': [unavailable, unavailable, unavailable, publicRepo],
			[environmentsRoute]: gatedEnvironments,
		});
		const { options, sleeps } = retryOptions(log);

		assert.deepEqual(await checkRepoWithRetry(github, repo, options), [{ id: 2, name: 'deploy' }]);
		assert.deepEqual(sleeps, [180_000]);
		assert.ok(log.stderr.lines().some((line) => line.msg === 'Could not check the repo on GitHub, will try again'));
	});

	it('does not retry a missing or private repo', async () => {
		const { github, log } = setup({ '/repos/emberjs/ember.js': { status: 404, body: { message: 'Not Found' } } });
		const { options, sleeps } = retryOptions(log);

		await assert.rejects(checkRepoWithRetry(github, repo, options), RepoCheckError);
		assert.deepEqual(sleeps, []);
	});

	it('returns undefined when stopped while waiting', async () => {
		const controller = new AbortController();
		const { github, log } = setup({ '/repos/emberjs/ember.js': rateLimited });
		const { options } = retryOptions(log, controller.signal);

		const result = await checkRepoWithRetry(github, repo, {
			...options,
			async sleep() {
				controller.abort();
			},
		});

		assert.equal(result, undefined);
	});
});
