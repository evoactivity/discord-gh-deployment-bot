import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DestinationStream } from 'pino';
import type { LogLevel } from './config.ts';
import { createLogger } from './logger.ts';

function captureStream(): { lines(): Record<string, unknown>[]; stream: DestinationStream } {
	const chunks: string[] = [];
	const stream = {
		write(chunk: string) {
			chunks.push(chunk);
		},
	};

	const lines = () =>
		chunks
			.join('')
			.split('\n')
			.filter((line) => line !== '')
			.map((line) => JSON.parse(line) as Record<string, unknown>);

	return { lines, stream };
}

function setup(level: LogLevel = 'trace') {
	const stdout = captureStream();
	const stderr = captureStream();
	const logger = createLogger(level, { stdout: stdout.stream, stderr: stderr.stream });

	return { logger, stdout, stderr };
}

describe('createLogger', () => {
	it('writes one JSON object per line with a level label and ISO timestamp', () => {
		const { logger, stdout } = setup();

		logger.info({ runId: 42 }, 'Posted message');

		const [line] = stdout.lines();
		assert.ok(line);
		assert.equal(line.level, 'info');
		assert.equal(line.msg, 'Posted message');
		assert.equal(line.runId, 42);
		assert.match(String(line.time), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
	});

	it('sends levels below warn to stdout only', () => {
		const { logger, stdout, stderr } = setup();

		logger.trace('trace line');
		logger.debug('debug line');
		logger.info('info line');

		assert.deepEqual(
			stdout.lines().map((line) => line.msg),
			['trace line', 'debug line', 'info line'],
		);
		assert.deepEqual(stderr.lines(), []);
	});

	it('sends warn and above to stderr only', () => {
		const { logger, stdout, stderr } = setup();

		logger.warn('warn line');
		logger.error('error line');
		logger.fatal('fatal line');

		assert.deepEqual(stdout.lines(), []);
		assert.deepEqual(
			stderr.lines().map((line) => line.msg),
			['warn line', 'error line', 'fatal line'],
		);
	});

	it('drops lines below the configured level', () => {
		const { logger, stdout } = setup('info');

		logger.debug('hidden');
		logger.info('shown');

		assert.deepEqual(
			stdout.lines().map((line) => line.msg),
			['shown'],
		);
	});

	it('redacts tokens if one is passed by mistake', () => {
		const { logger, stdout } = setup();

		logger.info({
			token: 'top-level-token',
			discordToken: 'config-token',
			config: { discordToken: 'nested-config-token' },
			client: { token: 'nested-token' },
			request: { headers: { authorization: 'Bearer header-token' } },
		});

		const output = JSON.stringify(stdout.lines());

		for (const secret of ['top-level-token', 'config-token', 'nested-token', 'header-token']) {
			assert.ok(!output.includes(secret), `${secret} appeared in the log output`);
		}

		assert.ok(output.includes('[redacted]'));
	});
});
