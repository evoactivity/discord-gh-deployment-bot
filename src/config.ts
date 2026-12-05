import { readFileSync } from 'node:fs';
import process from 'node:process';
import { z } from 'zod';

// GitHub allows 60 anonymous requests an hour per IP address. One poll costs at least one request,
// so polling more often than this leaves too little room for the extra requests an active deployment needs.
export const MIN_POLL_INTERVAL_SECONDS = 120;
export const DEFAULT_POLL_INTERVAL_SECONDS = 180;

export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export type GitHubRepo = { name: string; owner: string };

export type Config = {
	databasePath: string;
	discordChannelId: string;
	discordToken: string;
	githubRepo: GitHubRepo;
	logLevel: LogLevel;
	pollIntervalMs: number;
};

export class ConfigError extends Error {
	public readonly problems: string[];

	public constructor(problems: string[]) {
		super(`Configuration is invalid: ${problems.join('; ')}`);
		this.name = 'ConfigError';
		this.problems = problems;
	}
}

const schema = z.object({
	GITHUB_REPO: z
		.string({ error: 'is required' })
		.regex(/^[\w.-]+\/[\w.-]+$/, { error: 'must be in the form owner/repo, for example emberjs/ember.js' }),
	DISCORD_TOKEN: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
	DISCORD_CHANNEL_ID: z
		.string({ error: 'is required' })
		.regex(/^\d{17,20}$/, { error: 'must be a Discord channel ID, which is a 17 to 20 digit number' }),
	POLL_INTERVAL_SECONDS: z.coerce
		.number({ error: 'must be a whole number of seconds' })
		.int({ error: 'must be a whole number of seconds' })
		.min(MIN_POLL_INTERVAL_SECONDS, { error: `must be at least ${MIN_POLL_INTERVAL_SECONDS}` })
		.default(DEFAULT_POLL_INTERVAL_SECONDS),
	DATABASE_PATH: z.string().min(1, { error: 'must not be empty' }).default('data/bot.sqlite'),
	LOG_LEVEL: z.enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(', ')}` }).default('info'),
});

export type ReadFile = (path: string) => string;

const readUtf8File: ReadFile = (path) => readFileSync(path, 'utf8');

type SecretResult = { problem: string } | { value: string | undefined };

/**
 * Returns the value of `name`, or the trimmed contents of the file named by `${name}_FILE`.
 * Docker Compose secrets are mounted as files, so production sets the `_FILE` form.
 */
function resolveSecret(env: NodeJS.ProcessEnv, name: string, readFile: ReadFile): SecretResult {
	const fileVariable = `${name}_FILE`;
	const filePath = env[fileVariable];

	if (filePath === undefined || filePath === '') {
		return { value: env[name] };
	}

	if (env[name] !== undefined && env[name] !== '') {
		return { problem: `${name} and ${fileVariable} are both set, set only one` };
	}

	try {
		return { value: readFile(filePath).trim() };
	} catch {
		return { problem: `${fileVariable} points to ${filePath}, which could not be read` };
	}
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, readFile: ReadFile = readUtf8File): Config {
	const problems: string[] = [];
	const discordToken = resolveSecret(env, 'DISCORD_TOKEN', readFile);

	if ('problem' in discordToken) {
		problems.push(discordToken.problem);
	}

	const result = schema.safeParse({
		...env,
		DISCORD_TOKEN: 'value' in discordToken ? discordToken.value : undefined,
	});

	if (!result.success) {
		for (const issue of result.error.issues) {
			// The secret's own problem already explains why the token is missing.
			if (issue.path[0] === 'DISCORD_TOKEN' && 'problem' in discordToken) {
				continue;
			}

			problems.push(`${issue.path.join('.')} ${issue.message}`);
		}
	}

	if (problems.length > 0 || !result.success) {
		throw new ConfigError(problems);
	}

	const [owner, name] = result.data.GITHUB_REPO.split('/');

	if (owner === undefined || name === undefined) {
		throw new ConfigError(['GITHUB_REPO must be in the form owner/repo, for example emberjs/ember.js']);
	}

	return {
		databasePath: result.data.DATABASE_PATH,
		discordChannelId: result.data.DISCORD_CHANNEL_ID,
		discordToken: result.data.DISCORD_TOKEN,
		githubRepo: { owner, name },
		logLevel: result.data.LOG_LEVEL,
		pollIntervalMs: result.data.POLL_INTERVAL_SECONDS * 1_000,
	};
}
