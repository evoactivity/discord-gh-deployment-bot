import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { statusMessage } from '../src/discord/messages.ts';
import { DEPLOYMENT_STATES } from '../src/tracker.ts';
import { sampleDeployments } from './preview-messages.ts';

const repo = { owner: 'emberjs', name: 'ember.js' };
const samples = sampleDeployments(repo, new Date('2026-12-04T22:00:00Z'));

describe('sampleDeployments', () => {
	it('has one example for every state, in order', () => {
		assert.deepEqual(
			samples.map((sample) => sample.state),
			[...DEPLOYMENT_STATES],
		);
	});

	it('gives each example a distinct title', () => {
		const titles = samples.map((sample) => statusMessage(sample, repo).embeds[0]?.title);

		assert.equal(new Set(titles).size, DEPLOYMENT_STATES.length);
	});

	it('links only to the repo, never to a made-up run', () => {
		for (const sample of samples) {
			assert.equal(sample.runUrl, 'https://github.com/emberjs/ember.js/actions');
		}
	});

	it('names a reviewer on states that follow a decision', () => {
		assert.deepEqual(
			samples.filter((sample) => sample.decidedBy !== null).map((sample) => sample.state),
			['approved', 'succeeded', 'failed', 'rejected', 'cancelled'],
		);
	});
});
