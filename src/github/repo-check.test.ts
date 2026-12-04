import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HTTPError } from 'ky';
import { fakeRoutes, type FakeResponse } from '../test-support/fetch.ts';
import { createTestLogger } from '../test-support/logger.ts';
import { createGitHubClient } from './client.ts';
import { checkRepo, RepoCheckError } from './repo-check.ts';

const repo = { owner: 'emberjs', name: 'ember.js' };
const publicRepo = { body: { full_name: 'emberjs/ember.js', private: false } };

function setup(routes: Record<string, FakeResponse>) {
	const fake = fakeRoutes(routes);
	const github = createGitHubClient({ fetch: fake.fetch, logger: createTestLogger().logger, retryDelayMs: () => 0 });

	return { github, fake };
}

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
