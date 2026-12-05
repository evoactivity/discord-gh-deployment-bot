-- One row per run attempt and environment that waited for a reviewer.
-- The state list must match DEPLOYMENT_STATES in src/tracker.ts. store.test.ts checks this.
CREATE TABLE deployments (
	run_id INTEGER NOT NULL,
	run_attempt INTEGER NOT NULL,
	environment_id INTEGER NOT NULL,
	environment_name TEXT NOT NULL,
	branch TEXT,
	decision_comment TEXT,
	decided_by TEXT,
	job_url TEXT,
	message_id TEXT,
	requested_at TEXT NOT NULL,
	reviewers TEXT NOT NULL,
	run_conclusion TEXT,
	run_title TEXT NOT NULL,
	run_url TEXT NOT NULL,
	sha TEXT NOT NULL,
	state TEXT NOT NULL CHECK (
		state IN ('waiting', 'approved', 'succeeded', 'failed', 'rejected', 'expired', 'cancelled')
	),
	triggered_by TEXT,
	workflow_name TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (run_id, run_attempt, environment_id)
);
