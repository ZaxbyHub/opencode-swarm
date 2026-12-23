import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BUNDLED_PROJECT_SKILLS } from '../../../src/config/bundled-skills';

/** Mirrors MAX_SKILL_FILES / MAX_SKILL_BYTES in src/config/bundled-skills.ts. */
const MAX_FILES = 64;
const MAX_BYTES = 512_000;
const SKILLS = path.resolve(import.meta.dir, '../../../.opencode/skills');

test('every bundled skill fits the materialization copy bounds', () => {
	const oversized = BUNDLED_PROJECT_SKILLS.flatMap((slug) => {
		const root = path.join(SKILLS, slug);
		const files = fs
			.readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile());
		const bytes = files.reduce(
			(sum, entry) =>
				sum + fs.statSync(path.join(entry.parentPath, entry.name)).size,
			0,
		);
		return files.length > MAX_FILES || bytes > MAX_BYTES
			? [`${slug}: ${files.length} files, ${bytes} bytes`]
			: [];
	});
	expect(oversized).toEqual([]);
});
