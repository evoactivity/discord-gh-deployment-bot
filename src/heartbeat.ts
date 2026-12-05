import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/** How late the next check may be before the bot counts as unhealthy. Covers a slow poll. */
export const HEARTBEAT_GRACE_MS = 2 * 60 * 1_000;

const heartbeatSchema = z.object({
	checkedAt: z.iso.datetime(),
	nextCheckAt: z.iso.datetime(),
});

/** The heartbeat file sits next to the database, in the one folder the container can write to. */
export function heartbeatPath(databasePath: string): string {
	return join(dirname(databasePath), 'heartbeat.json');
}

/**
 * Records when the bot last checked GitHub and when it plans to check next. Written to a temporary file
 * and renamed, so the healthcheck never reads a half-written file.
 */
export function writeHeartbeat(path: string, { checkedAt, nextCheckAt }: { checkedAt: Date; nextCheckAt: Date }): void {
	const temporaryPath = `${path}.tmp`;
	writeFileSync(
		temporaryPath,
		JSON.stringify({ checkedAt: checkedAt.toISOString(), nextCheckAt: nextCheckAt.toISOString() }),
	);
	renameSync(temporaryPath, path);
}

export type HeartbeatResult = { healthy: boolean; reason: string };

export function checkHeartbeat(path: string, now: Date, graceMs: number = HEARTBEAT_GRACE_MS): HeartbeatResult {
	let text: string;

	try {
		text = readFileSync(path, 'utf8');
	} catch {
		return { healthy: false, reason: `No heartbeat file at ${path} yet` };
	}

	let json: unknown;

	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}

	const parsed = heartbeatSchema.safeParse(json);

	if (!parsed.success) {
		return { healthy: false, reason: `The heartbeat file at ${path} is not valid` };
	}

	const deadline = new Date(parsed.data.nextCheckAt).getTime() + graceMs;

	if (now.getTime() > deadline) {
		return {
			healthy: false,
			reason: `The bot planned to check GitHub at ${parsed.data.nextCheckAt} and has not done so`,
		};
	}

	return { healthy: true, reason: `Next check at ${parsed.data.nextCheckAt}` };
}
