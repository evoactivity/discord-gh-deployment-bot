import { setTimeout as sleepFor } from 'node:timers/promises';
import type { GitHubRepo } from './config.ts';
import type { DiscordPublisher } from './discord/client.ts';
import { announcementMessage, statusMessage } from './discord/messages.ts';
import { RateLimitedError, type GitHubClient, type RateLimit } from './github/client.ts';
import {
	findDeployment,
	getRun,
	listPendingReviews,
	listReviews,
	listWaitingRuns,
	type Review,
	type WorkflowRun,
} from './github/deployments.ts';
import type { Logger } from './logger.ts';
import type { Store } from './store.ts';
import {
	decideOutcome,
	deploymentKeyText,
	newDeployment,
	planActions,
	type Observation,
	type TrackedDeployment,
} from './tracker.ts';

export type PollerDeps = {
	github: GitHubClient;
	logger: Logger;
	publisher: DiscordPublisher;
	repo: GitHubRepo;
	store: Store;
};

export type PollSummary = {
	/** Deployments whose Discord update failed. They are retried on the next poll. */
	failed: number;
	/** Deployments seen for the first time. */
	found: number;
	/** Deployments whose state changed. */
	changed: number;
	/** Deployments still waiting or deploying after this poll. */
	open: number;
	waitingRuns: number;
};

type ApplyResult = 'failed' | 'saved';

function logFields(deployment: TrackedDeployment) {
	return {
		runId: deployment.runId,
		runAttempt: deployment.runAttempt,
		environment: deployment.environmentName,
	};
}

/**
 * Carries out the Discord actions for a change from `previous` to `next`, then saves the result.
 * If Discord fails part way, the previous state is saved again with any message ID already posted,
 * so the next poll retries the change.
 */
async function apply(
	{ logger, publisher, repo, store }: PollerDeps,
	previous: TrackedDeployment | undefined,
	next: TrackedDeployment,
): Promise<ApplyResult> {
	let current = next;

	const postStatus = async (reason: string) => {
		const messageId = await publisher.post(statusMessage(current, repo));
		current = { ...current, messageId };
		logger.info({ ...logFields(current), state: current.state, messageId }, reason);
	};

	try {
		for (const action of planActions(previous, next)) {
			if (action.kind === 'post') {
				await postStatus('Posted deployment message');
			} else if (action.kind === 'edit') {
				const { messageId } = current;

				if (messageId === null) {
					throw new Error('Cannot edit a deployment message that was never posted');
				}

				if ((await publisher.edit(messageId, statusMessage(current, repo))) === 'missing') {
					await postStatus('Deployment message was deleted, posted a new one');
				} else {
					logger.info({ ...logFields(current), state: current.state, messageId }, 'Edited deployment message');
				}
			} else {
				const statusUrl = current.messageId === null ? null : publisher.messageUrl(current.messageId);
				const messageId = await publisher.post(announcementMessage(current, repo, statusUrl));
				logger.info({ ...logFields(current), state: current.state, messageId }, 'Posted outcome message');
			}
		}
	} catch (error) {
		logger.error(
			{ ...logFields(next), state: next.state, err: error },
			'Discord update failed, will retry on the next poll',
		);
		store.save({ ...(previous ?? next), messageId: current.messageId });
		return 'failed';
	}

	store.save(current);
	return 'saved';
}

