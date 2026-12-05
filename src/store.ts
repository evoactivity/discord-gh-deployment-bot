import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DEPLOYMENT_STATES, type DeploymentKey, type TrackedDeployment } from './tracker.ts';

export const MIGRATIONS_DIR = new URL('migrations/', import.meta.url);

/** `yyyy-MM-dd-HH-mm-ss-name.sql`, so sorting by name applies migrations in the order they were written. */
export const MIGRATION_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[a-z\d]+(?:-[a-z\d]+)*\.sql$/;

export type Migration = {
	name: string;
	sql: string;
};

export class MigrationError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = 'MigrationError';
	}
}

/** Reads every `.sql` file in `dir`, sorted by name. A badly named file is an error, not silently skipped. */
export function readMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
	const files = readdirSync(dir)
		.filter((name) => name.endsWith('.sql'))
		.toSorted();

	const badNames = files.filter((name) => !MIGRATION_FILE_PATTERN.test(name));

	if (badNames.length > 0) {
		throw new MigrationError(
			`Migration files must be named yyyy-MM-dd-HH-mm-ss-name.sql, these are not: ${badNames.join(', ')}`,
		);
	}

	return files.map((name) => ({ name, sql: readFileSync(new URL(name, dir), 'utf8') }));
}

const rowSchema = z
	.object({
		run_id: z.number(),
		run_attempt: z.number(),
		environment_id: z.number(),
		environment_name: z.string(),
		branch: z.string().nullable(),
		decision_comment: z.string().nullable(),
		decided_by: z.string().nullable(),
		job_url: z.string().nullable(),
		message_id: z.string().nullable(),
		repo: z.string(),
		requested_at: z.string(),
		reviewers: z
			.string()
			.transform((text): unknown => JSON.parse(text))
			.pipe(z.array(z.string())),
		run_conclusion: z.string().nullable(),
		run_title: z.string(),
		run_url: z.string(),
		sha: z.string(),
		state: z.enum(DEPLOYMENT_STATES),
		triggered_by: z.string().nullable(),
		workflow_name: z.string().nullable(),
	})
	.transform((row): TrackedDeployment => ({
		runId: row.run_id,
		runAttempt: row.run_attempt,
		environmentId: row.environment_id,
		environmentName: row.environment_name,
		branch: row.branch,
		decisionComment: row.decision_comment,
		decidedBy: row.decided_by,
		jobUrl: row.job_url,
		messageId: row.message_id,
		repo: row.repo,
		requestedAt: row.requested_at,
		reviewers: row.reviewers,
		runConclusion: row.run_conclusion,
		runTitle: row.run_title,
		runUrl: row.run_url,
		sha: row.sha,
		state: row.state,
		triggeredBy: row.triggered_by,
		workflowName: row.workflow_name,
	}));

const appliedMigrationSchema = z.object({ name: z.string() });

const openCountSchema = z.object({ repo: z.string(), count: z.number() });

export type Store = {
	close(): void;
	get(key: DeploymentKey): TrackedDeployment | undefined;
	/** Deployments from `repo` (owner/repo) that can still change, oldest first. */
	listOpen(repo: string): TrackedDeployment[];
	/** Names of the migrations this call to `openStore` applied, in order. Empty when the database was up to date. */
	migrationsApplied: string[];
	/** Open deployments from repositories other than `repo`, counted by repository. */
	openElsewhere(repo: string): { count: number; repo: string }[];
	/** Inserts the deployment, or replaces the stored copy with the same key. */
	save(deployment: TrackedDeployment): void;
};

export type StoreOptions = {
	migrations?: Migration[];
	now?(): Date;
};

