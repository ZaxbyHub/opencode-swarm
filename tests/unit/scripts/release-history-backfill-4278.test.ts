/**
 * Issue #4278 AC5 — v7.207.5 was published without its history file and
 * manifest, because the cleanup job could not match its own published block.
 *
 * The retention audit checks only the shape of an unamended manifest, so this
 * spec binds the backfilled history bytes to the recorded release body hash.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const TAG = 'v7.207.5';
const RELEASES = path.join(
	import.meta.dir,
	'..',
	'..',
	'..',
	'docs',
	'releases',
);
const MANIFEST = path.join(RELEASES, 'manifests', `${TAG}.json`);
const HISTORY = path.join(RELEASES, `${TAG}.md`);

describe('issue #4278 AC5: v7.207.5 release history', () => {
	test('the manifest exists and records the release tag', () => {
		expect(existsSync(MANIFEST), `AC5-DEFECT: no manifest for ${TAG}`).toBe(
			true,
		);
		const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
		expect(manifest.tag, 'AC5-DEFECT: manifest names another tag').toBe(TAG);
		expect(
			manifest.fragments.length,
			'AC5-DEFECT: manifest claims no fragments',
		).toBeGreaterThan(0);
	});

	test('the history file hashes to the recorded release body', () => {
		expect(
			existsSync(MANIFEST) && existsSync(HISTORY),
			`AC5-DEFECT: incomplete history for ${TAG}`,
		).toBe(true);
		const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
		const digest = createHash('sha256')
			.update(readFileSync(HISTORY))
			.digest('hex');
		expect(digest, 'AC5-DEFECT: history differs from the release body').toBe(
			manifest.releaseBodySha256,
		);
	});
});
