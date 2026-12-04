import ky, { type Options, type StandardSchemaV1, type StandardSchemaV1InferOutput } from 'ky';
import type { Logger } from '../logger.ts';

export const GITHUB_API_URL = 'https://api.github.com/';
export const GITHUB_API_VERSION = '2026-03-10';
const USER_AGENT = 'discord-gh-deployment-bot';

export type RateLimit = {
	limit: number;
	remaining: number;
	resetAt: Date;
};

/**
 * Thrown when GitHub refuses a request because the hourly quota is used up.
 * Retrying before `resetAt` would fail again, so the caller waits instead.
 */
export class RateLimitedError extends Error {
	public readonly resetAt: Date;

	public constructor(resetAt: Date) {
		super(`GitHub rate limit reached, resets at ${resetAt.toISOString()}`);
		this.name = 'RateLimitedError';
		this.resetAt = resetAt;
	}
}

export type SearchParams = Record<string, number | string>;

export type GitHubClient = {
	/** Sends a GET request to a path relative to the API root, such as `repos/emberjs/ember.js`. */
	get<Schema extends StandardSchemaV1>(
		path: string,
		schema: Schema,
		searchParams?: SearchParams,
	): Promise<StandardSchemaV1InferOutput<Schema>>;
	/** The rate limit reported by the most recent response, or undefined before the first request. */
	rateLimit(): RateLimit | undefined;
};

export type GitHubClientOptions = {
	fetch?: typeof globalThis.fetch;
	logger: Logger;
	retryDelayMs?(attempt: number): number;
};

function readRateLimit(headers: Headers): RateLimit | undefined {
	const limit = Number(headers.get('x-ratelimit-limit'));
	const remaining = Number(headers.get('x-ratelimit-remaining'));
	const reset = Number(headers.get('x-ratelimit-reset'));

	if (!headers.has('x-ratelimit-remaining') || [limit, remaining, reset].some(Number.isNaN)) {
		return undefined;
	}

	return { limit, remaining, resetAt: new Date(reset * 1_000) };
}

function describeUrl(url: string): string {
	const parsed = new URL(url);
	return `${parsed.pathname}${parsed.search}`;
}

export function createGitHubClient({ fetch, logger, retryDelayMs }: GitHubClientOptions): GitHubClient {
	let latestRateLimit: RateLimit | undefined;

	const options: Options = {
		baseUrl: GITHUB_API_URL,
		headers: {
			accept: 'application/vnd.github+json',
			'user-agent': USER_AGENT,
			'x-github-api-version': GITHUB_API_VERSION,
		},
		timeout: 15_000,
		retry: {
			limit: 2,
			// GitHub sends X-RateLimit-Reset on every response, so ky would read it as a retry delay for a 503.
			// It means "quota resets at", so only 429 should use timing headers.
			afterStatusCodes: [413, 429],
			// A Retry-After longer than this means the next poll is a better time to try again.
			maxRetryAfter: 60_000,
			...(retryDelayMs ? { delay: retryDelayMs } : {}),
		},
		hooks: {
			afterResponse: [
				({ request, response }) => {
					const rateLimit = readRateLimit(response.headers);

					if (rateLimit) {
						latestRateLimit = rateLimit;
					}

					logger.debug(
						{
							method: request.method,
							url: describeUrl(request.url),
							status: response.status,
							rateLimitRemaining: rateLimit?.remaining,
						},
						'GitHub request finished',
					);

					if ((response.status === 403 || response.status === 429) && rateLimit?.remaining === 0) {
						throw new RateLimitedError(rateLimit.resetAt);
					}
				},
			],
			beforeRetry: [
				({ request, error, retryCount }) => {
					logger.warn(
						{ method: request.method, url: describeUrl(request.url), retryCount, error: error.message },
						'Retrying GitHub request',
					);
				},
			],
		},
	};

	if (fetch) {
		options.fetch = fetch;
	}

	const api = ky.create(options);

	return {
		async get(path, schema, searchParams) {
			return api.get(path, searchParams ? { searchParams } : {}).json(schema);
		},
		rateLimit: () => latestRateLimit,
	};
}
