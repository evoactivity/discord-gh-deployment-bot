import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openStore, readMigrations } from './store.ts';
import { DEPLOYMENT_STATES, type TrackedDeployment } from './tracker.ts';

const tempDir = mkdtempSync(join(tmpdir(), 'store-test-'));

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

function deployment(overrides: Partial<TrackedDeployment> = {}): TrackedDeployment {
	return {
		runId: 47_426_230_416,
		runAttempt: 1,
		environmentId: 31,
		environmentName: 'production',
		branch: 'main',
		decisionComment: null,
		decidedBy: null,
		jobUrl: null,
		messageId: null,
		repo: 'o/r',
		requestedAt: '2026-12-04T21:12:04Z',
		reviewers: ['evoactivity', 'release-team'],
		runConclusion: null,
		runTitle: 'Test deployment',
		runUrl: 'https://github.com/o/r/actions/runs/47426230416',
		sha: 'a0cf331',
		state: 'waiting',
		triggeredBy: 'evoactivity',
		workflowName: 'Test deployment',
		...overrides,
	};
}

describe('openStore', () => {
	it('saves and reads back a deployment unchanged', () => {
		const store = openStore(':memory:');
		const saved = deployment();

		store.save(saved);

		assert.deepEqual(store.get(saved), saved);
		store.close();
	});

	it('returns undefined for a deployment it has not seen', () => {
		const store = openStore(':memory:');

		assert.equal(store.get({ runId: 1, runAttempt: 1, environmentId: 1 }), undefined);
		store.close();
	});

	it('replaces the stored copy when saving the same key again', () => {
		const store = openStore(':memory:');

		store.save(deployment());
		store.save(
			deployment({ state: 'rejected', decidedBy: 'evoactivity', decisionComment: 'not today', messageId: '900' }),
		);

		const stored = store.get(deployment());
		assert.equal(stored?.state, 'rejected');
		assert.equal(stored?.decidedBy, 'evoactivity');
		assert.equal(stored?.decisionComment, 'not today');
		assert.equal(stored?.messageId, '900');
		store.close();
	});

	it('keeps each attempt and environment of a run separate', () => {
		const store = openStore(':memory:');

		store.save(deployment());
		store.save(deployment({ runAttempt: 2 }));
		store.save(deployment({ environmentId: 33, environmentName: 'production-secondary' }));

		assert.equal(store.listOpen('o/r').length, 3);
		store.close();
	});

	it('lists only deployments that can still change, oldest first', () => {
		const store = openStore(':memory:');

		store.save(deployment({ runId: 3, requestedAt: '2026-12-04T23:00:00Z', state: 'approved' }));
		store.save(deployment({ runId: 2, requestedAt: '2026-12-04T22:00:00Z', state: 'succeeded' }));
		store.save(deployment({ runId: 1, requestedAt: '2026-12-04T21:00:00Z', state: 'waiting' }));
		for (const state of ['failed', 'rejected', 'expired', 'cancelled'] as const) {
			store.save(deployment({ runId: 10, environmentId: state.length, state }));
		}

		assert.deepEqual(
			store.listOpen('o/r').map((item) => [item.runId, item.state]),
			[
				[1, 'waiting'],
				[3, 'approved'],
			],
		);
		store.close();
	});

	it('lists open deployments for one repo and counts the rest', () => {
		const store = openStore(':memory:');

		store.save(deployment({ runId: 1, repo: 'o/r' }));
		store.save(deployment({ runId: 2, repo: 'old/repo' }));
		store.save(deployment({ runId: 3, repo: 'old/repo', state: 'approved' }));
		store.save(deployment({ runId: 4, repo: 'old/repo', state: 'succeeded' }));
		store.save(deployment({ runId: 5, repo: 'other/repo' }));

		assert.deepEqual(
			store.listOpen('o/r').map((item) => item.runId),
			[1],
		);
		assert.deepEqual(store.openElsewhere('o/r'), [
			{ repo: 'old/repo', count: 2 },
			{ repo: 'other/repo', count: 1 },
		]);
		store.close();
	});

	it('creates the folder and keeps data across restarts', () => {
		const path = join(tempDir, 'nested', 'bot.sqlite');

		const first = openStore(path);
		first.save(deployment({ messageId: '900' }));
		first.close();

		const second = openStore(path);
		assert.equal(second.get(deployment())?.messageId, '900');
		second.close();
	});

	it('records when a row was first and last saved', () => {
		const path = join(tempDir, 'timestamps.sqlite');
		let clock = new Date('2026-12-05T09:00:00.000Z');
		const store = openStore(path, { now: () => clock });

		store.save(deployment());
		clock = new Date('2026-12-05T10:30:00.000Z');
		store.save(deployment({ state: 'approved' }));
		store.close();

		const db = new DatabaseSync(path);
		assert.deepEqual(
			{ ...db.prepare('SELECT created_at, updated_at FROM deployments').get() },
			{ created_at: '2026-12-05T09:00:00.000Z', updated_at: '2026-12-05T10:30:00.000Z' },
		);
		db.close();
	});

	it('accepts every state in DEPLOYMENT_STATES and refuses any other', () => {
		const store = openStore(':memory:');

		for (const [index, state] of DEPLOYMENT_STATES.entries()) {
			store.save(deployment({ environmentId: index, state }));
		}

		assert.throws(
			// @ts-expect-error The store's types already forbid this state, the database CHECK is the second guard.
			() => store.save(deployment({ environmentId: 99, state: 'paused' })),
			/CHECK constraint failed/,
		);
		store.close();
	});
});

