import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { MIGRATION_FILE_PATTERN, MIGRATIONS_DIR } from '../src/store.ts';

/**
 * Builds `yyyy-MM-dd-HH-mm-ss-name.sql` from a description such as "Add reviewer index".
 * The time is UTC so the order does not depend on the clock of whoever wrote the migration.
 */
export function migrationFileName(description: string, date: Date): string {
	const name = description
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z\d]+/g, '-')
		.replaceAll(/^-+|-+$/g, '');

	if (name === '') {
		throw new Error('The migration name must contain at least one letter or number');
	}

	const parts = [
		date.getUTCFullYear(),
		date.getUTCMonth() + 1,
		date.getUTCDate(),
		date.getUTCHours(),
		date.getUTCMinutes(),
		date.getUTCSeconds(),
	].map((part) => String(part).padStart(2, '0'));

	const fileName = `${parts.join('-')}-${name}.sql`;

	if (!MIGRATION_FILE_PATTERN.test(fileName)) {
		throw new Error(`Could not build a valid migration file name from "${description}"`);
	}

	return fileName;
}

/** Creates the migration file and returns its path. Fails if a file with that name already exists. */
export function createMigration(description: string, date: Date, dir: URL = MIGRATIONS_DIR): string {
	const url = new URL(migrationFileName(description, date), dir);
	writeFileSync(url, `-- ${description.trim()}\n`, { flag: 'wx' });

	return fileURLToPath(url);
}

if (import.meta.main) {
	const description = process.argv.slice(2).join(' ');

	if (description.trim() === '') {
		console.error('Usage: pnpm migration:new <description>, for example pnpm migration:new add reviewer index');
		process.exit(1);
	}

	console.log(`Created ${createMigration(description, new Date())}`);
}
