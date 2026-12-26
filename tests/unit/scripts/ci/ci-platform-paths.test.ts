import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../../../..');

/** The path list that starts the three-OS unit matrix on a pull request. */
function platformPathPattern(): RegExp {
	const workflow = readFileSync(
		join(REPO_ROOT, '.github/workflows/ci.yml'),
		'utf-8',
	);
	const patterns = [
		...workflow.matchAll(
			/git diff --name-only "\$BASE_SHA" "\$HEAD_SHA"[^\n]*? grep -E '([^'\n]+)'/g,
		),
	];
	expect(patterns).toHaveLength(1);
	return new RegExp(patterns[0][1]);
}

describe('ci.yml platform path list', () => {
	test('a change to the Windows lock-retry helper starts the three-OS matrix', () => {
		const helper = 'src/utils/windows-lock-retry.ts';
		expect(existsSync(join(REPO_ROOT, helper))).toBe(true);
		const pattern = platformPathPattern();
		expect(pattern.test(helper)).toBe(true);
		// Only this file is added, not the whole folder.
		expect(pattern.test('src/utils/logger.ts')).toBe(false);
	});
});
