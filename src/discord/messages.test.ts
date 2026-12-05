import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { APIEmbedField } from 'discord.js';
import { SUPERSEDED, type TrackedDeployment } from '../tracker.ts';
import { announcementMessage, statusMessage } from './messages.ts';

const repo = { owner: 'emberjs', name: 'ember.js' };
const runUrl = 'https://github.com/emberjs/ember.js/actions/runs/11';
const jobUrl = `${runUrl}/job/21`;
// 2026-12-04T21:12:04Z and 30 days later, as Unix seconds.
const requestedSeconds = 1_796_418_724;
const expiresSeconds = requestedSeconds + 30 * 24 * 60 * 60;

function deployment(overrides: Partial<TrackedDeployment> = {}): TrackedDeployment {
	return {
		runId: 11,
		runAttempt: 1,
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
		runTitle: 'Release 6.1.0',
		runUrl,
		sha: 'a0cf331377007208015ea297c220742b25296601',
		state: 'waiting',
		triggeredBy: 'kategengler',
		workflowName: 'Publish',
		...overrides,
	};
}

function fields(message: ReturnType<typeof statusMessage>): Record<string, string> {
	const [embed] = message.embeds;
	assert.ok(embed?.fields);
	return Object.fromEntries(embed.fields.map((item: APIEmbedField) => [item.name, item.value]));
}

