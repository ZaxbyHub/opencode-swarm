/**
 * pre_check_batch secretscan gate: nested-checkout scope disclosure
 * (clarify-preflight-readiness, PR #4135 review F-2(b) / F-5).
 *
 * A DIRECTORY secretscan excludes nested independent checkouts. When such a
 * result reaches the batch gate, the gate summary and the persisted
 * SecretscanEvidence must disclose the exclusion — the uncapped count, the
 * bounded path list, and whether it was truncated — so a green verdict never
 * claims coverage of subtrees it did not scan. The explicit-files path (the
 * batch's normal path) never carries nested-checkout fields and its summary
 * and evidence stay byte-identical.
 *
 * The new evidence fields are optional and additive: the current schema
 * validates them, and an older reader's schema (without the fields) still
 * accepts the record and strips the unknown keys.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	type SecretscanEvidence,
	SecretscanEvidenceSchema,
} from '../../../src/config/evidence-schema';
import {
	_internals,
	runPreCheckBatch,
	type ToolResult,
} from '../../../src/tools/pre-check-batch';
import type { SecretscanResult } from '../../../src/tools/secretscan';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const originals = { ..._internals };
let tempDir: string;
let savedEvidence: SecretscanEvidence[];

function wrapped<T>(result: T): ToolResult<T> {
	return { ran: true, result, duration_ms: 0 };
}

beforeEach(() => {
	tempDir = canonicalMkdtemp('precheck-nested-disclosure-');
	fs.writeFileSync(path.join(tempDir, 'changed.txt'), 'clean\n');
	savedEvidence = [];
	_internals.runLintWrapped = (async () =>
		wrapped({ success: true })) as typeof _internals.runLintWrapped;
	_internals.runSastScanWrapped = (async () =>
		wrapped({
			verdict: 'pass',
			findings: [],
			summary: {
				engine: 'tier_a',
				files_scanned: 1,
				findings_count: 0,
				findings_by_severity: { critical: 0, high: 0, medium: 0, low: 0 },
			},
		})) as typeof _internals.runSastScanWrapped;
	_internals.runQualityBudgetWrapped = (async () =>
		wrapped({
			verdict: 'pass',
			violations: [],
		})) as typeof _internals.runQualityBudgetWrapped;
	_internals.saveEvidence = (async (
		_directory: string,
		_taskId: string,
		evidence: SecretscanEvidence,
	) => {
		savedEvidence.push(evidence);
		return {};
	}) as typeof _internals.saveEvidence;
});

afterEach(() => {
	Object.assign(_internals, originals);
	removeTreeWithRetry(tempDir);
});

function cleanScan(extra: Partial<SecretscanResult> = {}): SecretscanResult {
	return {
		scan_dir: tempDir,
		findings: [],
		count: 0,
		files_scanned: 1,
		skipped_files: 0,
		incomplete_files: 0,
		incomplete_paths: [],
		...extra,
	};
}

async function runWith(result: SecretscanResult) {
	_internals.runSecretscanWrapped = (async () =>
		wrapped(result)) as typeof _internals.runSecretscanWrapped;
	return runPreCheckBatch({ directory: tempDir, files: ['changed.txt'] });
}

const BASE_SUMMARY = 'Secretscan: 0 finding(s), 1 files scanned, 0 skipped';

describe('pre_check_batch discloses nested-checkout exclusions', () => {
	test('a truncated directory-scan exclusion is disclosed in summary and evidence', async () => {
		const listed = Array.from({ length: 25 }, (_, i) => `co-${i}`);
		const batch = await runWith(
			cleanScan({
				nested_checkouts: listed,
				nested_checkouts_count: 27,
				nested_checkouts_truncated: true,
			}),
		);

		expect(batch.gates_passed).toBe(true);
		// The batch result carries the scanner's scope fields through.
		const scan = batch.secretscan.result as SecretscanResult;
		expect(scan.nested_checkouts_count).toBe(27);

		expect(savedEvidence).toHaveLength(1);
		const evidence = savedEvidence[0];
		expect(evidence.verdict).toBe('pass');
		expect(evidence.summary).toBe(
			`${BASE_SUMMARY}, 27 nested checkout(s) excluded from selected scope: ${listed.join(', ')} (+2 more, list truncated)`,
		);
		expect(evidence.nested_checkouts).toEqual(listed);
		expect(evidence.nested_checkouts_count).toBe(27);
		expect(evidence.nested_checkouts_truncated).toBe(true);

		// Current schema validates the additive fields.
		const parsed = SecretscanEvidenceSchema.parse(evidence);
		expect(parsed.nested_checkouts_count).toBe(27);
		// An older reader (schema without the fields) still accepts the
		// record; its non-strict object schema strips the unknown keys.
		const legacySchema = SecretscanEvidenceSchema.omit({
			nested_checkouts: true,
			nested_checkouts_count: true,
			nested_checkouts_truncated: true,
		});
		const legacy = legacySchema.safeParse(evidence);
		expect(legacy.success).toBe(true);
		expect(legacy.data).not.toHaveProperty('nested_checkouts_count');
	});

	test('a legacy list-only result reports the listed count, untruncated', async () => {
		await runWith(cleanScan({ nested_checkouts: ['wt-one', 'wt-two'] }));

		const evidence = savedEvidence[0];
		expect(evidence.summary).toBe(
			`${BASE_SUMMARY}, 2 nested checkout(s) excluded from selected scope: wt-one, wt-two`,
		);
		expect(evidence.nested_checkouts_count).toBe(2);
		expect(evidence.nested_checkouts_truncated).toBe(false);
	});

	test('an explicit-files result (no nested fields) keeps summary and evidence unchanged', async () => {
		await runWith(cleanScan());

		const evidence = savedEvidence[0];
		expect(evidence.summary).toBe(BASE_SUMMARY);
		expect(evidence).not.toHaveProperty('nested_checkouts');
		expect(evidence).not.toHaveProperty('nested_checkouts_count');
		expect(evidence).not.toHaveProperty('nested_checkouts_truncated');
	});

	test('an empty directory-scan list (count 0) adds no disclosure', async () => {
		await runWith(
			cleanScan({
				nested_checkouts: [],
				nested_checkouts_count: 0,
				nested_checkouts_truncated: false,
			}),
		);

		const evidence = savedEvidence[0];
		expect(evidence.summary).toBe(BASE_SUMMARY);
		expect(evidence).not.toHaveProperty('nested_checkouts_count');
	});
});
