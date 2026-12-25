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
/** Path and sha256 of each fragment that the release published. */
const CLAIMS = [
	[
		'docs/releases/pending/issue-3957-3956-gate-dispatch-record.md',
		'add59a882d35b8045876cfa4b6c5e56d777c5e01f1c59b685687048f8ee8cad2',
	],
	[
		'docs/releases/pending/native-subagent-completion-wrapper-dialect.md',
		'13a60a518abb6cc0267f546fb332886f5c47a39a6016128f1d1636ffafb39d20',
	],
	[
		'docs/releases/pending/parked-completion-reconcile-latency.md',
		'f4afd0eb37e2f38b7d71377f55340636eeb41c990e025c13947bc2661b058b87',
	],
	[
		'docs/releases/pending/release-notes-pending-fragments.md',
		'eb7d03e4299ceaa1bdce8d0f7c157f4b855d5a5ce71c001dff4dbdec1bec9452',
	],
	[
		'docs/releases/pending/task-retry-infra-classification.md',
		'e9330915697944b959eaaf3492a12f3bed4357eabcf567dbb542e23e110a57ad',
	],
	[
		'docs/releases/pending/v7-192-3-provider-error-evidence-correction.md',
		'906232c3773d605bbd8654c218e999f1bf2487f323d378bfa4baf3184e9a8226',
	],
	[
		'docs/releases/pending/v7-195-0-checkout-line-endings-correction.md',
		'9b7a0e4d78b0ae3cae93d424d0a16c4df75a3fb8c429d7eec1018339af68e508',
	],
	[
		'docs/releases/pending/verified-release-package-publication.md',
		'2995916d4972ad18530ad94cd08e28eb91425c251951cd9702dccb2e414c0dc9',
	],
];

describe('issue #4278 AC5: v7.207.5 release history', () => {
	test('the manifest records the release tag and the 8 published fragments', () => {
		expect(existsSync(MANIFEST), `AC5-DEFECT: no manifest for ${TAG}`).toBe(
			true,
		);
		const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
		expect(manifest.tag, 'AC5-DEFECT: manifest names another tag').toBe(TAG);
		expect(
			manifest.fragments
				.map((item: { path: string; sha256: string }) => [
					item.path,
					item.sha256,
				])
				.sort(),
			'AC5-DEFECT: manifest claims other fragments',
		).toEqual(CLAIMS);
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
