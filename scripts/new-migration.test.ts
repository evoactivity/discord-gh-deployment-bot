import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { readMigrations } from '../src/store.ts';
import { createMigration, migrationFileName } from './new-migration.ts';

const tempDir = mkdtempSync(join(tmpdir(), 'new-migration-test-'));
const tempUrl = pathToFileURL(`${tempDir}/`);
const date = new Date('2026-01-02T03:04:05Z');

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe('migrationFileName', () => {
	it('prefixes the name with the UTC date and time, zero padded', () => {
		assert.equal(migrationFileName('add reviewer index', date), '2026-01-02-03-04-05-add-reviewer-index.sql');
	});

	it('lowercases the name and turns other characters into single hyphens', () => {
		assert.equal(migrationFileName('  Add  Reviewer_Index!! ', date), '2026-01-02-03-04-05-add-reviewer-index.sql');
	});

	it('refuses a name with no letters or numbers', () => {
		assert.throws(() => migrationFileName(' -- ', date), /at least one letter or number/);
	});
});

describe('createMigration', () => {
	it('writes a file that the store will accept', () => {
		const path = createMigration('Add reviewer index', date, tempUrl);

		assert.equal(path, join(tempDir, '2026-01-02-03-04-05-add-reviewer-index.sql'));
		assert.equal(readFileSync(path, 'utf8'), '-- Add reviewer index\n');
		assert.deepEqual(
			readMigrations(tempUrl).map((migration) => migration.name),
			['2026-01-02-03-04-05-add-reviewer-index.sql'],
		);
	});

	it('refuses to overwrite an existing migration', () => {
		createMigration('drop nothing', date, tempUrl);

		assert.throws(() => createMigration('drop nothing', date, tempUrl), { code: 'EEXIST' });
	});
});
