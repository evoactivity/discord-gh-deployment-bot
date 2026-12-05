import { setTimeout as sleepFor } from 'node:timers/promises';

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** Waits a little past GitHub's rate limit reset time, so the first request after it is not refused. */
export const RESET_MARGIN_MS = 5_000;

/** Waits `ms`, returning early without an error if `signal` is aborted. */
export const abortableSleep: Sleep = async (ms, signal) => {
	try {
		await sleepFor(ms, undefined, { signal });
	} catch (error) {
		if (!signal.aborted) {
			throw error;
		}
	}
};
