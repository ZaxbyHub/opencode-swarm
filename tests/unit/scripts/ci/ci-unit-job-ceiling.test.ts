/**
 * Value pin for the `unit` job's ceiling (issue #3987, AC1).
 *
 * The timeout ratchet in check-workflow-timeouts-issue-3259.test.ts checks the
 * unit ceiling only against the release workflow's wait budget, so lowering the
 * ceiling alone would pass it. This pins the number that a decision record set:
 * docs/ci/merge-queue-policy.md, "Unit job ceiling — first raise (2026-11-29)".
 */
import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load as parse } from 'js-yaml';

const ROOT = path.resolve(import.meta.dir, '../../../..');

describe('unit job ceiling (issue #3987)', () => {
	it('declares at least 50 minutes on the unit job of ci.yml', () => {
		const workflow = parse(
			fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8'),
		) as { jobs?: Record<string, Record<string, unknown>> };
		const ceiling = workflow.jobs?.unit?.['timeout-minutes'];
		expect(typeof ceiling).toBe('number');
		expect(ceiling as number).toBeGreaterThanOrEqual(50);
	});
});
