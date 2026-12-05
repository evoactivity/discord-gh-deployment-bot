import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { DiscordPublisher } from './discord/client.ts';
import type { MessagePayload } from './discord/messages.ts';
import { createGitHubClient, RateLimitedError, type RateLimit } from './github/client.ts';
import { MIN_REQUESTS_LEFT, pollOnce, runPollLoop, type PollSummary } from './poller.ts';
import { openStore, type Store } from './store.ts';
import { fakeRoutes, type FakeResponse } from './test-support/fetch.ts';
import { createTestLogger, type TestLogger } from './test-support/logger.ts';
import type { TrackedDeployment } from './tracker.ts';

const repo = { owner: 'o', name: 'r' };
const base = '/repos/o/r';
const sha = 'a0cf331377007208015ea297c220742b25296601';
const runUrl = 'https://github.com/o/r/actions/runs';
const production = { id: 31, name: 'production' };
const timerOnly = { id: 32, name: 'timer-only' };

function apiRun(id: number, overrides: Record<string, unknown> = {}) {
	return {
		id,
		run_attempt: 1,
		name: 'Test deployment',
		display_title: 'Test deployment',
		html_url: `${runUrl}/${id}`,
		head_branch: 'main',
		head_sha: sha,
		status: 'waiting',
		conclusion: null,
		created_at: '2026-12-04T21:12:04Z',
		actor: { login: 'evoactivity' },
		triggering_actor: { login: 'evoactivity' },
		...overrides,
	};
}

function pendingFor(environment: { id: number; name: string }, reviewers: string[]) {
	return {
		environment,
		wait_timer: reviewers.length === 0 ? 1 : 0,
		reviewers: reviewers.map((login) => ({ type: 'User', reviewer: { login } })),
	};
}

const waitingRunsRoute = `${base}/actions/runs?status=waiting&per_page=100`;
const deploymentsRoute = `${base}/deployments?sha=${sha}&environment=production&per_page=10`;
const statusesRoute = `${base}/deployments/500/statuses?per_page=100`;

function deploymentStatuses(runId: number, states: string[]) {
	return states.map((state) => ({ state, log_url: `${runUrl}/${runId}/job/21` }));
}

type FakePublisher = DiscordPublisher & {
	edits: [string, MessagePayload][];
	failNext(kind: 'edit' | 'post', outcome: 'error' | 'missing'): void;
	posts: MessagePayload[];
};

function createFakePublisher(): FakePublisher {
	const failures: { kind: 'edit' | 'post'; outcome: 'error' | 'missing' }[] = [];
	let nextId = 900;

	const takeFailure = (kind: 'edit' | 'post') => {
		const index = failures.findIndex((failure) => failure.kind === kind);
		return index === -1 ? undefined : failures.splice(index, 1)[0]?.outcome;
	};

	const publisher: FakePublisher = {
		edits: [],
		posts: [],
		failNext(kind, outcome) {
			failures.push({ kind, outcome });
		},
		async post(payload) {
			if (takeFailure('post') === 'error') {
				throw new Error('Discord is down');
			}

			publisher.posts.push(payload);
			nextId += 1;
			return String(nextId);
		},
		async edit(messageId, payload) {
			const failure = takeFailure('edit');

			if (failure === 'error') {
				throw new Error('Discord is down');
			}

			if (failure === 'missing') {
				return 'missing';
			}

			publisher.edits.push([messageId, payload]);
			return 'edited';
		},
		messageUrl: (messageId) => `https://discord.com/channels/1/2/${messageId}`,
	};

	return publisher;
}

type Setup = {
	log: TestLogger;
	poll(): Promise<PollSummary>;
	publisher: FakePublisher;
	requests(): string[];
	routes: Record<string, FakeResponse>;
	store: Store;
};

function setup(): Setup {
	const routes: Record<string, FakeResponse> = {};
	const fake = fakeRoutes(routes);
	const log = createTestLogger();
	const github = createGitHubClient({ fetch: fake.fetch, logger: log.logger, retryDelayMs: () => 0 });
	const store = openStore(':memory:');
	const publisher = createFakePublisher();
	let seen = 0;

	return {
		log,
		poll: async () => pollOnce({ github, logger: log.logger, publisher, repo, store }),
		publisher,
		/** Requests made since the last call, as `pathname + search`. */
		requests() {
			const urls = fake.requests.slice(seen).map((request) => {
				const url = new URL(request.url);
				return `${url.pathname}${url.search}`;
			});
			seen = fake.requests.length;
			return urls;
		},
		routes,
		store,
	};
}

/** Puts run 11 in the waiting list with `production` pending review and `timer-only` held by a timer. */
function runIsWaiting(routes: Record<string, FakeResponse>) {
	routes[waitingRunsRoute] = { body: { workflow_runs: [apiRun(11)] } };
	routes[`${base}/actions/runs/11/pending_deployments`] = {
		body: [pendingFor(production, ['evoactivity']), pendingFor(timerOnly, [])],
	};
}

