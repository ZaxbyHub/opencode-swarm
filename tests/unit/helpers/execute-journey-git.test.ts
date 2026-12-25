import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { hasStagedChanges } from '../../helpers/execute-journey-driver';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

describe('execute-journey staged-change probe', () => {
	test('a git child that did not answer is an error, not "changes staged"', () => {
		const { dir, cleanup } = createSafeTestDir('journey-git-');
		try {
			// A `.git` file pointing nowhere: git exits 128, never 0 or 1.
			writeFileSync(`${dir}/.git`, 'gitdir: missing\n');
			expect(() => hasStagedChanges(dir)).toThrow(/status=128 signal=null/);
		} finally {
			cleanup();
		}
	});

	test('a killed git child is an error, not "changes staged"', () => {
		const { dir, cleanup } = createSafeTestDir('journey-git-');
		try {
			// Stands in for git: it outlives the timeout, then ends by itself.
			const hang = `${dir}/hang.js`;
			writeFileSync(hang, 'setTimeout(() => {}, 30_000);\n');
			expect(() =>
				hasStagedChanges(dir, [process.execPath, hang], 1_000),
			).toThrow(/status=null signal=SIGTERM .*ETIMEDOUT/);
		} finally {
			cleanup();
		}
	});
});
