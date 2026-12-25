/**
 * Every committed release history copy must hash to its manifest (#4278).
 *
 * A rebase once carried an edit of a pending fragment into the v7.188.3
 * archive through rename detection, and no check read that pair.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const RELEASES = join(import.meta.dir, '../../..', 'docs/releases');
const MANIFESTS = join(RELEASES, 'manifests');
const manifestNames = readdirSync(MANIFESTS).filter((name) =>
	/^v.*\.json$/.test(name),
);

describe('committed release history copies', () => {
	test('the check reads the whole manifest folder', () => {
		expect(manifestNames.length).toBeGreaterThan(400);
	});

	test('each docs/releases/<tag>.md hashes to releaseBodySha256', () => {
		const mismatches: string[] = [];
		for (const name of manifestNames) {
			const tag = name.slice(0, -'.json'.length);
			const manifest = JSON.parse(readFileSync(join(MANIFESTS, name), 'utf8'));
			const history = join(RELEASES, `${tag}.md`);
			if (!existsSync(history)) {
				mismatches.push(`${tag} (history file missing)`);
				continue;
			}
			const actual = createHash('sha256')
				.update(readFileSync(history))
				.digest('hex');
			if (actual !== manifest.releaseBodySha256) mismatches.push(tag);
		}
		expect(mismatches).toEqual([]);
		// A cold disk needs more than the default 5 s for all files.
	}, 60_000);
});