/** Checks GitHub once, posts and updates Discord messages, and saves what changed. */
export async function pollOnce(deps: PollerDeps): Promise<PollSummary> {
	const { github, logger, repo, store } = deps;
	const summary: PollSummary = { changed: 0, failed: 0, found: 0, open: 0, waitingRuns: 0 };
	const record = (result: ApplyResult) => {
		if (result === 'failed') {
			summary.failed += 1;
		}
	};

	const waitingRuns = await listWaitingRuns(github, repo);
	summary.waitingRuns = waitingRuns.length;

	const runs = new Map<number, WorkflowRun>(waitingRuns.map((run) => [run.id, run]));
	const pendingKeys = new Set<string>();
	const handled = new Set<string>();

	for (const run of waitingRuns) {
		for (const pending of await listPendingReviews(github, repo, run.id)) {
			const candidate = newDeployment(run, pending);
			const key = deploymentKeyText(candidate);
			pendingKeys.add(key);

			if (store.get(candidate) === undefined) {
				logger.info(
					{ ...logFields(candidate), reviewers: candidate.reviewers },
					'Found deployment waiting for approval',
				);
				summary.found += 1;
				handled.add(key);
				record(await apply(deps, undefined, candidate));
			}
		}
	}

	const reviewsByRun = new Map<number, Review[]>();

	const observe = async (tracked: TrackedDeployment): Promise<Observation> => {
		let run = runs.get(tracked.runId);

		if (run === undefined) {
			run = await getRun(github, repo, tracked.runId);
			runs.set(run.id, run);
		}

		const base = { run, pending: false, deploymentStates: [], jobUrl: null, review: undefined };

		// A re-run replaced this attempt. decideOutcome needs nothing else to handle that.
		if (run.attempt > tracked.runAttempt) {
			return base;
		}

		let reviews = reviewsByRun.get(tracked.runId);

		if (reviews === undefined) {
			reviews = await listReviews(github, repo, tracked.runId);
			reviewsByRun.set(tracked.runId, reviews);
		}

		const deployment = await findDeployment(github, repo, {
			environmentName: tracked.environmentName,
			runId: tracked.runId,
			sha: tracked.sha,
		});

		return {
			...base,
			deploymentStates: deployment?.states ?? [],
			jobUrl: deployment?.jobUrl ?? null,
			review: reviews.find((review) => review.environmentIds.includes(tracked.environmentId)),
		};
	};

	for (const tracked of store.listOpen()) {
		const key = deploymentKeyText(tracked);

		if (handled.has(key)) {
			continue;
		}

		if (pendingKeys.has(key)) {
			// Still waiting. The only work is retrying a first post that failed earlier.
			if (tracked.messageId === null) {
				record(await apply(deps, tracked, tracked));
			}

			continue;
		}

		const next = { ...tracked, ...decideOutcome(tracked, await observe(tracked)) };

		if (next.state !== tracked.state) {
			logger.info({ ...logFields(next), from: tracked.state, to: next.state }, 'Deployment state changed');
			summary.changed += 1;
		}

		record(await apply(deps, tracked, next));
	}

	summary.open = store.listOpen().length;
	return summary;
}

/** Stop polling when fewer than this many anonymous requests are left, and wait for the hourly reset. */
export const MIN_REQUESTS_LEFT = 5;

// Wait a little past GitHub's reset time so the first request after it is not refused.
const RESET_MARGIN_MS = 5_000;

export type PollLoopOptions = {
	intervalMs: number;
	logger: Logger;
	now?(): number;
	/** Called after every poll that finished without throwing. */
	onPollFinished?(summary: PollSummary): void;
	poll(): Promise<PollSummary>;
	rateLimit(): RateLimit | undefined;
	signal: AbortSignal;
	sleep?(ms: number, signal: AbortSignal): Promise<void>;
};

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	try {
		await sleepFor(ms, undefined, { signal });
	} catch (error) {
		if (!signal.aborted) {
			throw error;
		}
	}
}

/** Polls every `intervalMs` until `signal` is aborted. Never runs two polls at once. */
export async function runPollLoop({
	intervalMs,
	logger,
	now = Date.now,
	onPollFinished,
	poll,
	rateLimit,
	signal,
	sleep = abortableSleep,
}: PollLoopOptions): Promise<void> {
	while (!signal.aborted) {
		const startedAt = now();
		let waitUntil = startedAt + intervalMs;

		try {
			const summary = await poll();
			logger.info({ ...summary, rateLimitRemaining: rateLimit()?.remaining }, 'Poll finished');
			onPollFinished?.(summary);
		} catch (error) {
			if (error instanceof RateLimitedError) {
				waitUntil = Math.max(waitUntil, error.resetAt.getTime() + RESET_MARGIN_MS);
				logger.warn({ resetAt: error.resetAt.toISOString() }, 'GitHub rate limit reached, waiting for the reset');
			} else {
				logger.error({ err: error }, 'Poll failed, will try again at the next interval');
			}
		}

		const limit = rateLimit();

		if (
			limit !== undefined &&
			limit.remaining < MIN_REQUESTS_LEFT &&
			limit.resetAt.getTime() + RESET_MARGIN_MS > waitUntil
		) {
			waitUntil = limit.resetAt.getTime() + RESET_MARGIN_MS;
			logger.warn(
				{ rateLimitRemaining: limit.remaining, resetAt: limit.resetAt.toISOString() },
				'Few GitHub requests left this hour, waiting for the reset',
			);
		}

		await sleep(Math.max(0, waitUntil - now()), signal);
	}

	logger.info('Polling stopped');
}
