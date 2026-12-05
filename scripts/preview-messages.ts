import process from 'node:process';
import { loadConfig, type GitHubRepo } from '../src/config.ts';
import { connectDiscord } from '../src/discord/client.ts';
import { announcementMessage, statusMessage } from '../src/discord/messages.ts';
import { createLogger } from '../src/logger.ts';
import {
	DEPLOYMENT_STATES,
	FINAL_STATES,
	repoText,
	SUPERSEDED,
	type DeploymentState,
	type TrackedDeployment,
} from '../src/tracker.ts';

const DECISIONS: Partial<Record<DeploymentState, Pick<TrackedDeployment, 'decidedBy' | 'decisionComment'>>> = {
	approved: { decidedBy: 'octocat', decisionComment: 'Looks good, shipping it.' },
	succeeded: { decidedBy: 'octocat', decisionComment: null },
	failed: { decidedBy: 'octocat', decisionComment: null },
	rejected: { decidedBy: 'octocat', decisionComment: 'Wait until the release notes are merged.' },
	cancelled: { decidedBy: 'octocat', decisionComment: null },
};

/** One made-up deployment per state, with the fields each state would have. Links go to the repo's Actions page. */
export function sampleDeployments(repo: GitHubRepo, now: Date): TrackedDeployment[] {
	const actionsUrl = `https://github.com/${repo.owner}/${repo.name}/actions`;

	return DEPLOYMENT_STATES.map((state, index) => ({
		runId: 1_000 + index,
		runAttempt: 1,
		environmentId: 1,
		environmentName: 'production',
		branch: 'main',
		decisionComment: null,
		decidedBy: null,
		jobUrl: state === 'waiting' ? null : actionsUrl,
		messageId: null,
		repo: repoText(repo),
		requestedAt: new Date(now.getTime() - 2 * 60 * 60 * 1_000).toISOString(),
		reviewers: ['octocat', 'release-team'],
		runConclusion: state === 'expired' ? 'cancelled' : state === 'cancelled' ? SUPERSEDED : null,
		runTitle: `Example: ${state}`,
		runUrl: actionsUrl,
		sha: 'a0cf331377007208015ea297c220742b25296601',
		state,
		triggeredBy: 'octocat',
		workflowName: 'Deploy',
		...DECISIONS[state],
	}));
}

if (import.meta.main) {
	const config = loadConfig();
	const logger = createLogger(config.logLevel);
	const discord = await connectDiscord({ channelId: config.discordChannelId, logger, token: config.discordToken });

	try {
		await discord.publisher.post({
			content: 'Preview of every message discord-gh-deployment-bot can post. These are examples, not real deployments.',
			embeds: [],
		});

		for (const deployment of sampleDeployments(config.githubRepo, new Date())) {
			const messageId = await discord.publisher.post(statusMessage(deployment, config.githubRepo));
			logger.info({ state: deployment.state, messageId }, 'Posted example status message');

			if (FINAL_STATES.has(deployment.state)) {
				const statusUrl = discord.publisher.messageUrl(messageId);
				const outcomeId = await discord.publisher.post(announcementMessage(deployment, config.githubRepo, statusUrl));
				logger.info({ state: deployment.state, messageId: outcomeId }, 'Posted example outcome message');
			}
		}
	} catch (error) {
		logger.error({ err: error }, 'Preview failed');
		process.exitCode = 1;
	} finally {
		await discord.destroy();
	}
}