/** Takes run 11 out of the waiting list and reports how it finished. */
function runFinished(
	routes: Record<string, FakeResponse>,
	{ conclusion, reviews, states }: { conclusion: string; reviews: unknown[]; states: string[] },
) {
	routes[waitingRunsRoute] = { body: { workflow_runs: [] } };
	routes[`${base}/actions/runs/11`] = { body: apiRun(11, { status: 'completed', conclusion }) };
	routes[`${base}/actions/runs/11/approvals`] = { body: reviews };
	routes[deploymentsRoute] = { body: [{ id: 500 }] };
	routes[statusesRoute] = { body: deploymentStatuses(11, states) };
}

const rejection = {
	state: 'rejected',
	comment: 'comment test',
	user: { login: 'evoactivity' },
	environments: [{ id: 31, name: 'production' }],
};

describe('pollOnce', () => {
	let test: Setup;

	beforeEach(() => {
		test = setup();
	});

	it('posts a deployment waiting for a reviewer and ignores one held by a wait timer', async () => {
		runIsWaiting(test.routes);

		assert.deepEqual(await test.poll(), { changed: 0, failed: 0, found: 1, open: 1, waitingRuns: 1 });
		assert.equal(test.publisher.posts.length, 1);
		assert.equal(
			test.publisher.posts[0]?.content,
			'🔔 Deployment to **production** in **o/r** is waiting for approval.',
		);
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.messageId, '901');
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 32 }), undefined);
	});

	it('does nothing on Discord while a deployment is still waiting', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		test.requests();

		assert.deepEqual(await test.poll(), { changed: 0, failed: 0, found: 0, open: 1, waitingRuns: 1 });
		assert.equal(test.publisher.posts.length, 1);
		assert.deepEqual(test.requests(), [waitingRunsRoute, `${base}/actions/runs/11/pending_deployments`]);
	});

	it('edits the message and announces a rejection', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		runFinished(test.routes, { conclusion: 'failure', reviews: [rejection], states: ['failure', 'waiting'] });

		assert.deepEqual(await test.poll(), { changed: 1, failed: 0, found: 0, open: 0, waitingRuns: 0 });

		const [[messageId, edit] = []] = test.publisher.edits;
		assert.equal(messageId, '901');
		assert.equal(edit?.content, '🚫 Deployment to **production** in **o/r** was rejected by **evoactivity**.');

		const announcement = test.publisher.posts[1];
		assert.equal(announcement?.content, edit?.content);
		assert.match(
			announcement?.embeds[0]?.description ?? '',
			/\[Original message\]\(https:\/\/discord\.com\/channels\/1\/2\/901\)/,
		);

		const stored = test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 });
		assert.equal(stored?.state, 'rejected');
		assert.equal(stored?.decisionComment, 'comment test');
		assert.equal(stored?.jobUrl, `${runUrl}/11/job/21`);
	});

	it('stops checking a deployment once it reaches a final state', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		runFinished(test.routes, { conclusion: 'failure', reviews: [rejection], states: ['failure', 'waiting'] });
		await test.poll();
		test.requests();

		await test.poll();

		assert.deepEqual(test.requests(), [waitingRunsRoute]);
	});

	it('logs each action it takes', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		runFinished(test.routes, { conclusion: 'cancelled', reviews: [], states: ['error', 'waiting'] });
		await test.poll();

		assert.deepEqual(
			test.log
				.lines()
				.filter((line) => line.level === 'info')
				.map((line) => line.msg),
			[
				'Found deployment waiting for approval',
				'Posted deployment message',
				'Deployment state changed',
				'Edited deployment message',
				'Posted outcome message',
			],
		);
	});

	it('retries a failed first post on the next poll', async () => {
		runIsWaiting(test.routes);
		test.publisher.failNext('post', 'error');

		assert.equal((await test.poll()).failed, 1);
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.messageId, null);
		assert.equal(test.log.stderr.lines()[0]?.msg, 'Discord update failed, will retry on the next poll');

		assert.equal((await test.poll()).failed, 0);
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.messageId, '901');
	});

	it('keeps the old state when the outcome message fails, so the change is retried', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		runFinished(test.routes, { conclusion: 'cancelled', reviews: [], states: ['error', 'waiting'] });
		test.publisher.failNext('post', 'error');

		assert.equal((await test.poll()).failed, 1);
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.state, 'waiting');

		await test.poll();

		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.state, 'expired');
		assert.equal(test.publisher.edits.length, 2);
		assert.equal(test.publisher.posts.length, 2);
	});

	it('posts a new status message when the original was deleted', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		runFinished(test.routes, { conclusion: 'cancelled', reviews: [], states: ['error', 'waiting'] });
		test.publisher.failNext('edit', 'missing');

		await test.poll();

		const stored = test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 });
		assert.equal(stored?.messageId, '902');
		assert.equal(stored?.state, 'expired');
		assert.match(test.publisher.posts[2]?.embeds[0]?.description ?? '', /channels\/1\/2\/902/);
	});

	it('leaves open deployments from another repo alone', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		const stored = test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 });
		assert.ok(stored);
		const fromOldRepo: TrackedDeployment = {
			...stored,
			runId: 99,
			repo: 'old/repo',
			runUrl: 'https://github.com/old/repo/actions/runs/99',
		};
		test.store.save(fromOldRepo);
		test.requests();

		const summary = await test.poll();

		assert.equal(summary.open, 1);
		assert.ok(test.requests().every((url) => !url.includes('/99')));
		assert.deepEqual(test.store.get({ runId: 99, runAttempt: 1, environmentId: 31 }), fromOldRepo);
		assert.equal(test.publisher.edits.length, 0);
	});

	it('expires the old attempt and posts the new one when a run is re-run', async () => {
		runIsWaiting(test.routes);
		await test.poll();
		test.routes[waitingRunsRoute] = { body: { workflow_runs: [apiRun(11, { run_attempt: 2 })] } };

		assert.deepEqual(await test.poll(), { changed: 1, failed: 0, found: 1, open: 1, waitingRuns: 1 });
		assert.equal(test.store.get({ runId: 11, runAttempt: 1, environmentId: 31 })?.state, 'expired');
		assert.equal(test.store.get({ runId: 11, runAttempt: 2, environmentId: 31 })?.state, 'waiting');
		assert.equal(
			test.publisher.posts.at(-1)?.content,
			'💤 Deployment to **production** in **o/r** was replaced by a re-run before anyone reviewed it.',
		);
	});
});

