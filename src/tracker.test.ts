import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Review } from './github/deployments.ts';
import {
	decideOutcome,
	newDeployment,
	planActions,
	SUPERSEDED,
	type DeploymentState,
	type Observation,
	type TrackedDeployment,
} from './tracker.ts';

const jobUrl = 'https://github.com/o/r/actions/runs/11/job/21';

function tracked(overrides: Partial<TrackedDeployment> = {}): TrackedDeployment {
	return {
		runId: 11,
		runAttempt: 1,
		environmentId: 31,
		environmentName: 'production',
		branch: 'main',
		decisionComment: null,
		decidedBy: null,
		jobUrl: null,
		messageId: '900',
		repo: 'o/r',
		requestedAt: '2026-12-04T21:12:04Z',
		reviewers: ['evoactivity'],
		runConclusion: null,
		runTitle: 'Test deployment',
		runUrl: 'https://github.com/o/r/actions/runs/11',
		sha: 'a0cf331',
		state: 'waiting',
		triggeredBy: 'evoactivity',
		workflowName: 'Test deployment',
		...overrides,
	};
}

function observe(overrides: Partial<Observation> = {}): Observation {
	return {
		deploymentStates: ['waiting'],
		jobUrl,
		pending: false,
		review: undefined,
		run: { attempt: 1, status: 'waiting', conclusion: null },
		...overrides,
	};
}

const approvedReview: Review = {
	state: 'approved',
	reviewer: 'evoactivity',
	comment: 'another comment',
	environmentIds: [31],
};

const rejectedReview: Review = {
	state: 'rejected',
	reviewer: 'evoactivity',
	comment: 'comment test',
	environmentIds: [31],
};

const completed = (conclusion: string) => ({ attempt: 1, status: 'completed', conclusion });

describe('newDeployment', () => {
	it('starts tracking a pending review as waiting, with no message yet', () => {
		const deployment = newDeployment(
			{ owner: 'emberjs', name: 'ember.js' },
			{
				id: 11,
				attempt: 2,
				branch: 'main',
				conclusion: null,
				createdAt: '2026-12-04T21:12:04Z',
				sha: 'a0cf331',
				status: 'waiting',
				title: 'Release 6.1',
				triggeredBy: 'rerunner',
				url: 'https://github.com/o/r/actions/runs/11',
				workflowName: 'Deploy',
			},
			{ environmentId: 31, environmentName: 'deploy', reviewers: ['evoactivity', 'release-team'] },
		);

		assert.deepEqual(deployment, {
			runId: 11,
			runAttempt: 2,
			environmentId: 31,
			environmentName: 'deploy',
			branch: 'main',
			decisionComment: null,
			decidedBy: null,
			jobUrl: null,
			messageId: null,
			repo: 'emberjs/ember.js',
			requestedAt: '2026-12-04T21:12:04Z',
			reviewers: ['evoactivity', 'release-team'],
			runConclusion: null,
			runTitle: 'Release 6.1',
			runUrl: 'https://github.com/o/r/actions/runs/11',
			sha: 'a0cf331',
			state: 'waiting',
			triggeredBy: 'rerunner',
			workflowName: 'Deploy',
		});
	});
});

