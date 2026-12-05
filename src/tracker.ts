import type { GitHubRepo } from './config.ts';
import type { PendingReview, Review, WorkflowRun } from './github/deployments.ts';

export const DEPLOYMENT_STATES = [
	'waiting',
	'approved',
	'succeeded',
	'failed',
	'rejected',
	'expired',
	'cancelled',
] as const;

export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];

/** States that never change again. The bot stops polling a deployment once it reaches one. */
export const FINAL_STATES: ReadonlySet<DeploymentState> = new Set([
	'succeeded',
	'failed',
	'rejected',
	'expired',
	'cancelled',
]);

/** Used as `runConclusion` when a re-run replaced the attempt before the bot saw how it ended. */
export const SUPERSEDED = 'superseded';

export type DeploymentKey = {
	environmentId: number;
	runAttempt: number;
	runId: number;
};

export type TrackedDeployment = DeploymentKey & {
	branch: string | null;
	/** Comment the reviewer left when approving or rejecting. */
	decisionComment: string | null;
	/** Login of whoever approved or rejected. */
	decidedBy: string | null;
	environmentName: string;
	jobUrl: string | null;
	/** Discord ID of the first message posted about this deployment. */
	messageId: string | null;
	/** The repository the run belongs to, as owner/repo. */
	repo: string;
	/** When the run was created, used to show how long it has been waiting. */
	requestedAt: string;
	reviewers: string[];
	runConclusion: string | null;
	runTitle: string;
	runUrl: string;
	sha: string;
	state: DeploymentState;
	triggeredBy: string | null;
	workflowName: string | null;
};

/** What GitHub reports about a tracked deployment during one poll. */
export type Observation = {
	/** Deployment statuses for this run and environment, newest first. Empty if GitHub has none. */
	deploymentStates: string[];
	jobUrl: string | null;
	/** True while the environment is still waiting for a reviewer. */
	pending: boolean;
	/** The newest review that covers this environment, if any. */
	review: Review | undefined;
	run: Pick<WorkflowRun, 'attempt' | 'conclusion' | 'status'>;
};

export type Outcome = Pick<TrackedDeployment, 'decidedBy' | 'decisionComment' | 'jobUrl' | 'runConclusion' | 'state'>;

export type Action = { kind: 'announce' } | { kind: 'edit' } | { kind: 'post' };

/** States that also get a new message, so the channel is notified instead of only seeing an edit. */
const ANNOUNCED_STATES: ReadonlySet<DeploymentState> = new Set([
	'succeeded',
	'failed',
	'rejected',
	'expired',
	'cancelled',
]);

// A deployment only reaches these statuses after it has been allowed to run.
const STATES_AFTER_APPROVAL = new Set(['queued', 'in_progress', 'success']);

export function deploymentKeyText({ runId, runAttempt, environmentId }: DeploymentKey): string {
	return `${runId}/${runAttempt}/${environmentId}`;
}

export function repoText({ owner, name }: GitHubRepo): string {
	return `${owner}/${name}`;
}

export function newDeployment(repo: GitHubRepo, run: WorkflowRun, pending: PendingReview): TrackedDeployment {
	return {
		runId: run.id,
		runAttempt: run.attempt,
		environmentId: pending.environmentId,
		environmentName: pending.environmentName,
		branch: run.branch,
		decisionComment: null,
		decidedBy: null,
		jobUrl: null,
		messageId: null,
		repo: repoText(repo),
		requestedAt: run.createdAt,
		reviewers: pending.reviewers,
		runConclusion: null,
		runTitle: run.title,
		runUrl: run.url,
		sha: run.sha,
		state: 'waiting',
		triggeredBy: run.triggeredBy,
		workflowName: run.workflowName,
	};
}

function reviewFields(review: Review | undefined, state: Review['state']) {
	if (review?.state !== state) {
		return { decidedBy: null, decisionComment: null };
	}

	return { decidedBy: review.reviewer, decisionComment: review.comment };
}

/**
 * Works out a deployment's state from one poll's observation.
 *
 * The deployment status history decides the outcome, because GitHub reports a rejection and a failed deploy
 * with the same run conclusion. Reviews only name the reviewer, with one exception noted below.
 */
export function decideOutcome(current: TrackedDeployment, observation: Observation): Outcome {
	const { deploymentStates, pending, review, run } = observation;
	const jobUrl = observation.jobUrl ?? current.jobUrl;
	const runFinished = run.status === 'completed';

	if (run.attempt > current.runAttempt) {
		return {
			state: current.state === 'approved' ? 'cancelled' : 'expired',
			runConclusion: SUPERSEDED,
			decidedBy: current.decidedBy,
			decisionComment: current.decisionComment,
			jobUrl,
		};
	}

	if (pending) {
		return { state: 'waiting', runConclusion: null, decidedBy: null, decisionComment: null, jobUrl };
	}

	const [latest] = deploymentStates;
	const ranAfterApproval = deploymentStates.some((state) => STATES_AFTER_APPROVAL.has(state));
	const approval = { ...reviewFields(review, 'approved'), jobUrl, runConclusion: run.conclusion };

	if (ranAfterApproval) {
		// A newer deployment to the same environment marks older successful ones as inactive.
		if (latest === 'success' || (latest === 'inactive' && deploymentStates.includes('success'))) {
			return { ...approval, state: 'succeeded' };
		}

		if (latest === 'failure' || latest === 'error' || runFinished) {
			if (run.conclusion === 'cancelled') {
				return { ...approval, state: 'cancelled' };
			}

			return { ...approval, state: run.conclusion === 'success' ? 'succeeded' : 'failed' };
		}

		return { ...approval, state: 'approved' };
	}

	// A rejection ends the deployment with `failure` before it ever runs. Requiring the matching review
	// keeps a deployment that GitHub failed for another reason from being reported as rejected.
	if (review?.state === 'rejected' && (latest === 'failure' || runFinished)) {
		return { ...reviewFields(review, 'rejected'), state: 'rejected', jobUrl, runConclusion: run.conclusion };
	}

	// Approved, but the deploy job has not been queued yet. This is the one place a review decides the state.
	if (review?.state === 'approved') {
		return { ...approval, state: runFinished ? 'cancelled' : 'approved' };
	}

	if (runFinished || latest === 'error' || latest === 'failure') {
		return { state: 'expired', runConclusion: run.conclusion, decidedBy: null, decisionComment: null, jobUrl };
	}

	// No longer pending and not yet finished, which GitHub reports briefly while a run changes state.
	return { state: 'waiting', runConclusion: null, decidedBy: null, decisionComment: null, jobUrl };
}

export function planActions(previous: TrackedDeployment | undefined, next: TrackedDeployment): Action[] {
	if (previous === undefined) {
		return next.state === 'waiting' ? [{ kind: 'post' }] : [];
	}

	// The first post failed on an earlier poll, so there is no message to edit yet.
	const update: Action = previous.messageId === null ? { kind: 'post' } : { kind: 'edit' };

	if (previous.state === next.state) {
		return previous.messageId === null ? [update] : [];
	}

	return ANNOUNCED_STATES.has(next.state) ? [update, { kind: 'announce' }] : [update];
}
