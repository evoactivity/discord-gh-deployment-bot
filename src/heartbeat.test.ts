import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { checkHeartbeat, heartbeatPath, writeHeartbeat } from './heartbeat.ts';

const tempDir = mkdtempSync(join(tmpdir(), 'heartbeat-test-'));

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

const checkedAt = new Date('2026-12-04T22:00:00.000Z');
const nextCheckAt = new Date('2026-12-04T22:03:00.000Z');

describe('heartbeatPath', () => {
	it('puts the heartbeat next to the database', () => {
		assert.equal(heartbeatPath('/data/bot.sqlite'), '/data/heartbeat.json');
	});
});

describe('heartbeat', () => {
	it('writes the last and next check times', () => {
		const path = join(tempDir, 'written.json');

		writeHeartbeat(path, { checkedAt, nextCheckAt });

		assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
			checkedAt: '2026-12-04T22:00:00.000Z',
			nextCheckAt: '2026-12-04T22:03:00.000Z',
		});
	});

	it('is healthy until the next check is more than the grace period late', () => {
		const path = join(tempDir, 'timing.json');
		writeHeartbeat(path, { checkedAt, nextCheckAt });

		assert.equal(checkHeartbeat(path, new Date('2026-12-04T22:02:00.000Z')).healthy, true);
		assert.equal(checkHeartbeat(path, new Date('2026-12-04T22:05:00.000Z')).healthy, true);
		assert.deepEqual(checkHeartbeat(path, new Date('2026-12-04T22:05:01.000Z')), {
			healthy: false,
			reason: 'The bot planned to check GitHub at 2026-12-04T22:03:00.000Z and has not done so',
		});
	});

	it('stays healthy through a long rate limit wait', () => {
		const path = join(tempDir, 'rate-limit.json');
		writeHeartbeat(path, { checkedAt, nextCheckAt: new Date('2026-12-04T23:00:05.000Z') });

		assert.equal(checkHeartbeat(path, new Date('2026-12-04T22:45:00.000Z')).healthy, true);
	});

	it('is unhealthy when there is no heartbeat yet', () => {
		assert.deepEqual(checkHeartbeat(join(tempDir, 'missing.json'), checkedAt), {
			healthy: false,
			reason: `No heartbeat file at ${join(tempDir, 'missing.json')} yet`,
		});
	});

	it('is unhealthy when the heartbeat file is not valid', () => {
		const path = join(tempDir, 'invalid.json');
		writeFileSync(path, JSON.stringify({ checkedAt: 'yesterday' }));

		assert.equal(checkHeartbeat(path, checkedAt).healthy, false);
	});

	it('is unhealthy when the heartbeat file is not JSON', () => {
		const path = join(tempDir, 'broken.json');
		writeFileSync(path, '{"checkedAt":');

		assert.deepEqual(checkHeartbeat(path, checkedAt), {
			healthy: false,
			reason: `The heartbeat file at ${path} is not valid`,
		});
	});
});
