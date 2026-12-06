import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { normalizedRelativePath } from '../../../src/review/review-file-path';
import {
	redactEvidenceField,
	redactEvidenceText,
} from '../../../src/security/evidence-redaction';
import { executeRecordBranchFreshness } from '../../../src/tools/record-branch-freshness';
import { executeRecordImplementationReview } from '../../../src/tools/record-implementation-review';
import { executeRecordMergeApproval } from '../../../src/tools/record-merge-approval';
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

test('F-1 shared redaction pins colon-chained credential-keyword status text', () => {
	// Before this PR, colon-chained text containing the keyword was preserved verbatim.
	expect(redactEvidenceText('gate:secret-scan:pass')).toBe(
		'gate:secret-scan:[REDACTED]',
	);
});

test('F-2 recurrence predicates redact credential-like values before receipt write', async () => {
	// Before predicate redaction, the raw credential-like predicate was written to the receipt.
	const dir = makeDir();
	const result = JSON.parse(
		await executeRecordRecurrenceSweep(
			{
				issueNumber: 3953,
				defectClass: 'Credential-bearing evidence',
				predicates: ['token=fixture-secret'],
				dispositions: [{ ref: 'src/evidence.ts:12', disposition: 'FIX' }],
				relatedProblems: [{ ref: 'src/evidence.ts' }],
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
	expect(receipt.predicates[0]).toBe('token=[REDACTED]');
	expect(receipt.predicates[0]).not.toContain('fixture-secret');
});

test('F-2 missing base64-shaped recurrence refs remain redacted', async () => {
	// Before the existence check, a plausible but nonexistent path could be preserved as a verified location.
	const dir = makeDir();
	const segment = 'LongFeatureNameWithVersion12';
	const missingRef = ['src', segment, segment, segment, 'Result3.ts'].join('/');
	const result = JSON.parse(
		await executeRecordRecurrenceSweep(
			{
				issueNumber: 3953,
				defectClass: 'no defect class',
				justification: 'Keep unverified references redacted.',
				relatedProblems: [{ ref: missingRef }],
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'recurrence-sweep.json'), 'utf8'),
	);
	expect(receipt.relatedProblems[0].ref).toContain('[REDACTED:base64]');
	expect(receipt.relatedProblems[0].ref).not.toBe(missingRef);
});

test('F-3 real receipt writers mark and bound near-cap redacted text', async () => {
	// Before markTruncation, redaction growth silently removed the input's trailing sentinel at the schema cap.
	const dir = makeDir();
	const sha = 'a'.repeat(40);
	const approvalSentinel = 'APPROVAL_SENTINEL';
	const approvalPrefix = 'token=synth123 ';
	const approvalText =
		approvalPrefix +
		'x'.repeat(7999 - approvalPrefix.length - approvalSentinel.length) +
		approvalSentinel;
	const approvalResult = JSON.parse(
		await executeRecordMergeApproval(
			{
				issueNumber: 3953,
				prHeadSha: sha,
				finalCriticReviewedCommit: sha,
				userApprovalVerbatim: approvalText,
			},
			dir,
		),
	);
	expect(approvalResult.success).toBe(true);
	const approvalReceipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'merge-approval.json'), 'utf8'),
	);
	expect(approvalReceipt.userApprovalVerbatim).toContain(
		'[REDACTED:truncated]',
	);
	expect(approvalReceipt.userApprovalVerbatim.length).toBeLessThanOrEqual(8000);
	expect(approvalReceipt.userApprovalVerbatim).not.toContain('synth123');

	const reviewSentinel = 'REVIEW_SENTINEL';
	const reviewPrefix = 'token=synth123 ';
	const reviewText =
		reviewPrefix +
		'x'.repeat(3999 - reviewPrefix.length - reviewSentinel.length) +
		reviewSentinel;
	const reviewResult = JSON.parse(
		await executeRecordImplementationReview(
			{
				issueNumber: 3953,
				reviewerVerdict: 'APPROVE',
				criticVerdict: 'APPROVE',
				diffBase: 'a'.repeat(7),
				diffHead: 'b'.repeat(7),
				notes: reviewText,
			},
			dir,
		),
	);
	expect(reviewResult.success).toBe(true);
	const reviewReceipt = JSON.parse(
		readFileSync(
			path.join(dir, '.swarm', 'implementation-review.json'),
			'utf8',
		),
	);
	expect(reviewReceipt.notes).toContain('[REDACTED:truncated]');
	expect(reviewReceipt.notes.length).toBeLessThanOrEqual(4000);
	expect(reviewReceipt.notes).not.toContain('synth123');
});

