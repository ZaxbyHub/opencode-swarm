/**
 * Frozen acceptance coverage for issue #3953: persisted free-text fields in
 * the issue-trace record tools pass through the redaction floor at write time.
 * Every case exercises the real writer and reads its persisted receipt back.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { executeRecordBranchFreshness } from '../../../src/tools/record-branch-freshness';
import { executeRecordImplementationReview } from '../../../src/tools/record-implementation-review';
import { executeRecordIssueReproduction } from '../../../src/tools/record-issue-reproduction';
import { executeRecordMergeApproval } from '../../../src/tools/record-merge-approval';
import { executeRecordRecurrenceSweep } from '../../../src/tools/record-recurrence-sweep';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const GITHUB_TOKEN = `ghp_${'w'.repeat(30)}`;
const STRIPE_KEY = `sk_live_${'A'.repeat(36)}`;

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) removeTreeWithRetry(dir);
});

function makeTempDir(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	tempDirs.push(dir);
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	return dir;
}

function readReceipt(dir: string, name: string): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(path.join(dir, '.swarm', name), 'utf-8'),
	) as Record<string, unknown>;
}

function expectRedacted(value: unknown): void {
	const persistedText = JSON.stringify(value);
	expect(persistedText).not.toContain(GITHUB_TOKEN);
	expect(persistedText).not.toContain(STRIPE_KEY);
}

describe('issue #3953 persisted free-text redaction floor', () => {
	test('implementation review notes are redacted and receipt fields survive', async () => {
		const dir = makeTempDir('record-review-redaction-');
		const result = JSON.parse(
			await executeRecordImplementationReview(
				{
					issueNumber: 3953,
					reviewerVerdict: 'APPROVE',
					criticVerdict: 'APPROVE',
					diffBase: 'abcdef0123456',
					diffHead: '123456abcdef0',
					notes: `Reviewed implementation; found ${GITHUB_TOKEN}; preserve this note.`,
				},
				dir,
			),
		);
		expect(result.success).toBe(true);
		const receipt = readReceipt(dir, 'implementation-review.json');
		expectRedacted(receipt);
		expect(receipt.issueNumber).toBe(3953);
		expect(receipt.reviewerVerdict).toBe('APPROVE');
		expect(receipt.criticVerdict).toBe('APPROVE');
		expect(receipt.notes).toContain('Reviewed implementation');
		expect(receipt.notes).toContain('preserve this note.');
	});

	test('reproduction commands and output summary are redacted on read-back', async () => {
		const dir = makeTempDir('record-reproduction-redaction-');
		const result = JSON.parse(
			await executeRecordIssueReproduction(
				{
					issueNumber: 3953,
					performed: true,
					commands: [`bun test --token=${GITHUB_TOKEN}`],
					output_summary: `Reproduced with ${STRIPE_KEY}; 1 failing assertion.`,
				},
				dir,
			),
		);
		expect(result.success).toBe(true);
		const receipt = readReceipt(dir, 'reproduction.json');
		expectRedacted(receipt);
		expect(receipt.issueNumber).toBe(3953);
		expect(receipt.performed).toBe(true);
		expect((receipt.commands as string[])[0]).toContain('bun test');
		expect(receipt.output_summary).toContain('1 failing assertion.');
	});

	test('recurrence prose, proof, and both note fields are redacted; no-defect path survives', async () => {
		const dir = makeTempDir('record-recurrence-redaction-');
		const result = JSON.parse(
			await executeRecordRecurrenceSweep(
				{
					issueNumber: 3953,
					defectClass: `credential-bearing receipts such as ${GITHUB_TOKEN}`,
					predicates: ['inspect issue-trace receipt writers'],
					dispositions: [
						{
							ref: 'src/tools/record-recurrence-sweep.ts',
							disposition: 'FIX',
							note: `disposition note quotes ${STRIPE_KEY}; retained context`,
						},
					],
					guardrail: {
						kind: 'documented-invariant-plus-regression-test',
						description: `reject persisted credential text ${GITHUB_TOKEN}`,
						proof: `the frozen test observes ${STRIPE_KEY} redacted after read-back`,
					},
					relatedProblems: [
						{
							ref: '#3952',
							note: `related-problem note contains ${GITHUB_TOKEN}; preserved detail`,
						},
					],
				},
				dir,
			),
		);
		expect(result.success).toBe(true);
		const receipt = readReceipt(dir, 'recurrence-sweep.json');
		expectRedacted(receipt);
		expect(receipt.issueNumber).toBe(3953);
		expect(receipt.predicates).toEqual(['inspect issue-trace receipt writers']);
		const disposition = (
			receipt.dispositions as Array<Record<string, unknown>>
		)[0]!;
		const guardrail = receipt.guardrail as Record<string, unknown>;
		const relatedProblem = (
			receipt.relatedProblems as Array<Record<string, unknown>>
		)[0]!;
		expect(disposition.ref).toBe('src/tools/record-recurrence-sweep.ts');
		expect(disposition.note).toContain('retained context');
		expect(guardrail.description).toContain('reject persisted credential text');
		expect(guardrail.proof).toContain('after read-back');
		expect(relatedProblem.ref).toBe('#3952');
		expect(relatedProblem.note).toContain('preserved detail');

		const noDefectDir = makeTempDir('record-recurrence-clean-');
		const cleanResult = JSON.parse(
			await executeRecordRecurrenceSweep(
				{
					issueNumber: 3953,
					defectClass: 'no defect class',
					relatedProblems: [{ ref: '#3952' }],
					justification: `This documentation-only update quotes ${STRIPE_KEY} but changes no incorrect behavior.`,
				},
				noDefectDir,
			),
		);
		expect(cleanResult.success).toBe(true);
		const cleanReceipt = readReceipt(noDefectDir, 'recurrence-sweep.json');
		expect(cleanReceipt.defectClass).toBe('no defect class');
		expect(cleanReceipt.justification).toContain(
			'but changes no incorrect behavior.',
		);
		expectRedacted(cleanReceipt);
	});

	test('verbatim merge approval is redacted without changing its audit context', async () => {
		const dir = makeTempDir('record-merge-redaction-');
		const sha = 'a'.repeat(40);
		const result = JSON.parse(
			await executeRecordMergeApproval(
				{
					issueNumber: 3953,
					prHeadSha: sha,
					finalCriticReviewedCommit: sha,
					userApprovalVerbatim: `Approved to merge; quoted context ${GITHUB_TOKEN}; thanks.`,
				},
				dir,
			),
		);
		expect(result.success).toBe(true);
		const receipt = readReceipt(dir, 'merge-approval.json');
		expectRedacted(receipt);
		expect(receipt.issueNumber).toBe(3953);
		expect(receipt.prHeadSha).toBe(sha);
		expect(receipt.finalCriticReviewedCommit).toBe(sha);
		expect(receipt.userApprovalVerbatim).toContain('Approved to merge');
		expect(receipt.userApprovalVerbatim).toContain('thanks.');
	});

	test('branch freshness override redacts secrets while retaining failure prefix and gate permit', async () => {
		const dir = makeTempDir('record-freshness-redaction-');
		const credentialReason = `token=${'w'.repeat(481)}`;
		const result = JSON.parse(
			await executeRecordBranchFreshness(
				{
					issueNumber: 3953,
					freshness: `fetch-failed:${credentialReason}`,
					override: `I approve continuing after fetch failure; context ${STRIPE_KEY}.`,
				},
				dir,
			),
		);
		expect(result.success).toBe(true);
		expect(result.permits).toBe(true);
		const receipt = readReceipt(dir, 'branch-freshness.json');
		expectRedacted(receipt);
		expect(receipt.issueNumber).toBe(3953);
		expect(receipt.freshness as string).toMatch(/^fetch-failed:\S+$/);
		expect(receipt.freshness as string).not.toContain(credentialReason);
		expect((receipt.freshness as string).length).toBeLessThanOrEqual(500);
		expect(receipt.override as string).toContain('I approve continuing');
		expect(receipt.override as string).toContain('.');
		const deniedDir = makeTempDir('record-freshness-denied-');
		const denied = JSON.parse(
			await executeRecordBranchFreshness(
				{ issueNumber: 3953, freshness: `fetch-failed:${credentialReason}` },
				deniedDir,
			),
		);
		expect(denied.permits).toBe(false);
		expect(denied.message).toContain('fetch-failed:');
		expect(denied.message).not.toContain('w'.repeat(32));
	});

	test('the frozen census covers the five receipt writers with no deferrals', () => {
		const ratchet = fs.readFileSync(
			path.join(
				import.meta.dir,
				'..',
				'..',
				'..',
				'tests/unit/security/persisted-boundary-redaction-contract-3893-3915.test.ts',
			),
			'utf-8',
		);
		const census = ratchet.match(
			/const FREE_TEXT_CENSUS[^=]*=\s*\[([\s\S]*?)\];/,
		);
		const deferrals = ratchet.match(
			/const DEFERRED_RECORD_TOOLS[^=]*=\s*\[([\s\S]*?)\];/,
		);
		expect(census).not.toBeNull();
		for (const file of [
			'src/tools/record-implementation-review.ts',
			'src/tools/record-issue-reproduction.ts',
			'src/tools/record-recurrence-sweep.ts',
			'src/tools/record-merge-approval.ts',
			'src/tools/record-branch-freshness.ts',
		]) {
			expect(census?.[1]).toContain(file);
		}
		expect(deferrals).not.toBeNull();
		expect(deferrals?.[1].replace(/\/\/[^\n]*/g, '').trim()).toBe('');
	});
});