describe('statusMessage', () => {
	it('describes a deployment waiting for approval', () => {
		assert.deepEqual(statusMessage(deployment(), repo), {
			content: '🔔 Deployment to **deploy** in **emberjs/ember.js** is waiting for approval.',
			embeds: [
				{
					title: 'Waiting for approval: deploy',
					url: runUrl,
					description: '**Release 6.1.0** (Publish)',
					color: 0xf1_c4_0f,
					fields: [
						{ name: 'Repository', value: '[emberjs/ember.js](https://github.com/emberjs/ember.js)', inline: true },
						{ name: 'Environment', value: 'deploy', inline: true },
						{
							name: 'Commit',
							value:
								'main at [a0cf331](https://github.com/emberjs/ember.js/commit/a0cf331377007208015ea297c220742b25296601)',
							inline: true,
						},
						{ name: 'Started by', value: '[kategengler](https://github.com/kategengler)', inline: true },
						{ name: 'Requested', value: `<t:${requestedSeconds}:R>`, inline: true },
						{
							name: 'Expires',
							value: `<t:${expiresSeconds}:R> (about 30 days after the run started)`,
							inline: true,
						},
						{ name: 'Reviewers', value: 'evoactivity, release-team', inline: false },
					],
					footer: { text: 'Run 11, attempt 1' },
				},
			],
		});
	});

	it('drops the expiry and reviewers once a decision is made, and names the reviewer', () => {
		const message = statusMessage(
			deployment({ state: 'approved', decidedBy: 'evoactivity', decisionComment: 'ship it', jobUrl }),
			repo,
		);

		assert.equal(
			message.content,
			'🚀 Deployment to **deploy** in **emberjs/ember.js** was approved by **evoactivity** and is running.',
		);
		assert.equal(message.embeds[0]?.title, 'Approved, deploying: deploy');

		const values = fields(message);
		assert.equal(values.Expires, undefined);
		assert.equal(values.Reviewers, undefined);
		assert.equal(values['Approved by'], '[evoactivity](https://github.com/evoactivity)');
		assert.equal(values.Comment, 'ship it');
		assert.equal(values.Job, `[View the deploy job](${jobUrl})`);
	});

	it('labels the reviewer of a rejection', () => {
		const message = statusMessage(
			deployment({ state: 'rejected', decidedBy: 'evoactivity', decisionComment: 'not today' }),
			repo,
		);

		assert.equal(
			message.content,
			'🚫 Deployment to **deploy** in **emberjs/ember.js** was rejected by **evoactivity**.',
		);
		assert.equal(fields(message)['Rejected by'], '[evoactivity](https://github.com/evoactivity)');
	});

	it('gives the run conclusion for an expired deployment', () => {
		const message = statusMessage(deployment({ state: 'expired', runConclusion: 'cancelled' }), repo);

		assert.equal(message.content, '💤 Deployment to **deploy** in **emberjs/ember.js** expired without a review.');
		assert.equal(fields(message)['Run conclusion'], 'cancelled');
	});

	it('explains an attempt replaced by a re-run', () => {
		assert.equal(
			statusMessage(deployment({ state: 'expired', runConclusion: SUPERSEDED }), repo).content,
			'💤 Deployment to **deploy** in **emberjs/ember.js** was replaced by a re-run before anyone reviewed it.',
		);
		assert.equal(
			statusMessage(deployment({ state: 'cancelled', runConclusion: SUPERSEDED }), repo).content,
			'⏹️ Deployment to **deploy** in **emberjs/ember.js** was replaced by a re-run.',
		);
	});

	it('uses a distinct title for every state', () => {
		const titles = (['waiting', 'approved', 'succeeded', 'failed', 'rejected', 'expired', 'cancelled'] as const).map(
			(state) => statusMessage(deployment({ state }), repo).embeds[0]?.title,
		);

		assert.deepEqual(titles, [
			'Waiting for approval: deploy',
			'Approved, deploying: deploy',
			'Deployed: deploy',
			'Deploy failed: deploy',
			'Rejected: deploy',
			'Expired: deploy',
			'Cancelled: deploy',
		]);
	});

	it('escapes markdown, links and mention syntax in text from GitHub', () => {
		const message = statusMessage(
			deployment({
				runTitle: '[click](https://evil.example) *now* <@&123>',
				branch: 'feat/_x_',
				decisionComment: '`rm -rf`',
				state: 'rejected',
				decidedBy: 'evoactivity',
			}),
			repo,
		);

		assert.equal(
			message.embeds[0]?.description,
			String.raw`**\[click\](https://evil.example) \*now\* \<@&123>** (Publish)`,
		);
		assert.match(fields(message).Commit ?? '', /^feat\/\\_x\\_ at /);
		assert.equal(fields(message).Comment, String.raw`\`rm -rf\``);
	});

	it('leaves out the branch and starter when GitHub has none', () => {
		const values = fields(statusMessage(deployment({ branch: null, triggeredBy: null }), repo));

		assert.match(values.Commit ?? '', /^\[a0cf331\]/);
		assert.equal(values['Started by'], undefined);
	});

	it('keeps long text inside Discord limits', () => {
		const message = statusMessage(
			deployment({
				environmentName: 'e'.repeat(300),
				state: 'rejected',
				decidedBy: 'evoactivity',
				decisionComment: 'c'.repeat(2_000),
			}),
			repo,
		);

		assert.equal(message.embeds[0]?.title?.length, 256);
		assert.equal(fields(message).Comment?.length, 1_024);
	});
});

describe('announcementMessage', () => {
	const statusUrl = 'https://discord.com/channels/1/2/900';

	it('announces a final state and links back to the status message', () => {
		assert.deepEqual(announcementMessage(deployment({ state: 'succeeded', jobUrl }), repo, statusUrl), {
			content: '✅ Deployment to **deploy** in **emberjs/ember.js** succeeded.',
			embeds: [
				{
					title: 'Deployed: deploy',
					url: runUrl,
					description: `**Release 6.1.0** (Publish)\n[View the run](${runUrl}) · [Original message](${statusUrl})`,
					color: 0x2e_cc_71,
				},
			],
		});
	});

	it('quotes the reviewer comment on every line', () => {
		const message = announcementMessage(
			deployment({ state: 'rejected', decidedBy: 'evoactivity', decisionComment: 'not today\nwait for 6.2' }),
			repo,
			statusUrl,
		);

		assert.match(message.embeds[0]?.description ?? '', /\n> not today\n> wait for 6\.2\n/);
	});

	it('leaves out the original message link when there is none', () => {
		const message = announcementMessage(deployment({ state: 'expired' }), repo, null);

		assert.equal(message.embeds[0]?.description, `**Release 6.1.0** (Publish)\n[View the run](${runUrl})`);
	});
});
