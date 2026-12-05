import process from 'node:process';
import { pino, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';

export type { Logger } from 'pino';

// Secrets are never passed to the logger on purpose. These paths are a second guard in case one is.
export const REDACTED_PATHS = [
	'token',
	'*.token',
	'discordToken',
	'*.discordToken',
	'headers.authorization',
	'*.headers.authorization',
];

export type LogStreams = {
	stderr: DestinationStream;
	stdout: DestinationStream;
};

/**
 * Writes one JSON object per line. Levels below `warn` go to stdout, `warn` and above go to stderr.
 */
export function createLogger(level: LogLevel, streams?: LogStreams): Logger {
	const { stdout, stderr } = streams ?? { stdout: process.stdout, stderr: process.stderr };

	return pino(
		{
			level,
			redact: { paths: REDACTED_PATHS, censor: '[redacted]' },
			timestamp: pino.stdTimeFunctions.isoTime,
			formatters: {
				level: (label) => ({ level: label }),
			},
		},
		pino.multistream(
			[
				{ level: 'trace', stream: stdout },
				{ level: 'warn', stream: stderr },
			],
			{ dedupe: true },
		),
	);
}