describe('decideOutcome', () => {
	it('stays waiting while the environment is still pending', () => {
		assert.equal(decideOutcome(tracked(), observe({ pending: true })).state, 'waiting');
	});

	it('reports a deploy that was approved and succeeded', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({
				deploymentStates: ['success', 'in_progress', 'queued', 'queued', 'waiting'],
				review: approvedReview,
				run: completed('success'),
			}),
		);

		assert.deepEqual(outcome, {
			state: 'succeeded',
			decidedBy: 'evoactivity',
			decisionComment: 'another comment',
			jobUrl,
			runConclusion: 'success',
		});
	});

	it('reports a deploy that was approved and then failed', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({
				deploymentStates: ['failure', 'in_progress', 'queued', 'queued', 'waiting'],
				review: approvedReview,
				run: completed('failure'),
			}),
		);

		assert.equal(outcome.state, 'failed');
		assert.equal(outcome.decidedBy, 'evoactivity');
	});

	it('reports a rejection with the reviewer and comment', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({ deploymentStates: ['failure', 'waiting'], review: rejectedReview, run: completed('failure') }),
		);

		assert.deepEqual(outcome, {
			state: 'rejected',
			decidedBy: 'evoactivity',
			decisionComment: 'comment test',
			jobUrl,
			runConclusion: 'failure',
		});
	});

	it('reports a run cancelled while waiting as expired', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({ deploymentStates: ['error', 'waiting'], run: completed('cancelled') }),
		);

		assert.deepEqual(outcome, {
			state: 'expired',
			decidedBy: null,
			decisionComment: null,
			jobUrl,
			runConclusion: 'cancelled',
		});
	});

	it('reports a failure with no rejection on record as expired, not rejected', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({ deploymentStates: ['failure', 'waiting'], run: completed('failure') }),
		);

		assert.equal(outcome.state, 'expired');
	});

	it('does not name the reviewer of a review that does not match the outcome', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({
				deploymentStates: ['success', 'in_progress', 'waiting'],
				review: rejectedReview,
				run: completed('success'),
			}),
		);

		assert.equal(outcome.state, 'succeeded');
		assert.equal(outcome.decidedBy, null);
	});

	it('reports an approved deploy that is still running', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({
				deploymentStates: ['in_progress', 'queued', 'waiting'],
				review: approvedReview,
				run: { attempt: 1, status: 'in_progress', conclusion: null },
			}),
		);

		assert.equal(outcome.state, 'approved');
		assert.equal(outcome.decidedBy, 'evoactivity');
	});

	it('reports an approval before the deploy job is queued', () => {
		const outcome = decideOutcome(
			tracked(),
			observe({ review: approvedReview, run: { attempt: 1, status: 'in_progress', conclusion: null } }),
		);

		assert.equal(outcome.state, 'approved');
	});

	it('reports a deploy cancelled after approval as cancelled', () => {
		const outcome = decideOutcome(
			tracked({ state: 'approved' }),
			observe({ deploymentStates: ['error', 'in_progress', 'queued', 'waiting'], run: completed('cancelled') }),
		);

		assert.equal(outcome.state, 'cancelled');
	});

	it('reports an approved run cancelled before its deploy job started as cancelled', () => {
		const outcome = decideOutcome(tracked(), observe({ review: approvedReview, run: completed('cancelled') }));

		assert.equal(outcome.state, 'cancelled');
	});

	it('treats a successful deployment later marked inactive as succeeded', () => {
		const outcome = decideOutcome(
			tracked({ state: 'approved' }),
			observe({ deploymentStates: ['inactive', 'success', 'in_progress', 'waiting'], run: completed('success') }),
		);

		assert.equal(outcome.state, 'succeeded');
	});

	it('uses the run conclusion when the run finished but the deployment status lags behind', () => {
		const outcome = decideOutcome(
			tracked({ state: 'approved' }),
			observe({ deploymentStates: ['in_progress', 'queued', 'waiting'], run: completed('success') }),
		);

		assert.equal(outcome.state, 'succeeded');
	});

	it('stays waiting during the moment between leaving the pending list and recording a decision', () => {
		const outcome = decideOutcome(tracked(), observe({ run: { attempt: 1, status: 'in_progress', conclusion: null } }));

		assert.equal(outcome.state, 'waiting');
	});

	it('keeps the last known job link when GitHub returns none', () => {
		const outcome = decideOutcome(tracked({ jobUrl }), observe({ jobUrl: null, pending: true }));

		assert.equal(outcome.jobUrl, jobUrl);
	});

	describe('when a re-run replaced the tracked attempt', () => {
		const rerun = { attempt: 2, status: 'waiting', conclusion: null };

		it('expires a waiting attempt as superseded', () => {
			const outcome = decideOutcome(tracked(), observe({ pending: true, run: rerun }));

			assert.equal(outcome.state, 'expired');
			assert.equal(outcome.runConclusion, SUPERSEDED);
		});

		it('cancels an approved attempt as superseded, keeping its reviewer', () => {
			const outcome = decideOutcome(
				tracked({ state: 'approved', decidedBy: 'evoactivity', decisionComment: 'ok' }),
				observe({ run: rerun }),
			);

			assert.deepEqual(outcome, {
				state: 'cancelled',
				runConclusion: SUPERSEDED,
				decidedBy: 'evoactivity',
				decisionComment: 'ok',
				jobUrl,
			});
		});
	});
});

function withState(state: DeploymentState, overrides: Partial<TrackedDeployment> = {}) {
	return tracked({ state, ...overrides });
}

describe('planActions', () => {
	it('posts a newly found waiting deployment', () => {
		assert.deepEqual(planActions(undefined, withState('waiting', { messageId: null })), [{ kind: 'post' }]);
	});

	it('does nothing for a newly found deployment that is no longer waiting', () => {
		assert.deepEqual(planActions(undefined, withState('expired')), []);
	});

	it('does nothing when the state has not changed', () => {
		assert.deepEqual(planActions(withState('waiting'), withState('waiting')), []);
	});

	it('edits the message, without a new one, when a deployment is approved', () => {
		assert.deepEqual(planActions(withState('waiting'), withState('approved')), [{ kind: 'edit' }]);
	});

	for (const state of ['succeeded', 'failed', 'rejected', 'expired', 'cancelled'] as const) {
		it(`edits the message and announces when a deployment is ${state}`, () => {
			assert.deepEqual(planActions(withState('approved'), withState(state)), [{ kind: 'edit' }, { kind: 'announce' }]);
		});
	}

	it('retries the first post on the next poll when it failed', () => {
		assert.deepEqual(
			planActions(withState('waiting', { messageId: null }), withState('waiting', { messageId: null })),
			[{ kind: 'post' }],
		);
	});

	it('posts instead of editing when the first post never succeeded', () => {
		assert.deepEqual(
			planActions(withState('waiting', { messageId: null }), withState('expired', { messageId: null })),
			[{ kind: 'post' }, { kind: 'announce' }],
		);
	});
});
