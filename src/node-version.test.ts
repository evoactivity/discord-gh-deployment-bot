import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// Dependabot updates the Node version in the Dockerfile but can't read .prototools or the node-version input in
// ci.yml. This test fails on its pull requests until the other two are updated to match.

function read(path: string): string {
	return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

function versionIn(path: string, pattern: RegExp): string {
	const version = pattern.exec(read(path))?.groups?.version;

	if (version === undefined) {
		assert.fail(`Could not find the Node version in ${path}`);
	}

	return version;
}

describe('Node version', () => {
	it('is the same in the Dockerfile, .prototools and ci.yml', () => {
		const versions = {
			Dockerfile: versionIn('Dockerfile', /^FROM node:(?<version>\d+\.\d+\.\d+)-alpine/m),
			'.prototools': versionIn('.prototools', /^node = "(?<version>\d+\.\d+\.\d+)"$/m),
			'.github/workflows/ci.yml': versionIn(
				'.github/workflows/ci.yml',
				/^\s+node-version: (?<version>\d+\.\d+\.\d+)$/m,
			),
		};

		assert.equal(
			new Set(Object.values(versions)).size,
			1,
			`Update them to the same version: ${Object.entries(versions)
				.map(([path, version]) => `${path} has ${version}`)
				.join(', ')}`,
		);
	});
});
