import { HTTPError } from 'ky';
import { z } from 'zod';
import type { GitHubRepo } from '../config.ts';
import type { Logger } from '../logger.ts';
import { abortableSleep, RESET_MARGIN_MS, type Sleep } from '../sleep.ts';
import { RateLimitedError, type GitHubClient } from './client.ts';

export class RepoCheckError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = 'RepoCheckError';
	}
}

const repoSchema = z.object({
	full_name: z.string(),
	private: z.boolean(),
});

const environmentsSchema = z.object({
	environments: z.array(
		z.object({
			id: z.number(),
			name: z.string(),
			protection_rules: z.array(z.object({ type: z.string() })).default([]),
		}),
	),
});

export type GatedEnvironment = {
	id: number;
	name: string;
};

/**
 * Confirms the repo is public and returns its environments that require a reviewer.
 * The bot sends no token, so GitHub answers 404 for a private repo exactly as for a missing one.
 */
export async function checkRepo(github: GitHubClient, repo: GitHubRepo): Promise<GatedEnvironment[]> {
	const path = `repos/${repo.owner}/${repo.name}`;

	try {
		const details = await github.get(path, repoSchema);

		if (details.private) {
			throw new RepoCheckError(`${details.full_name} is private, and this bot only supports public repos`);
		}
	} catch (error) {
		if (error instanceof HTTPError && error.response.status === 404) {
			throw new RepoCheckError(
				`${repo.owner}/${repo.name} was not found. Check GITHUB_REPO, and note that private repos are not supported`,
			);
		}

		throw error;
	}

	const { environments } = await github.get(`${path}/environments`, environmentsSchema, { per_page: 100 });

	return environments
		.filter((environment) => environment.protection_rules.some((rule) => rule.type === 'required_reviewers'))
		.map(({ id, name }) => ({ id, name }));
}

export type RepoCheckRetryOptions = {
	logger: Logger;
	now?(): number;
	/** Called before each wait with the time of the next attempt. */
	onWait?(nextAttemptAt: Date): void;
	/** How long to wait after a network or server error before trying again. */
	retryDelayMs: number;
	signal: AbortSignal;
	sleep?: Sleep;
};

/**
 * Runs checkRepo until GitHub gives an answer. Waits for the reset when rate limited, and retries after
 * network or server errors, so a GitHub problem at startup does not make the container restart over and over.
 * A RepoCheckError is thrown straight away because only a config change fixes it.
 * Returns undefined if `signal` is aborted while waiting.
 */
export async function checkRepoWithRetry(
	github: GitHubClient,
	repo: GitHubRepo,
	{ logger, now = Date.now, onWait, retryDelayMs, signal, sleep = abortableSleep }: RepoCheckRetryOptions,
): Promise<GatedEnvironment[] | undefined> {
	while (!signal.aborted) {
		try {
			return await checkRepo(github, repo);
		} catch (error) {
			if (error instanceof RepoCheckError) {
				throw error;
			}

			let waitMs = retryDelayMs;

			if (error instanceof RateLimitedError) {
				waitMs = Math.max(0, error.resetAt.getTime() + RESET_MARGIN_MS - now());
				logger.warn(
					{ resetAt: error.resetAt.toISOString() },
					'GitHub rate limit reached while checking the repo, waiting for the reset',
				);
			} else {
				logger.error({ err: error, retryInMs: waitMs }, 'Could not check the repo on GitHub, will try again');
			}

			onWait?.(new Date(now() + waitMs));
			await sleep(waitMs, signal);
		}
	}

	return undefined;
}
