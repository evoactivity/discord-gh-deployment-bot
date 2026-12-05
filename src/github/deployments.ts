import { z } from 'zod';
import type { GitHubRepo } from '../config.ts';
import type { GitHubClient } from './client.ts';

const userSchema = z.object({ login: z.string() });

const runSchema = z.object({
	id: z.number(),
	run_attempt: z.number(),
	name: z.string().nullable(),
	display_title: z.string(),
	html_url: z.string(),
	head_branch: z.string().nullable(),
	head_sha: z.string(),
	status: z.string().nullable(),
	conclusion: z.string().nullable(),
	created_at: z.string(),
	actor: userSchema.nullable(),
	triggering_actor: userSchema.nullable(),
});

const runsSchema = z.object({ workflow_runs: z.array(runSchema) });

const pendingSchema = z.array(
	z.object({
		environment: z.object({ id: z.number(), name: z.string() }),
		reviewers: z.array(
			z.object({
				type: z.string(),
				reviewer: z.object({ login: z.string().optional(), slug: z.string().optional() }),
			}),
		),
	}),
);

const reviewsSchema = z.array(
	z.object({
		state: z.enum(['approved', 'rejected']),
		comment: z.string().nullable(),
		user: userSchema,
		environments: z.array(z.object({ id: z.number() })),
	}),
);

const deploymentsSchema = z.array(z.object({ id: z.number() }));

const deploymentStatusesSchema = z.array(
	z.object({
		state: z.string(),
		log_url: z.string().nullable().default(null),
	}),
);

export type WorkflowRun = {
	attempt: number;
	branch: string | null;
	conclusion: string | null;
	createdAt: string;
	id: number;
	/** Who started this attempt. For a re-run this is the person who re-ran it. */
	triggeredBy: string | null;
	sha: string;
	status: string | null;
	title: string;
	url: string;
	workflowName: string | null;
};

export type PendingReview = {
	environmentId: number;
	environmentName: string;
	/** User logins and team slugs that can approve. */
	reviewers: string[];
};

export type Review = {
	comment: string | null;
	environmentIds: number[];
	reviewer: string;
	state: 'approved' | 'rejected';
};

export type Deployment = {
	id: number;
	/** Link to the job that deploys to this environment. */
	jobUrl: string | null;
	/** Every status GitHub recorded, newest first, such as `success`, `in_progress`, `waiting`. */
	states: string[];
};

function toWorkflowRun(run: z.output<typeof runSchema>): WorkflowRun {
	return {
		attempt: run.run_attempt,
		branch: run.head_branch,
		conclusion: run.conclusion,
		createdAt: run.created_at,
		id: run.id,
		triggeredBy: run.triggering_actor?.login ?? run.actor?.login ?? null,
		sha: run.head_sha,
		status: run.status,
		title: run.display_title,
		url: run.html_url,
		workflowName: run.name,
	};
}

function repoPath(repo: GitHubRepo): string {
	return `repos/${repo.owner}/${repo.name}`;
}

/** Runs that are paused on an environment protection rule. */
export async function listWaitingRuns(github: GitHubClient, repo: GitHubRepo): Promise<WorkflowRun[]> {
	const { workflow_runs } = await github.get(`${repoPath(repo)}/actions/runs`, runsSchema, {
		status: 'waiting',
		per_page: 100,
	});

	return workflow_runs.map(toWorkflowRun);
}

export async function getRun(github: GitHubClient, repo: GitHubRepo, runId: number): Promise<WorkflowRun> {
	return toWorkflowRun(await github.get(`${repoPath(repo)}/actions/runs/${runId}`, runSchema));
}

/**
 * Environments in the run that are waiting for a person to review them.
 * Environments held only by a wait timer have no reviewers and are left out.
 */
export async function listPendingReviews(
	github: GitHubClient,
	repo: GitHubRepo,
	runId: number,
): Promise<PendingReview[]> {
	const pending = await github.get(`${repoPath(repo)}/actions/runs/${runId}/pending_deployments`, pendingSchema);

	return pending
		.filter((item) => item.reviewers.length > 0)
		.map((item) => ({
			environmentId: item.environment.id,
			environmentName: item.environment.name,
			reviewers: item.reviewers.flatMap(({ reviewer }) => reviewer.login ?? reviewer.slug ?? []),
		}));
}

/**
 * Approve and reject decisions made on the run. GitHub does not say which attempt a review belongs to,
 * so these are only used to name the reviewer, not to decide the outcome.
 */
export async function listReviews(github: GitHubClient, repo: GitHubRepo, runId: number): Promise<Review[]> {
	const reviews = await github.get(`${repoPath(repo)}/actions/runs/${runId}/approvals`, reviewsSchema);

	return reviews.map((review) => ({
		comment: review.comment === '' ? null : review.comment,
		environmentIds: review.environments.map((environment) => environment.id),
		reviewer: review.user.login,
		state: review.state,
	}));
}

/**
 * Finds the newest deployment that `runId` created for `environmentName`.
 * GitHub creates one deployment per run attempt and environment, and its statuses link back to the run.
 */
export async function findDeployment(
	github: GitHubClient,
	repo: GitHubRepo,
	{ environmentName, runId, sha }: { environmentName: string; runId: number; sha: string },
): Promise<Deployment | undefined> {
	const deployments = await github.get(`${repoPath(repo)}/deployments`, deploymentsSchema, {
		sha,
		environment: environmentName,
		per_page: 10,
	});

	const runMarker = `/actions/runs/${runId}/`;

	// Deployments come back newest first, so the first match is the latest attempt.
	for (const deployment of deployments) {
		const statuses = await github.get(
			`${repoPath(repo)}/deployments/${deployment.id}/statuses`,
			deploymentStatusesSchema,
			{ per_page: 100 },
		);

		const jobUrl = statuses.find((status) => status.log_url?.includes(runMarker))?.log_url;

		if (jobUrl) {
			return { id: deployment.id, jobUrl, states: statuses.map((status) => status.state) };
		}
	}

	return undefined;
}