function migrationsDir(files: Record<string, string>): URL {
	const dir = mkdtempSync(join(tempDir, 'migrations-'));

	for (const [name, sql] of Object.entries(files)) {
		writeFileSync(join(dir, name), sql);
	}

	return pathToFileURL(`${dir}/`);
}

function appliedNames(path: string): unknown[] {
	const db = new DatabaseSync(path);
	const names = db
		.prepare('SELECT name FROM migrations ORDER BY name')
		.all()
		.map((row) => row.name);
	db.close();
	return names;
}

describe('migrations', () => {
	const bundled = readMigrations();

	it('applies the bundled migrations once and records them', () => {
		const path = join(tempDir, 'bundled.sqlite');

		const first = openStore(path);
		assert.deepEqual(first.migrationsApplied, [
			'2026-12-04-22-00-00-create-deployments.sql',
			'2026-12-05-15-43-50-add-repo-to-deployments.sql',
		]);
		first.close();

		const second = openStore(path);
		assert.deepEqual(second.migrationsApplied, []);
		second.close();

		assert.deepEqual(appliedNames(path), [
			'2026-12-04-22-00-00-create-deployments.sql',
			'2026-12-05-15-43-50-add-repo-to-deployments.sql',
		]);
	});

	it('fills in the repo of deployments saved before the repo column existed', () => {
		const path = join(tempDir, 'backfill.sqlite');
		const [first] = bundled;
		assert.ok(first);

		// A database as the previous version of the bot left it: only the first migration applied.
		const db = new DatabaseSync(path);
		db.exec('CREATE TABLE migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
		db.exec(first.sql);
		db.prepare('INSERT INTO migrations (name, applied_at) VALUES (?, ?)').run(first.name, 't');
		db.prepare(
			`INSERT INTO deployments (run_id, run_attempt, environment_id, environment_name, requested_at, reviewers,
				run_title, run_url, sha, state, created_at, updated_at)
			VALUES (1, 1, 1, 'production', 't', '[]', 't',
				'https://github.com/evoactivity/discord-gh-deployment-bot-testing/actions/runs/1', 's', 'waiting', 't', 't')`,
		).run();
		db.close();

		const store = openStore(path);

		assert.deepEqual(store.migrationsApplied, ['2026-12-05-15-43-50-add-repo-to-deployments.sql']);
		assert.equal(
			store.get({ runId: 1, runAttempt: 1, environmentId: 1 })?.repo,
			'evoactivity/discord-gh-deployment-bot-testing',
		);
		store.close();
	});

	it('applies files in name order, which is the order they were written', () => {
		const dir = migrationsDir({
			'2026-01-02-00-00-00-add-column.sql': 'ALTER TABLE things ADD COLUMN size INTEGER;',
			'2026-01-01-00-00-00-create-things.sql': 'CREATE TABLE things (id INTEGER);',
			'notes.txt': 'not a migration',
		});

		assert.deepEqual(
			readMigrations(dir).map((migration) => migration.name),
			['2026-01-01-00-00-00-create-things.sql', '2026-01-02-00-00-00-add-column.sql'],
		);
	});

	it('only applies migrations added since the last start', () => {
		const path = join(tempDir, 'incremental.sqlite');
		const added = { name: '2026-12-05-00-00-00-add-things.sql', sql: 'CREATE TABLE things (id INTEGER);' };

		openStore(path, { migrations: bundled }).close();
		const store = openStore(path, { migrations: [...bundled, added] });

		assert.deepEqual(store.migrationsApplied, ['2026-12-05-00-00-00-add-things.sql']);
		store.close();
	});

	it('refuses a badly named migration file', () => {
		const dir = migrationsDir({ '001-create-things.sql': 'CREATE TABLE things (id INTEGER);' });

		assert.throws(() => readMigrations(dir), {
			name: 'MigrationError',
			message: 'Migration files must be named yyyy-MM-dd-HH-mm-ss-name.sql, these are not: 001-create-things.sql',
		});
	});

	it('refuses to open a database changed by a newer version of the bot', () => {
		const path = join(tempDir, 'newer.sqlite');
		const newer = { name: '2027-01-01-00-00-00-future.sql', sql: 'CREATE TABLE future (id INTEGER);' };

		openStore(path, { migrations: [...bundled, newer] }).close();

		assert.throws(() => openStore(path, { migrations: bundled }), {
			name: 'MigrationError',
			message: 'The database has migrations this version of the bot does not have: 2027-01-01-00-00-00-future.sql',
		});
	});

	it('rolls back a migration that fails part way and does not record it', () => {
		const path = join(tempDir, 'rollback.sqlite');
		const broken = {
			name: '2026-01-01-00-00-00-broken.sql',
			sql: 'CREATE TABLE half_done (id INTEGER); INSERT INTO missing_table VALUES (1);',
		};

		assert.throws(() => openStore(path, { migrations: [broken] }), /no such table: missing_table/);

		const db = new DatabaseSync(path);
		assert.deepEqual(
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
				.all()
				.map((row) => row.name),
			['migrations'],
		);
		db.close();
	});
});
