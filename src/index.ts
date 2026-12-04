import process from 'node:process';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { createLogger } from './logger.ts';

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

const config = readConfigOrExit();
const logger = createLogger(config.logLevel);

logger.info(
	{
		repo: `${config.githubRepo.owner}/${config.githubRepo.name}`,
		discordChannelId: config.discordChannelId,
		pollIntervalMs: config.pollIntervalMs,
		databasePath: config.databasePath,
	},
	'Configuration loaded',
);