test('F-3 truncation marker survives repeated redaction at a credential boundary', () => {
	const retained = 'token=[REDACTED] token=';
	const marker = '[REDACTED:truncated] ';
	const cap = marker.length + retained.length;
	const options = { markTruncation: true };
	const redacted = redactEvidenceField(
		'token=a token=b ' + 'x'.repeat(60),
		cap,
		options,
	);
	expect(redacted).toBe(marker + retained);
	expect(redactEvidenceField(redacted, cap, options)).toBe(redacted);
});

test('F-6 denied freshness read-back stores sanitized failure without override', async () => {
	// Before persisted evidence was read back, denial could be inferred without checking sanitized receipt contents.
	const dir = makeDir();
	const result = JSON.parse(
		await executeRecordBranchFreshness(
			{
				issueNumber: 3953,
				freshness: 'fetch-failed:token=fixture-secret',
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	expect(result.permits).toBe(false);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'branch-freshness.json'), 'utf8'),
	);
	expect(receipt.freshness).toBe('fetch-failed:token=[REDACTED]');
	expect(receipt).not.toHaveProperty('override');
	expect(JSON.stringify(receipt)).not.toContain('fixture-secret');
});

test('normalizedRelativePath rejects Windows drive-relative segments', () => {
	expect(normalizedRelativePath('C:top-level.ts')).toBeNull();
	expect(normalizedRelativePath('src/C:nested.ts')).toBeNull();
});

test('F-3 recurrence writer preserves a truncation marker on near-cap proof', async () => {
	// Before truncation marking, redaction growth silently dropped the proof's trailing sentinel.
	const dir = makeDir();
	const sentinel = 'PROOF_SENTINEL';
	const prefix = 'token=synth123 ';
	const proof =
		prefix + 'x'.repeat(3999 - prefix.length - sentinel.length) + sentinel;
	const result = JSON.parse(
		await executeRecordRecurrenceSweep(
			{
				issueNumber: 3953,
				defectClass: 'Credential-bearing evidence',
				predicates: ['Inspect evidence writers'],
				dispositions: [{ ref: 'src/evidence.ts:12', disposition: 'FIX' }],
				relatedProblems: [{ ref: 'src/evidence.ts' }],
				guardrail: {
					kind: 'ci-check',
					description: 'Check the receipt',
					proof,
				},
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'recurrence-sweep.json'), 'utf8'),
	);
	expect(receipt.guardrail.proof).toContain('[REDACTED:truncated]');
	expect(receipt.guardrail.proof.length).toBeLessThanOrEqual(4000);
	expect(receipt.guardrail.proof).not.toContain('synth123');
});

test('F-6 approved failed-fetch override persists exact sanitized value', async () => {
	// Before receipt read-back coverage, the sanitized override suffix could be lost without a test noticing.
	const dir = makeDir();
	const result = JSON.parse(
		await executeRecordBranchFreshness(
			{
				issueNumber: 3953,
				freshness: 'fetch-failed:token=synth123',
				override: 'approved token=synth123 retained-suffix',
			},
			dir,
		),
	);
	expect(result.success).toBe(true);
	expect(result.permits).toBe(true);
	const receipt = JSON.parse(
		readFileSync(path.join(dir, '.swarm', 'branch-freshness.json'), 'utf8'),
	);
	expect(receipt.override).toBe('approved token=[REDACTED] retained-suffix');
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
