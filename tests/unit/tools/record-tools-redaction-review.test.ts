import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
	redactEvidenceField,
	redactEvidenceText,
} from '../../../src/security/evidence-redaction';
import { executeRecordBranchFreshness } from '../../../src/tools/record-branch-freshness';
import { executeRecordRecurrenceSweep } from '../../../src/tools/record-recurrence-sweep';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const tempDirs: string[] = [];
function makeDir(): string {
	const dir = canonicalMkdtemp('record-redaction-review-');
	tempDirs.push(dir);
	mkdirSync(path.join(dir, '.swarm'));
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) removeTreeWithRetry(dir);
});

test('recurrence preserves long verified locations and redacts unresolved reference text', async () => {
	const dir = makeDir();
	const segment = 'LongFeatureNameWithVersion12';
	const relativePath = [
		'src',
		'my_feature',
		segment,
		segment,
		segment,
		'Result3.ts',
	].join('/');
	const file = path.join(dir, relativePath);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, '');
	expect(redactEvidenceField(relativePath, 500)).toContain(
		'src/my_[REDACTED:base64]',
	);
	const result = JSON.parse(
		await executeRecordRecurrenceSweep(
			{
				issueNumber: 3953,
				defectClass: 'Credential-bearing evidence',
				predicates: ['Inspect evidence writers'],
				dispositions: [{ ref: relativePath + ':12-14', disposition: 'FIX' }],
				relatedProblems: [
					{ ref: relativePath },
					{ ref: 'token=fixture-secret' },
				],
				guardrail: {
					kind: 'ci-check',
					description: 'Check the receipt',
					proof: 'Found the writer',
				},
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'recurrence-sweep.json'), 'utf8'),
	);
	expect(receipt.dispositions[0].ref).toBe(relativePath + ':12-14');
	expect(receipt.relatedProblems[0].ref).toBe(relativePath);
	expect(receipt.relatedProblems[1].ref).toBe('token=[REDACTED]');
});

test('a verified location cannot restore a credential hidden by an overlapping marker', async () => {
	const dir = makeDir();
	const part = 'LongFeatureDirectoryName12';
	const credential = 'AKIA' + 'A'.repeat(16);
	const relativePath = ['src', part, part, part, credential + '.ts'].join('/');
	const file = path.join(dir, relativePath);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, '');
	expect(redactEvidenceField(relativePath, 500)).toBe('[REDACTED:base64].ts');
	const result = JSON.parse(
		await executeRecordRecurrenceSweep(
			{
				issueNumber: 3953,
				defectClass: 'no defect class',
				justification:
					'Preserve a verified path only after checking for credentials.',
				relatedProblems: [{ ref: relativePath }],
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'recurrence-sweep.json'), 'utf8'),
	);
	expect(receipt.relatedProblems[0].ref).toBe('[REDACTED:base64].ts');
	expect(receipt.relatedProblems[0].ref).not.toContain(credential);
});

test('branch failure redacts internal credential placement in the receipt and response', async () => {
	const dir = makeDir();
	const result = JSON.parse(
		await executeRecordBranchFreshness(
			{
				issueNumber: 3953,
				freshness: 'fetch-failed:network:token=fixture-secret',
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	expect(result.permits).toBe(false);
	expect(result.message).toContain('fetch-failed:network:token=[REDACTED]');
	expect(result.message).not.toContain('fixture-secret');
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'branch-freshness.json'), 'utf8'),
	);
	expect(receipt.freshness).toBe('fetch-failed:network:token=[REDACTED]');
});

test('colon-delimited credential matching preserves clean URLs and is a fixed point', () => {
	const status = 'network:https://example.test/repo.git';
	expect(redactEvidenceText(status)).toBe(status);
	const withUserInfo = redactEvidenceText(
		'network:https://fixture:fixture-secret@example.test/repo.git',
	);
	expect(withUserInfo).not.toContain('fixture-secret');
	expect(withUserInfo).toContain('example.test/repo.git');
	const oversized = redactEvidenceText(
		'network:token=' + 'w'.repeat(100_001) + ' end',
	);
	expect(oversized).toBe('network:token=[REDACTED] end');
	expect(redactEvidenceText(oversized)).toBe(oversized);
});
