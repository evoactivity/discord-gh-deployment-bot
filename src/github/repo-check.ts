import { HTTPError } from 'ky';
import { z } from 'zod';
import type { GitHubRepo } from '../config.ts';
import type { GitHubClient } from './client.ts';

export class RepoCheckError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = 'RepoCheckError';
	}
}

const repoSchema = z.object({
	full_name: z.string(),
	private: z.boolean(),
});

const environmentsSchema = z.object({
	environments: z.array(
		z.object({
			id: z.number(),
			name: z.string(),
			protection_rules: z.array(z.object({ type: z.string() })).default([]),
		}),
	),
});

export type GatedEnvironment = {
	id: number;
	name: string;
};

/**
 * Confirms the repo is public and returns its environments that require a reviewer.
 * The bot sends no token, so GitHub answers 404 for a private repo exactly as for a missing one.
 */
export async function checkRepo(github: GitHubClient, repo: GitHubRepo): Promise<GatedEnvironment[]> {
	const path = `repos/${repo.owner}/${repo.name}`;

	try {
		const details = await github.get(path, repoSchema);

		if (details.private) {
			throw new RepoCheckError(`${details.full_name} is private, and this bot only supports public repos`);
		}
	} catch (error) {
		if (error instanceof HTTPError && error.response.status === 404) {
			throw new RepoCheckError(
				`${repo.owner}/${repo.name} was not found. Check GITHUB_REPO, and note that private repos are not supported`,
			);
		}

		throw error;
	}

	const { environments } = await github.get(`${path}/environments`, environmentsSchema, { per_page: 100 });

	return environments
		.filter((environment) => environment.protection_rules.some((rule) => rule.type === 'required_reviewers'))
		.map(({ id, name }) => ({ id, name }));
}
