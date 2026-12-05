import process from 'node:process';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { connectDiscord, DiscordSetupError, type DiscordConnection } from './discord/client.ts';
import { createGitHubClient } from './github/client.ts';
import { checkRepoWithRetry, RepoCheckError } from './github/repo-check.ts';
import { heartbeatPath, writeHeartbeat } from './heartbeat.ts';
import { createLogger, type Logger } from './logger.ts';
import { pollOnce, runPollLoop } from './poller.ts';
import { MigrationError, openStore, type Store } from './store.ts';
import { repoText } from './tracker.ts';

function readConfigOrExit(): Config {
	try {
		return loadConfig();
	} catch (error) {
		if (error instanceof ConfigError) {
			createLogger('info').fatal({ problems: error.problems }, 'Configuration is invalid, exiting');
			process.exit(1);
		}

		throw error;
	}
}

/** Problems the person running the bot can fix, logged as a list instead of a stack trace. */
function startupProblems(error: unknown): string[] | undefined {
	if (error instanceof DiscordSetupError) {
		return error.problems;
	}

	if (error instanceof RepoCheckError || error instanceof MigrationError) {
		return [error.message];
	}

	return undefined;
}

async function main(config: Config, logger: Logger): Promise<void> {
	const repo = repoText(config.githubRepo);
	let store: Store | undefined;
	let discord: DiscordConnection | undefined;

	logger.info(
		{ repo, discordChannelId: config.discordChannelId, pollIntervalMs: config.pollIntervalMs },
		'Starting discord-gh-deployment-bot',
	);

	const controller = new AbortController();
	const heartbeat = heartbeatPath(config.databasePath);
	const recordNextCheck = (nextCheckAt: Date) => {
		try {
			writeHeartbeat(heartbeat, { checkedAt: new Date(), nextCheckAt });
		} catch (error) {
			logger.warn({ err: error, path: heartbeat }, 'Could not write the heartbeat file used by the healthcheck');
		}
	};

	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, () => {
			logger.info({ signal }, 'Shutting down');
			controller.abort();
		});
	}

	try {
		store = openStore(config.databasePath);
		logger.info({ databasePath: config.databasePath }, 'Opened database');

		for (const migration of store.migrationsApplied) {
			logger.info({ migration }, 'Applied database migration');
		}

		// The bot only follows deployments from the repo it watches. Ones left open from another repo, for example
		// after GITHUB_REPO changed, stay as they are.
		for (const { count, repo: otherRepo } of store.openElsewhere(repo)) {
			logger.warn(
				{ repo: otherRepo, count },
				'Ignoring open deployments from a repo the bot no longer watches. Their Discord messages will not be updated',
			);
		}

		// Discord first, because a wrong token or channel costs no GitHub requests to find out about. When the bot
		// keeps restarting because of one, it would otherwise use up GitHub's hourly limit for anonymous requests.
		discord = await connectDiscord({ channelId: config.discordChannelId, logger, token: config.discordToken });
		logger.info(
			{ bot: discord.botTag, server: discord.guildName, channel: discord.channelName },
			'Connected to Discord',
		);

		const github = createGitHubClient({ logger });
		const environments = await checkRepoWithRetry(github, config.githubRepo, {
			logger,
			onWait: recordNextCheck,
			retryDelayMs: config.pollIntervalMs,
			signal: controller.signal,
		});

		// Stopped while waiting for GitHub.
		if (environments === undefined) {
			return;
		}

		if (environments.length === 0) {
			logger.warn(
				{ repo },
				'No environment in this repo requires a reviewer yet. The bot will keep checking and post once one does',
			);
		} else {
			logger.info(
				{ repo, environments: environments.map((environment) => environment.name) },
				'Watching environments that require a reviewer',
			);
		}

		const deps = { github, logger, publisher: discord.publisher, repo: config.githubRepo, store };

		await runPollLoop({
			intervalMs: config.pollIntervalMs,
			logger,
			onWait: recordNextCheck,
			poll: async () => pollOnce(deps),
			rateLimit: () => github.rateLimit(),
			signal: controller.signal,
		});
	} catch (error) {
		const problems = startupProblems(error);

		if (problems === undefined) {
			logger.fatal({ err: error }, 'Stopped because of an unexpected error');
		} else {
			logger.fatal({ problems }, 'Cannot start, fix these problems and restart the bot');
		}

		process.exitCode = 1;
	} finally {
		await discord?.destroy();
		store?.close();
		logger.info('Stopped');
	}
}

const config = readConfigOrExit();
const logger = createLogger(config.logLevel);

process.on('unhandledRejection', (reason) => {
	logger.fatal({ err: reason }, 'Unhandled promise rejection');
	process.exit(1);
});

process.on('uncaughtException', (error) => {
	logger.fatal({ err: error }, 'Uncaught exception');
	process.exit(1);
});

await main(config, logger);
