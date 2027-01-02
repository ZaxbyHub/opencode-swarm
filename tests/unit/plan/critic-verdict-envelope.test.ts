/**
 * Issue #4390: a foreground answer reaches the verdict parser inside its task
 * envelope. The OpenCode 2 adapter writes the envelope without line breaks, so
 * the first and the last line of the answer were not read as lines. These
 * tests use the real renderer: the parser keeps its own copy of the envelope
 * and truncation patterns, and a drift must turn a test red.
 */
import { describe, expect, test } from 'bun:test';
import { renderV1TaskEnvelopeFromV2 } from '../../../src/host/v2/hooks';
import { extractPlanCriticVerdict } from '../../../src/plan/critic-approval';

const APPROVED = 'VERDICT: APPROVED';
const REJECTED = 'VERDICT: REJECTED';
const FENCE = '```';
const LONG_TEXT = 'The plan is long.\n'.repeat(1_200); // over 20,000 characters

function v2(inner: string): string {
	return renderV1TaskEnvelopeFromV2({
		sessionID: 'ses_1',
		state: 'completed',
		inner,
	});
}

function v1(inner: string, state = 'completed', eol = '\n'): string {
	return [
		`<task id="ses_1" state="${state}">`,
		'<task_result>',
		inner,
		'</task_result>',
		'</task>',
	].join(eol);
}

describe('the answer in an OpenCode 2 envelope is read like a bare answer', () => {
	test.each([
		[
			'fenced approval, no final verdict',
			`${FENCE}\n${APPROVED}\n${FENCE}\nNo final verdict yet.`,
			null,
		],
		[
			'fenced approval, then a rejection',
			`${FENCE}\n${APPROVED}\n${FENCE}\n${REJECTED}`,
			'REJECTED',
		],
		['all of it in a fence', `${FENCE}\n${APPROVED}\n${FENCE}`, null],
		[
			'fenced rejection, then an approval',
			`${FENCE}\n${REJECTED}\n${FENCE}\n${APPROVED}`,
			'APPROVED',
		],
		['only an approval', APPROVED, 'APPROVED'],
		['only a rejection', REJECTED, 'REJECTED'],
		[
			'approval on the last line',
			`PLAN REVIEW:\nSound.\n${APPROVED}`,
			'APPROVED',
		],
		[
			'approval first, long but not cut',
			`${APPROVED}\n${LONG_TEXT.slice(0, 19_000)}`,
			'APPROVED',
		],
	] as const)('%s', (_name, answer, verdict) => {
		expect(extractPlanCriticVerdict(v2(answer))).toBe(verdict);
		// The adapter hands the gate an object, not the bare text.
		expect(extractPlanCriticVerdict({ output: v2(answer) })).toBe(verdict);
	});
});

describe('envelopes that the answer quotes', () => {
	const DOUBT = 'I do not agree. The plan has gaps.';

	// A parser that reads everything between the first opening tag and the last
	// closing tag as one answer approves this text.
	test('two quoted one-line envelopes with a retraction between them', () => {
		const answer = `${v2(`${APPROVED}\n`)}\n\n${DOUBT}\n\n${v2('other')}`;
		expect(extractPlanCriticVerdict(answer)).toBeNull();
	});

	// Known limit, the same before #4390: a prose retraction does not count, and
	// a quoted multi-line envelope has its approval on a line of its own.
	test('the same with a multi-line first quote is still an approval', () => {
		const answer = `${v1(APPROVED)}\n\n${DOUBT}\n\n${v2('other')}`;
		expect(extractPlanCriticVerdict(answer)).toBe('APPROVED');
	});

	test('the adapter escapes quoted tags, so its envelope is unwrapped', () => {
		const quoting = v2(`${v2('other')}\n\n${DOUBT}\n${REJECTED}`);
		expect(quoting.match(/<task_result>/g)).toHaveLength(1);
		expect(extractPlanCriticVerdict(quoting)).toBe('REJECTED');
		expect(extractPlanCriticVerdict(v2(`${v2('other')}\n\n${APPROVED}`))).toBe(
			'APPROVED',
		);
	});
});

