import type { DestinationStream } from 'pino';
import type { LogLevel } from '../config.ts';
import { createLogger, type Logger } from '../logger.ts';

export type CapturedStream = {
	lines(): Record<string, unknown>[];
	stream: DestinationStream;
};

export function captureStream(): CapturedStream {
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

export type TestLogger = {
	/** Every line from both streams, in the order each stream received them. */
	lines(): Record<string, unknown>[];
	logger: Logger;
	stderr: CapturedStream;
	stdout: CapturedStream;
};

export function createTestLogger(level: LogLevel = 'trace'): TestLogger {
	const stdout = captureStream();
	const stderr = captureStream();
	const logger = createLogger(level, { stdout: stdout.stream, stderr: stderr.stream });

	return { logger, stdout, stderr, lines: () => [...stdout.lines(), ...stderr.lines()] };
}
