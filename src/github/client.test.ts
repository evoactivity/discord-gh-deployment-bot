import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HTTPError, SchemaValidationError } from 'ky';
import { z } from 'zod';
import { fakeRoutes, type FakeResponse } from '../test-support/fetch.ts';
import { createTestLogger } from '../test-support/logger.ts';
import { createGitHubClient, GITHUB_API_VERSION, RateLimitedError } from './client.ts';

const repoSchema = z.object({ full_name: z.string(), private: z.boolean() });

function setup(routes: Record<string, FakeResponse | FakeResponse[]>) {
	const fake = fakeRoutes(routes);
	const log = createTestLogger();
	const github = createGitHubClient({ fetch: fake.fetch, logger: log.logger, retryDelayMs: () => 0 });

	return { github, fake, log };
}

describe('createGitHubClient', () => {
	it('sends GitHub headers and resolves paths against the API root', async () => {
		const { github, fake } = setup({
			'/repos/emberjs/ember.js': { body: { full_name: 'emberjs/ember.js', private: false } },
		});

		await github.get('repos/emberjs/ember.js', repoSchema);

		const [request] = fake.requests;
		assert.ok(request);
		assert.equal(request.url, 'https://api.github.com/repos/emberjs/ember.js');
		assert.equal(request.method, 'GET');
		assert.equal(request.headers.get('accept'), 'application/vnd.github+json');
		assert.equal(request.headers.get('x-github-api-version'), GITHUB_API_VERSION);
		assert.equal(request.headers.get('user-agent'), 'discord-gh-deployment-bot');
		assert.equal(request.headers.get('authorization'), null);
	});

	it('adds search params', async () => {
		const { github, fake } = setup({
			'/repos/emberjs/ember.js/actions/runs?status=waiting&per_page=100': { body: { total_count: 0 } },
		});

		await github.get('repos/emberjs/ember.js/actions/runs', z.object({ total_count: z.number() }), {
			status: 'waiting',
			per_page: 100,
		});

		assert.equal(fake.requests.length, 1);
	});

	it('returns the parsed body and drops fields the schema does not name', async () => {
		const { github } = setup({
			'/repos/emberjs/ember.js': { body: { full_name: 'emberjs/ember.js', private: false, stargazers_count: 1 } },
		});

		assert.deepEqual(await github.get('repos/emberjs/ember.js', repoSchema), {
			full_name: 'emberjs/ember.js',
			private: false,
		});
	});

	it('rejects a body that does not match the schema', async () => {
		const { github } = setup({ '/repos/emberjs/ember.js': { body: { full_name: 'emberjs/ember.js' } } });

		await assert.rejects(github.get('repos/emberjs/ember.js', repoSchema), SchemaValidationError);
	});

	it('records the rate limit from the latest response', async () => {
		const { github } = setup({
			'/repos/emberjs/ember.js': {
				body: { full_name: 'emberjs/ember.js', private: false },
				headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '41', 'x-ratelimit-reset': '1796421600' },
			},
		});

		assert.equal(github.rateLimit(), undefined);

		await github.get('repos/emberjs/ember.js', repoSchema);

		assert.deepEqual(github.rateLimit(), {
			limit: 60,
			remaining: 41,
			resetAt: new Date('2026-12-04T22:00:00.000Z'),
		});
	});

	it('logs each request at debug level without any secrets', async () => {
		const { github, log } = setup({
			'/repos/emberjs/ember.js': { body: { full_name: 'emberjs/ember.js', private: false } },
		});

		await github.get('repos/emberjs/ember.js', repoSchema);

		assert.deepEqual(
			log.lines().map(({ level, msg, method, url, status, rateLimitRemaining }) => ({
				level,
				msg,
				method,
				url,
				status,
				rateLimitRemaining,
			})),
			[
				{
					level: 'debug',
					msg: 'GitHub request finished',
					method: 'GET',
					url: '/repos/emberjs/ember.js',
					status: 200,
					rateLimitRemaining: 59,
				},
			],
		);
	});

	for (const status of [403, 429]) {
		it(`throws RateLimitedError without retrying when a ${status} reports no requests left`, async () => {
			const { github, fake } = setup({
				'/repos/emberjs/ember.js': {
					status,
					body: { message: 'API rate limit exceeded' },
					headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796421600', 'retry-after': '0' },
				},
			});

			await assert.rejects(github.get('repos/emberjs/ember.js', repoSchema), (error) => {
				assert.ok(error instanceof RateLimitedError);
				assert.deepEqual(error.resetAt, new Date('2026-12-04T22:00:00.000Z'));
				return true;
			});
			assert.equal(fake.requests.length, 1);
		});
	}

	it('retries a server error and logs a warning', async () => {
		const { github, fake, log } = setup({
			'/repos/emberjs/ember.js': [
				{ status: 502, body: { message: 'Bad Gateway' } },
				{ body: { full_name: 'emberjs/ember.js', private: false } },
			],
		});

		await github.get('repos/emberjs/ember.js', repoSchema);

		assert.equal(fake.requests.length, 2);
		const [warning] = log.stderr.lines();
		assert.ok(warning);
		assert.equal(warning.msg, 'Retrying GitHub request');
		assert.equal(warning.retryCount, 1);
	});

	it('does not wait for the rate limit reset before retrying a 503', async () => {
		const { github, fake } = setup({
			'/repos/emberjs/ember.js': [
				{ status: 503, body: { message: 'Unavailable' } },
				{ body: { full_name: 'emberjs/ember.js', private: false } },
			],
		});
		const started = performance.now();

		await github.get('repos/emberjs/ember.js', repoSchema);

		assert.equal(fake.requests.length, 2);
		assert.ok(performance.now() - started < 1_000, 'retry waited for x-ratelimit-reset');
	});

	it('gives up after two retries', async () => {
		const { github, fake } = setup({ '/repos/emberjs/ember.js': { status: 503, body: { message: 'Unavailable' } } });

		await assert.rejects(github.get('repos/emberjs/ember.js', repoSchema), HTTPError);
		assert.equal(fake.requests.length, 3);
	});

	it('does not retry a 404', async () => {
		const { github, fake } = setup({ '/repos/emberjs/missing': { status: 404, body: { message: 'Not Found' } } });

		await assert.rejects(github.get('repos/emberjs/missing', repoSchema), (error) => {
			assert.ok(error instanceof HTTPError);
			assert.equal(error.response.status, 404);
			return true;
		});
		assert.equal(fake.requests.length, 1);
	});
});
