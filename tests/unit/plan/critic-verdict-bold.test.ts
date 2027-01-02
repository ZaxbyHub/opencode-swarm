/**
 * Issue #4390 (AC2): bold marks around the verdict label, the verdict, or both
 * do not hide the only verdict of an answer. Other decorations stay refused.
 */
import { describe, expect, test } from 'bun:test';
import { extractPlanCriticVerdict } from '../../../src/plan/critic-approval';

const TOKENS = ['APPROVED', 'NEEDS_REVISION', 'REJECTED'] as const;

describe.each([...TOKENS])('bold verdict formats: %s (#4390 AC2)', (token) => {
	test.each([
		['the verdict', `VERDICT: **${token}**`],
		['the label with its colon', `**VERDICT:** ${token}`],
		['the label without its colon', `**VERDICT**: ${token}`],
		['the full line', `**VERDICT: ${token}**`],
		['the label with its colon, and the verdict', `**VERDICT:** **${token}**`],
		['the label, and the verdict', `**VERDICT**: **${token}**`],
	])('bold marks around %s', (_name, line) => {
		expect(extractPlanCriticVerdict(line)).toBe(token);
		expect(
			extractPlanCriticVerdict(
				`PLAN REVIEW:\r\nReasoning: done.\r\n\r\n${line}\r\nCONFIDENCE: HIGH\r\n`,
			),
		).toBe(token);
	});
});

describe('bold marks that are not in closed pairs (#4390)', () => {
	const HALF_BOLD = [
		['token, not closed', (t: string) => `VERDICT: **${t}`],
		['token, not opened', (t: string) => `VERDICT: ${t}**`],
		['label, not closed', (t: string) => `**VERDICT: ${t}`],
		['label with its colon, not opened', (t: string) => `VERDICT:** ${t}`],
		['label without its colon, not opened', (t: string) => `VERDICT**: ${t}`],
		['label closed, token not opened', (t: string) => `**VERDICT**: ${t}**`],
		['label closed, token not closed', (t: string) => `**VERDICT:** **${t}`],
		['label not closed, token bold', (t: string) => `**VERDICT: **${t}**`],
	] as const;

	test.each(HALF_BOLD)('%s: no approval', (_name, line) => {
		expect(extractPlanCriticVerdict(line('APPROVED'))).toBeNull();
	});

	test.each(HALF_BOLD)('%s: still blocks an approval', (_name, line) => {
		for (const token of ['REJECTED', 'NEEDS_REVISION']) {
			expect(
				extractPlanCriticVerdict(`${line(token)}\n\nVERDICT: APPROVED`),
			).toBeNull();
		}
	});
});

describe('bold marks do not widen other formats (#4390)', () => {
	test.each([
		['trailing prose', 'VERDICT: APPROVED - sound'],
		['bold verdict with trailing prose', 'VERDICT: **APPROVED** - sound'],
		['heading', '## VERDICT: APPROVED'],
		['bold in a heading', '## **VERDICT:** APPROVED'],
		['list', '- **VERDICT:** APPROVED'],
		['template', 'VERDICT: APPROVED | NEEDS_REVISION | REJECTED'],
		['bold template', '**VERDICT:** APPROVED | NEEDS_REVISION | REJECTED'],
		['partial token', 'VERDICT: APPROV'],
		['bold partial token', 'VERDICT: **APPROV**'],
		['bold marks inside the token', 'VERDICT: **APPROV**ED'],
		['italic verdict', 'VERDICT: *APPROVED*'],
		['struck out verdict', 'VERDICT: ~~APPROVED~~'],
		['bold token without a label', 'The plan is sound.\n\n**APPROVED**'],
		['quoted', '> **VERDICT:** APPROVED'],
		['indented', 'Example:\n\n    **VERDICT:** APPROVED'],
		['two bold verdicts', '**VERDICT:** APPROVED\n\n**VERDICT:** REJECTED'],
	])('%s is not an approval', (_name, answer) => {
		expect(extractPlanCriticVerdict(answer)).toBeNull();
	});
});
