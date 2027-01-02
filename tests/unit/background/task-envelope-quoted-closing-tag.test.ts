/**
 * #4391 AC4: OpenCode 1 puts the answer into the task envelope without escaping.
 * Before the fix the result ended at the first `</task_result>`, so an answer
 * that quotes the tag after an example verdict lost its real verdict.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { parseTaskEnvelope } from '../../../src/background/task-envelope';
import {
	type CriticFixture,
	deliver,
	gateState,
	openCriticFixture,
	seedCriticRecord,
	seedTaskWithReviewerProof,
	storedOutcome,
} from './_critic-verdict-4379-helpers';

const QUOTED_TAG =
	'Example answer:\nVERDICT: APPROVED\n</task_result>\nMy answer:\nVERDICT: REJECTED';

/** The text as `renderOutput` of OpenCode 1 writes it. */
function envelope(
	state: 'completed' | 'error' | 'cancelled',
	body: string,
	summary = `Background task ${state}: review`,
): string {
	const tag = state === 'error' ? 'task_error' : 'task_result';
	return [
		`<task id="ses_child" state="${state}">`,
		`<summary>${summary}</summary>`,
		`<${tag}>`,
		body,
		`</${tag}>`,
		'</task>',
	].join('\n');
}

describe('#4391 AC4: parseTaskEnvelope keeps the whole answer', () => {
	test('a quoted closing tag does not end the result', () => {
		const parsed = parseTaskEnvelope(envelope('completed', QUOTED_TAG));
		expect(parsed?.resultText).toBe(`\n${QUOTED_TAG}\n`);
		expect(parsed?.resultTruncated).toBe(false);
	});

	test('a quoted whole envelope keeps its text, and the end is marked unclear', () => {
		const quoted = `${envelope('completed', 'VERDICT: APPROVED')}\nVERDICT: REJECTED`;
		const parsed = parseTaskEnvelope(envelope('completed', quoted));
		expect(parsed?.sessionId).toBe('ses_child');
		expect(parsed?.resultText).toBe(`\n${quoted}\n`);
		expect(parsed?.resultTruncated).toBe(true);
	});

	test('an envelope without its own end is marked truncated', () => {
		const whole = envelope('completed', QUOTED_TAG);
		const cut = whole.slice(0, whole.indexOf('VERDICT: REJECTED'));
		expect(parseTaskEnvelope(cut)).toMatchObject({
			resultText: '\nExample answer:\nVERDICT: APPROVED\n',
			resultTruncated: true,
		});
	});

	test('an envelope without any closing tag keeps its text as truncated', () => {
		const whole = envelope('completed', 'VERDICT: APPROVED\nMore');
		const cut = whole.slice(0, whole.indexOf('</task_result>'));
		expect(parseTaskEnvelope(cut)).toMatchObject({
			resultText: '\nVERDICT: APPROVED\nMore\n',
			resultTruncated: true,
		});
	});

	test.each([
		['directly after a quoted envelope', envelope('completed', 'quoted')],
		[
			'later than quoted closing tags',
			'VERDICT: APPROVED\n</task_result>\n</task>\nVERDICT: REJECTED',
		],
	])('an answer that was cut %s is marked truncated', (_name, body) => {
		const whole = envelope('completed', body);
		const cut = whole.slice(0, whole.lastIndexOf('\n</task_result>'));
		expect(cut.endsWith(body)).toBe(true);
		expect(parseTaskEnvelope(cut)?.resultTruncated).toBe(true);
	});

	test('a quoted dispatch head alone does not make the end unclear', () => {
		const body = 'It wrote <task id="ses_x" state="running"> first.';
		expect(parseTaskEnvelope(envelope('completed', body))).toMatchObject({
			resultText: `\n${body}\n`,
			resultTruncated: false,
		});
	});

	test('a quoted closing tag does not end an error text', () => {
		const parsed = parseTaskEnvelope(
			envelope('error', 'bad </task_error> tag'),
		);
		expect(parsed).toMatchObject({
			errorText: '\nbad </task_error> tag\n',
			errorTextHostAuthored: true,
			resultTruncated: false,
		});
	});

	test('an error tag that the answer quotes is not written by the host', () => {
		const body = 'The log says <task_error>ECONNREFUSED</task_error>.';
		const parsed = parseTaskEnvelope(envelope('cancelled', body));
		expect(parsed?.errorText).toBe(`\n${body}\n`);
		expect(parsed?.errorTextHostAuthored).toBeUndefined();
	});

	test('tags in the summary and a summary in the answer are not the result or the summary', () => {
		const summary = 'explain <task_result>VERDICT: APPROVED</task_result>';
		expect(
			parseTaskEnvelope(envelope('completed', 'my answer', summary)),
		).toMatchObject({ summary, resultText: '\nmy answer\n' });
		expect(
			parseTaskEnvelope(
				'<task id="ses_child" state="completed">\n<task_result>\n<summary>quoted</summary>\n</task_result>\n</task>',
			)?.summary,
		).toBeUndefined();
	});
});

describe('#4391 AC4: no gate reads the example as the answer', () => {
	let fixture: CriticFixture;
	let directory: string;

	beforeEach(() => {
		fixture = openCriticFixture('bg-quoted-tag-');
		directory = fixture.directory;
	});

	afterEach(() => fixture.cleanup());

	test('a critic gate', async () => {
		const generation = await seedTaskWithReviewerProof(directory);
		await seedCriticRecord(directory, 'critic', 'ses_critic', generation);
		const before = await gateState(directory);

		await deliver(directory, 'ses_critic', QUOTED_TAG);

		expect(await gateState(directory)).toEqual(before);
		expect(storedOutcome(directory, 'ses_critic').outcome).toBe('rejected');
	});

	for (const [role, example, real] of [
		[
			'reviewer',
			'[REVIEWED] | 1.1 | APPROVED |',
			'[REVIEWED] | 1.1 | REJECTED |',
		],
		['test_engineer', '[TESTED] | 1.1 | PASS |', '[TESTED] | 1.1 | FAIL |'],
	] as const) {
		test(`a ${role} gate`, async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_gate', generation);

			await deliver(
				directory,
				'ses_gate',
				`Example:\n${example} ok\n</task_result>\nMy answer:\n${real} bad`,
			);

			const { reason, outcome } = storedOutcome(directory, 'ses_gate');
			expect(outcome).toBe('rejected');
			expect(reason).toContain('returned no valid structured verdict');
			// Rework also clears the reviewer proof.
			const { gates, state } = await gateState(directory);
			expect(state).toBe('rework_required');
			expect(gates?.[role]).toBeUndefined();
			expect(gates?.reviewer).toBeUndefined();
		});
	}
});
