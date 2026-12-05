import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig, type ReadFile } from './config.ts';

const validEnv = {
	GITHUB_REPO: 'emberjs/ember.js',
	DISCORD_TOKEN: 'secret-discord-token',
	DISCORD_CHANNEL_ID: '123456789012345678',
};

const noFiles: ReadFile = () => {
	throw new Error('no files in this test');
};

const readTokenFile: ReadFile = (path) => {
	assert.equal(path, '/run/secrets/discord_token');
	return 'token-from-file\n';
};

function problemsFor(env: NodeJS.ProcessEnv, readFile: ReadFile = noFiles): string[] {
	try {
		loadConfig(env, readFile);
	} catch (error) {
		if (error instanceof ConfigError) {
			return error.problems;
		}

		throw error;
	}

	assert.fail('expected loadConfig to throw a ConfigError');
}

describe('loadConfig', () => {
	it('reads a valid environment and applies defaults', () => {
		assert.deepEqual(loadConfig(validEnv, noFiles), {
			databasePath: 'data/bot.sqlite',
			discordChannelId: '123456789012345678',
			discordToken: 'secret-discord-token',
			githubRepo: { owner: 'emberjs', name: 'ember.js' },
			logLevel: 'info',
			pollIntervalMs: 180_000,
		});
	});

	it('reads optional settings', () => {
		const config = loadConfig(
			{ ...validEnv, POLL_INTERVAL_SECONDS: '300', DATABASE_PATH: '/data/bot.sqlite', LOG_LEVEL: 'debug' },
			noFiles,
		);

		assert.equal(config.pollIntervalMs, 300_000);
		assert.equal(config.databasePath, '/data/bot.sqlite');
		assert.equal(config.logLevel, 'debug');
	});

	it('reports every missing required setting at once', () => {
		assert.deepEqual(problemsFor({}), [
			'GITHUB_REPO is required',
			'DISCORD_TOKEN is required',
			'DISCORD_CHANNEL_ID is required',
		]);
	});

	it('rejects a repo that is not in owner/repo form', () => {
		assert.deepEqual(problemsFor({ ...validEnv, GITHUB_REPO: 'ember.js' }), [
			'GITHUB_REPO must be in the form owner/repo, for example emberjs/ember.js',
		]);
	});

	it('rejects a channel ID that is not a Discord snowflake', () => {
		assert.deepEqual(problemsFor({ ...validEnv, DISCORD_CHANNEL_ID: 'general' }), [
			'DISCORD_CHANNEL_ID must be a Discord channel ID, which is a 17 to 20 digit number',
		]);
	});

	it('rejects a poll interval below the anonymous rate limit floor', () => {
		assert.deepEqual(problemsFor({ ...validEnv, POLL_INTERVAL_SECONDS: '60' }), [
			'POLL_INTERVAL_SECONDS must be at least 120',
		]);
	});

	it('rejects a poll interval that is not a whole number', () => {
		assert.deepEqual(problemsFor({ ...validEnv, POLL_INTERVAL_SECONDS: 'often' }), [
			'POLL_INTERVAL_SECONDS must be a whole number of seconds',
		]);
	});

	it('rejects an unknown log level', () => {
		assert.deepEqual(problemsFor({ ...validEnv, LOG_LEVEL: 'loud' }), [
			'LOG_LEVEL must be one of trace, debug, info, warn, error, fatal',
		]);
	});

	describe('DISCORD_TOKEN_FILE', () => {
		const { DISCORD_TOKEN: _unused, ...envWithoutToken } = validEnv;

		it('reads the token from the file and trims the trailing newline', () => {
			const config = loadConfig(
				{ ...envWithoutToken, DISCORD_TOKEN_FILE: '/run/secrets/discord_token' },
				readTokenFile,
			);

			assert.equal(config.discordToken, 'token-from-file');
		});

		it('reports a file that cannot be read, once', () => {
			assert.deepEqual(problemsFor({ ...envWithoutToken, DISCORD_TOKEN_FILE: '/missing' }), [
				'DISCORD_TOKEN_FILE points to /missing, which could not be read',
			]);
		});

		it('refuses to choose between DISCORD_TOKEN and DISCORD_TOKEN_FILE', () => {
			assert.deepEqual(problemsFor({ ...validEnv, DISCORD_TOKEN_FILE: '/run/secrets/discord_token' }), [
				'DISCORD_TOKEN and DISCORD_TOKEN_FILE are both set, set only one',
			]);
		});

		it('treats an empty file as a missing token', () => {
			assert.deepEqual(
				problemsFor({ ...envWithoutToken, DISCORD_TOKEN_FILE: '/run/secrets/discord_token' }, () => '\n'),
				['DISCORD_TOKEN is required'],
			);
		});
	});

	it('never includes the token in error messages', () => {
		const problems = problemsFor({ ...validEnv, DISCORD_TOKEN_FILE: '/run/secrets/discord_token' });

		assert.ok(problems.every((problem) => !problem.includes(validEnv.DISCORD_TOKEN)));
	});
});