describe('runPollLoop', () => {
	const summary: PollSummary = { changed: 0, failed: 0, found: 0, open: 0, waitingRuns: 0 };

	function loop({ polls, rateLimit }: { polls: (() => Promise<PollSummary>)[]; rateLimit?: RateLimit }) {
		const controller = new AbortController();
		const sleeps: number[] = [];
		const waits: number[] = [];
		const log = createTestLogger();
		let clock = 1_000_000;
		let call = 0;

		const done = runPollLoop({
			intervalMs: 180_000,
			logger: log.logger,
			now: () => clock,
			onWait(nextPollAt) {
				waits.push(nextPollAt.getTime());
			},
			async poll() {
				const next = polls[call];
				call += 1;

				if (call >= polls.length) {
					controller.abort();
				}

				clock += 2_000;
				return next ? next() : summary;
			},
			rateLimit: () => rateLimit,
			signal: controller.signal,
			async sleep(ms) {
				sleeps.push(ms);
				clock += ms;
			},
		});

		return { done, sleeps, waits, log };
	}

	it('waits the rest of the interval after each poll and logs a summary', async () => {
		const { done, sleeps, log } = loop({ polls: [async () => summary, async () => summary] });
		await done;

		assert.deepEqual(sleeps, [178_000, 178_000]);
		assert.deepEqual(
			log.lines().map((line) => line.msg),
			['Poll finished', 'Poll finished', 'Polling stopped'],
		);
	});

	it('keeps polling after an error', async () => {
		const { done, sleeps, log } = loop({
			polls: [
				async () => {
					throw new Error('network down');
				},
				async () => summary,
			],
		});
		await done;

		assert.equal(sleeps.length, 2);
		assert.equal(log.stderr.lines()[0]?.msg, 'Poll failed, will try again at the next interval');
	});

	it('waits for the reset time when GitHub refuses a request for rate limit', async () => {
		const resetAt = new Date(1_000_000 + 3_600_000);
		const { done, sleeps } = loop({
			polls: [
				async () => {
					throw new RateLimitedError(resetAt);
				},
			],
		});
		await done;

		// From the end of the poll (clock 1_002_000) until 5 seconds after the reset.
		assert.deepEqual(sleeps, [3_600_000 + 5_000 - 2_000]);
	});

	it('reports when it will poll next, for the healthcheck', async () => {
		const { done, waits } = loop({ polls: [async () => summary, async () => summary] });
		await done;

		// Each poll starts on the interval, measured from when the previous one started.
		assert.deepEqual(waits, [1_180_000, 1_360_000]);
	});

	it('waits for the reset time when only a few requests are left', async () => {
		const resetAt = new Date(1_000_000 + 1_800_000);
		const { done, sleeps, log } = loop({
			polls: [async () => summary],
			rateLimit: { limit: 60, remaining: MIN_REQUESTS_LEFT - 1, resetAt },
		});
		await done;

		assert.deepEqual(sleeps, [1_800_000 + 5_000 - 2_000]);
		assert.equal(log.stderr.lines()[0]?.msg, 'Few GitHub requests left this hour, waiting for the reset');
	});
});