describe('an envelope that cannot prove a verdict', () => {
	test('a cut answer is refused: the rejection can be in the lost part', () => {
		const cut = v2(`${APPROVED}\n${LONG_TEXT}${REJECTED}`);
		expect(cut).not.toContain(REJECTED);
		expect(extractPlanCriticVerdict(cut)).toBeNull();
	});

	test('an envelope without its closing tag was cut by the host', () => {
		const whole = v1(`${APPROVED}\n${LONG_TEXT}${REJECTED}`);
		const cut = `${whole.slice(0, 10_000)}\n\n...output truncated...`;
		expect(extractPlanCriticVerdict(cut)).toBeNull();
	});

	test.each([
		['the outer closing tag is cut off', `${APPROVED}\n</task_result>\n`],
		[
			'the outer closing tag is cut in the middle',
			`${APPROVED}\n</task_result>\n</ta`,
		],
		[
			'the cut answer quotes only the inner closing tag',
			`${APPROVED}\nThe worker must write </task_result> at the end.\nMore`,
		],
	])('%s', (_name, rest) => {
		const cut = `<task id="ses_1" state="completed">\n<task_result>\n${rest}`;
		expect(extractPlanCriticVerdict(cut)).toBeNull();
		expect(
			extractPlanCriticVerdict(`${cut}\n\n...output truncated...`),
		).toBeNull();
	});

	test.each([
		['with a summary, cut', '<summary>Done</summary>\n<task_result>\n'],
		['without a result tag', ''],
	])('a completed envelope %s', (_name, start) => {
		const cut = `<task id="ses_1" state="completed">\n${start}${APPROVED}\n`;
		expect(extractPlanCriticVerdict(cut)).toBeNull();
		expect(extractPlanCriticVerdict(`${cut}</task>`)).toBeNull();
	});

	// Known limit: the quoted tags look like the end of the envelope.
	test('a cut answer that quotes both closing tags is still read', () => {
		const whole = v1(
			`${APPROVED}\n</task_result>\n</task>\n${LONG_TEXT}${REJECTED}`,
		);
		expect(extractPlanCriticVerdict(whole.slice(0, 10_000))).toBe('APPROVED');
	});

	test.each([
		'error',
		'cancelled',
		'running',
	])('a multi-line %s envelope is refused', (state) => {
		expect(extractPlanCriticVerdict(v1(APPROVED, state))).toBeNull();
	});
});

describe('controls: these verdicts do not change', () => {
	test.each([
		['LF', '\n'],
		['CRLF', '\r\n'],
	])('OpenCode 1 envelope with %s', (_name, eol) => {
		const answer = `PLAN REVIEW:${eol}${APPROVED}`;
		expect(extractPlanCriticVerdict(v1(answer, 'completed', eol))).toBe(
			'APPROVED',
		);
	});

	test('a whole OpenCode 2 envelope with text after it', () => {
		const answer = `${v2(`Review.\n${APPROVED}\nDone.`)}\n\nA note.`;
		expect(extractPlanCriticVerdict(answer)).toBe('APPROVED');
	});

	test('a whole envelope with a summary', () => {
		const whole = v1(APPROVED).replace(
			'<task_result>',
			'<summary>Done</summary>\n<task_result>',
		);
		expect(whole).toContain('<summary>');
		expect(extractPlanCriticVerdict(whole)).toBe('APPROVED');
	});

	test('a whole OpenCode 1 envelope with text after it', () => {
		expect(extractPlanCriticVerdict(`${v1(APPROVED)}\n\nA note.`)).toBe(
			'APPROVED',
		);
	});

	test.each([
		[
			'a quoted envelope and a labelled retraction',
			`${v1(APPROVED)}\n\n${REJECTED}`,
		],
		[
			'a quoted one-line envelope and a retraction in prose',
			`${v2(`${APPROVED}\n`)}\n\nI do not agree with this.`,
		],
		['an envelope in the envelope', v1(v2(APPROVED))],
		[
			'text after the envelope, rejection on its first line',
			`${v2(`${REJECTED} - gaps\n\n${APPROVED}\nend`)}\nnote`,
		],
	])('%s is not an approval', (_name, answer) => {
		expect(extractPlanCriticVerdict(answer)).toBeNull();
	});
});
