import { escapeMarkdown, time, TimestampStyles, type APIEmbed, type APIEmbedField } from 'discord.js';
import type { GitHubRepo } from '../config.ts';
import { SUPERSEDED, type DeploymentState, type TrackedDeployment } from '../tracker.ts';

/** GitHub fails a job that has waited this long for a reviewer. */
export const APPROVAL_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1_000;

export type MessagePayload = {
	content: string;
	embeds: APIEmbed[];
};

const COLORS: Record<DeploymentState, number> = {
	waiting: 0xf1_c4_0f,
	approved: 0x34_98_db,
	succeeded: 0x2e_cc_71,
	failed: 0xe7_4c_3c,
	rejected: 0x99_2d_22,
	expired: 0x95_a5_a6,
	cancelled: 0x95_a5_a6,
};

// Shown at the start of the message text, so states with the same colour are still easy to tell apart.
const EMOJIS: Record<DeploymentState, string> = {
	waiting: '🔔',
	approved: '🚀',
	succeeded: '✅',
	failed: '❌',
	rejected: '🚫',
	expired: '💤',
	cancelled: '⏹️',
};

const TITLES: Record<DeploymentState, string> = {
	waiting: 'Waiting for approval',
	approved: 'Approved, deploying',
	succeeded: 'Deployed',
	failed: 'Deploy failed',
	rejected: 'Rejected',
	expired: 'Expired',
	cancelled: 'Cancelled',
};

// Discord's limits for embed text.
const TITLE_LIMIT = 256;
const DESCRIPTION_LIMIT = 4_096;
const FIELD_LIMIT = 1_024;

function truncate(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * Escapes text that comes from GitHub. escapeMarkdown leaves `[text](url)` links and `<...>` mention syntax alone,
 * so those characters are escaped here too.
 */
function escape(text: string): string {
	return escapeMarkdown(text).replaceAll(/[[\]<]/g, (character) => `\\${character}`);
}

function githubUser(login: string): string {
	return `[${escape(login)}](https://github.com/${encodeURIComponent(login)})`;
}

function repoName(repo: GitHubRepo): string {
	return `${repo.owner}/${repo.name}`;
}

function summary(deployment: TrackedDeployment, repo: GitHubRepo): string {
	return `${EMOJIS[deployment.state]} ${summaryText(deployment, repo)}`;
}

function summaryText(deployment: TrackedDeployment, repo: GitHubRepo): string {
	const target = `Deployment to **${escape(deployment.environmentName)}** in **${escape(repoName(repo))}**`;
	const reviewer = deployment.decidedBy === null ? '' : ` by **${escape(deployment.decidedBy)}**`;

	switch (deployment.state) {
		case 'waiting':
			return `${target} is waiting for approval.`;
		case 'approved':
			return `${target} was approved${reviewer} and is running.`;
		case 'succeeded':
			return `${target} succeeded.`;
		case 'failed':
			return `${target} failed after it was approved.`;
		case 'rejected':
			return `${target} was rejected${reviewer}.`;
		case 'expired':
			return deployment.runConclusion === SUPERSEDED
				? `${target} was replaced by a re-run before anyone reviewed it.`
				: `${target} expired without a review.`;
		case 'cancelled':
			return deployment.runConclusion === SUPERSEDED
				? `${target} was replaced by a re-run.`
				: `${target} was cancelled.`;
	}
}

function field(name: string, value: string, inline = true): APIEmbedField {
	return { name, value: truncate(value, FIELD_LIMIT), inline };
}

function detailFields(deployment: TrackedDeployment, repo: GitHubRepo): APIEmbedField[] {
	const repoUrl = `https://github.com/${repoName(repo)}`;
	const requestedAt = new Date(deployment.requestedAt);
	const fields = [
		field('Repository', `[${escape(repoName(repo))}](${repoUrl})`),
		field('Environment', escape(deployment.environmentName)),
		field(
			'Commit',
			`${deployment.branch === null ? '' : `${escape(deployment.branch)} at `}[${deployment.sha.slice(0, 7)}](${repoUrl}/commit/${deployment.sha})`,
		),
	];

	if (deployment.triggeredBy !== null) {
		fields.push(field('Started by', githubUser(deployment.triggeredBy)));
	}

	fields.push(field('Requested', time(requestedAt, TimestampStyles.RelativeTime)));

	if (deployment.state === 'waiting') {
		const expiresAt = new Date(requestedAt.getTime() + APPROVAL_TIMEOUT_MS);
		fields.push(
			field('Expires', `${time(expiresAt, TimestampStyles.RelativeTime)} (about 30 days after the run started)`),
		);

		if (deployment.reviewers.length > 0) {
			fields.push(field('Reviewers', deployment.reviewers.map((reviewer) => escape(reviewer)).join(', '), false));
		}
	}

	if (deployment.decidedBy !== null) {
		const label = deployment.state === 'rejected' ? 'Rejected by' : 'Approved by';
		fields.push(field(label, githubUser(deployment.decidedBy)));
	}

	if (deployment.decisionComment !== null) {
		fields.push(field('Comment', escape(deployment.decisionComment), false));
	}

	if (deployment.state === 'expired' && deployment.runConclusion !== null && deployment.runConclusion !== SUPERSEDED) {
		fields.push(field('Run conclusion', escape(deployment.runConclusion)));
	}

	if (deployment.jobUrl !== null) {
		fields.push(field('Job', `[View the deploy job](${deployment.jobUrl})`));
	}

	return fields;
}

function title(deployment: TrackedDeployment): string {
	return truncate(`${TITLES[deployment.state]}: ${deployment.environmentName}`, TITLE_LIMIT);
}

function runLine(deployment: TrackedDeployment): string {
	const workflow = deployment.workflowName === null ? '' : ` (${escape(deployment.workflowName)})`;
	return `**${escape(deployment.runTitle)}**${workflow}`;
}

/** The first message about a deployment. The bot edits it each time the state changes. */
export function statusMessage(deployment: TrackedDeployment, repo: GitHubRepo): MessagePayload {
	return {
		content: summary(deployment, repo),
		embeds: [
			{
				title: title(deployment),
				url: deployment.runUrl,
				description: truncate(runLine(deployment), DESCRIPTION_LIMIT),
				color: COLORS[deployment.state],
				fields: detailFields(deployment, repo),
				footer: { text: `Run ${deployment.runId}, attempt ${deployment.runAttempt}` },
			},
		],
	};
}

/** A new message for a final state, so the channel is notified instead of only seeing an edit. */
export function announcementMessage(
	deployment: TrackedDeployment,
	repo: GitHubRepo,
	statusMessageUrl: string | null,
): MessagePayload {
	const lines = [runLine(deployment)];

	if (deployment.decisionComment !== null) {
		lines.push(`> ${escape(deployment.decisionComment).replaceAll('\n', '\n> ')}`);
	}

	const links = [`[View the run](${deployment.runUrl})`];

	if (statusMessageUrl !== null) {
		links.push(`[Original message](${statusMessageUrl})`);
	}

	lines.push(links.join(' · '));

	return {
		content: summary(deployment, repo),
		embeds: [
			{
				title: title(deployment),
				url: deployment.runUrl,
				description: truncate(lines.join('\n'), DESCRIPTION_LIMIT),
				color: COLORS[deployment.state],
			},
		],
	};
}
