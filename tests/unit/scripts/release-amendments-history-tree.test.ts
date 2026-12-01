/**
 * Amendment checks of this repository (issue #3966).
 *
 * Both audits run in the drift job, but `drift` is not yet a required check
 * (the required-check contract lists it as intended). The unit contexts are
 * required, so the same two audits also run here against the committed tree:
 * the retention audit (each amended history copy still hashes to its record,
 * each manifest is the file named after its tag) and the comparison with
 * `main` (records only grow). They run wherever the unit step executes —
 * every ordinary pull-request and merge-group checkout has full history; a
 * release-only pull request or merge group skips the unit step. A skipped
 * comparison is accepted only from a genuinely shallow checkout, so this
 * cannot pass vacuously on a full one.
 */

import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	auditAmendmentHistory,
	auditFragmentRetention,
} from '../../../scripts/release-notes-fragments.mjs';

const repoRoot = path.resolve(import.meta.dir, '../../..');

describe('amendment checks of this repository', () => {
	test('every amended manifest is consistent and only grew relative to main', () => {
		// Throws on a malformed record, a history copy that no longer matches,
		// or a manifest not named after its tag. The pending-fragment count is
		// the drift job's concern, not asserted here.
		expect(() => auditFragmentRetention(repoRoot)).not.toThrow();

		const result = auditAmendmentHistory(repoRoot);
		if (result.skipped !== null) {
			const shallow = execFileSync(
				'git',
				['rev-parse', '--is-shallow-repository'],
				{
					cwd: repoRoot,
					encoding: 'utf8',
					timeout: 30_000,
					stdio: ['ignore', 'pipe', 'pipe'],
				},
			).trim();
			expect(shallow).toBe('true');
			expect(result.skipped).toBe('HEAD has no parent commit in this checkout');
			return;
		}
		// A full checkout must have produced a comparison with a real commit.
		expect(result.checked).toBeGreaterThanOrEqual(0);
		expect(result.base).toMatch(/^[0-9a-f]{40}$/);
	});
});