function migrate(db: DatabaseSync, migrations: Migration[], now: () => Date): string[] {
	db.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');

	const applied = new Set(
		db
			.prepare('SELECT name FROM migrations')
			.all()
			.map((row) => appliedMigrationSchema.parse(row).name),
	);
	const known = new Set(migrations.map((migration) => migration.name));
	const unknown = [...applied].filter((name) => !known.has(name));

	// An older version of the bot must not run against a database that a newer version changed.
	if (unknown.length > 0) {
		throw new MigrationError(
			`The database has migrations this version of the bot does not have: ${unknown.join(', ')}`,
		);
	}

	const record = db.prepare('INSERT INTO migrations (name, applied_at) VALUES ($name, $appliedAt)');
	const newlyApplied: string[] = [];

	for (const migration of migrations) {
		if (applied.has(migration.name)) {
			continue;
		}

		db.exec('BEGIN');

		try {
			db.exec(migration.sql);
			record.run({ name: migration.name, appliedAt: now().toISOString() });
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}

		newlyApplied.push(migration.name);
	}

	return newlyApplied;
}

/** Opens the SQLite file at `path`, creating it and its folder if needed. Pass `:memory:` for a throwaway store. */
export function openStore(path: string, options?: StoreOptions): Store {
	const now = options?.now ?? (() => new Date());

	if (path !== ':memory:') {
		mkdirSync(dirname(path), { recursive: true });
	}

	const db = new DatabaseSync(path, { timeout: 5_000 });
	db.exec('PRAGMA journal_mode = WAL');

	let migrationsApplied: string[];

	try {
		migrationsApplied = migrate(db, options?.migrations ?? readMigrations(), now);
	} catch (error) {
		db.close();
		throw error;
	}

	const keyWhere = 'run_id = $runId AND run_attempt = $runAttempt AND environment_id = $environmentId';
	const selectOne = db.prepare(`SELECT * FROM deployments WHERE ${keyWhere}`);
	const openStates = "state IN ('waiting', 'approved')";
	const selectOpen = db.prepare(
		`SELECT * FROM deployments WHERE repo = $repo AND ${openStates} ORDER BY requested_at, run_id, environment_id`,
	);
	const countOpenElsewhere = db.prepare(
		`SELECT repo, count(*) AS count FROM deployments WHERE repo != $repo AND ${openStates} GROUP BY repo ORDER BY repo`,
	);
	const upsert = db.prepare(`
		INSERT INTO deployments (
			run_id, run_attempt, environment_id, environment_name, branch, decision_comment, decided_by, job_url,
			message_id, repo, requested_at, reviewers, run_conclusion, run_title, run_url, sha, state, triggered_by,
			workflow_name, created_at, updated_at
		) VALUES (
			$runId, $runAttempt, $environmentId, $environmentName, $branch, $decisionComment, $decidedBy, $jobUrl,
			$messageId, $repo, $requestedAt, $reviewers, $runConclusion, $runTitle, $runUrl, $sha, $state, $triggeredBy,
			$workflowName, $savedAt, $savedAt
		)
		-- created_at is left out on purpose, so it keeps the time the bot first saw the deployment.
		ON CONFLICT (run_id, run_attempt, environment_id) DO UPDATE SET
			environment_name = excluded.environment_name,
			branch = excluded.branch,
			decision_comment = excluded.decision_comment,
			decided_by = excluded.decided_by,
			job_url = excluded.job_url,
			message_id = excluded.message_id,
			repo = excluded.repo,
			requested_at = excluded.requested_at,
			reviewers = excluded.reviewers,
			run_conclusion = excluded.run_conclusion,
			run_title = excluded.run_title,
			run_url = excluded.run_url,
			sha = excluded.sha,
			state = excluded.state,
			triggered_by = excluded.triggered_by,
			workflow_name = excluded.workflow_name,
			updated_at = excluded.updated_at
	`);

	return {
		close: () => db.close(),
		get({ runId, runAttempt, environmentId }) {
			const row = selectOne.get({ runId, runAttempt, environmentId });
			return row === undefined ? undefined : rowSchema.parse(row);
		},
		listOpen: (repo) => selectOpen.all({ repo }).map((row) => rowSchema.parse(row)),
		migrationsApplied,
		openElsewhere: (repo) => countOpenElsewhere.all({ repo }).map((row) => openCountSchema.parse(row)),
		save(deployment) {
			upsert.run({
				...deployment,
				reviewers: JSON.stringify(deployment.reviewers),
				savedAt: now().toISOString(),
			});
		},
	};
}
