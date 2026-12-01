/**
 * The HIDDEN-PLACEMENT legs of the guidance pin.
 *
 * A leg puts the guidance somewhere a reader would NOT see it - a
 * heading, a quotation, a comment, a code fence, a raw HTML block, a
 * hidden container - and requires the pin to reject it.
 *
 * The legs live HERE, and not in the battery, because the battery is
 * under FR-006's 500-line cap and the table is its bulk. A helper is
 * exempt from that cap, and the legs are DATA: the battery keeps the
 * loop that runs them and the assertions that grade them.
 *
 * The battery is `tests/unit/skills/writing-tests-mock-restore-mutations-hidden.test.ts`;
 * the shared harness is `tests/helpers/mock-restore-kill-criterion.ts`.
 */
import { SKILL_REL, SKILL_TEST } from './mock-restore-kill-criterion';

type Mutation = {
	label: string;
	expected: 'caught' | 'survives';
	/** For 'caught': the pin test that MUST fail. */
	expectFail?: string;
	/**
	 * For 'caught': a phrase the failure's own diagnostic MUST carry, so the
	 * leg proves WHICH placement it exercised. Without it, a leg that mutated
	 * the wrong thing would still fail the right test and be credited.
	 */
	expectDiagnostic?: string;
	/**
	 * The files this leg must change, and no others. A leg that edits nothing
	 * would otherwise be credited, and an edit to a file the leg does not
	 * claim would slip by unremarked.
	 */
	expectChangedFiles?: string[];
	/**
	 * An OPTIONAL assertion about what the leg DID, beyond the pin failing.
	 * It runs where the mutated files are in hand, so it reads the ACTUAL
	 * content: a leg that applied ANOTHER placement would otherwise be
	 * credited for the placement it did not exercise.
	 */
	expectApplied?: (files: Map<string, string>) => void;
	apply: (files: Map<string, string>) => void;
};

function replaceOnce(text: string, old: string, next: string): string {
	if (text.split(old).length - 1 !== 1) {
		throw new Error(`expected exactly one occurrence of ${old.slice(0, 40)}`);
	}
	return text.replace(old, next);
}

export const MUTATIONS: Mutation[] = [
	{
		// The pin requires the statement to live in PROSE. Turning the whole
		// limitation paragraph into a HEADING keeps every fragment present in
		// the file but reduces the guidance to a title - and the pin must
		// catch that, or the guidance could be replaced by a heading that
		// merely quotes it.
		label: 'skill: move the limitation paragraph into an HTML attribute',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		// The marker itself moves into the attribute, so the pin cannot find
		// the paragraph any more: the exactly-one guard is what fails, and
		// the leg proves the placement is caught.
		expectDiagnostic: 'expected exactly one paragraph containing',
		apply: (f) => {
			const original = f.get(SKILL_REL) ?? '';
			const start = original.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = original.indexOf('\n', start);
			const limitation = original.slice(start, end);
			f.set(
				SKILL_REL,
				`${original.slice(0, start)}<span data-note="${limitation}">No test-authoring rule here.</span>${original.slice(end)}`,
			);
		},
	},
	{
		// The attribute's opening tag SPANS two lines, so no single
		// line carries a complete tag. A scanner that stripped tags
		// per LINE left the whole limitation searchable, and the pin
		// passed.
		label:
			'skill: move the limitation paragraph into a MULTI-LINE HTML attribute',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'expected exactly one paragraph containing',
		apply: (f) => {
			const original = f.get(SKILL_REL) ?? '';
			const start = original.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = original.indexOf('\n', start);
			const limitation = original.slice(start, end);
			const split = limitation.indexOf(' `mock.restore()`');
			const head = limitation.slice(0, split);
			const tail = limitation.slice(split);
			f.set(
				SKILL_REL,
				`${original.slice(0, start)}<span data-note="${head}\n${tail}">No test-authoring rule here.</span>${original.slice(end)}`,
			);
		},
	},
	{
		// A fence whose CLOSERS are indented by four spaces: CommonMark
		// keeps the fence open, so the guidance stays inside it and
		// renders as code. A scanner that trimmed the delimiter
		// before deciding would close the fence there and accept the
		// guidance as prose.
		label:
			'skill: hide the limitation paragraph in a fence with INDENTED closers',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'expected exactly one paragraph containing',
		apply: (f) => {
			const original = f.get(SKILL_REL) ?? '';
			const start = original.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = original.indexOf('\n', start);
			const limitation = original.slice(start, end);
			f.set(
				SKILL_REL,
				`${original.slice(0, start)}\`\`\`\n    \`\`\`\n${limitation}\n    \`\`\`\n\`\`\`\n${original.slice(end)}`,
			);
		},
		expectApplied: (f) => {
			const applied = f.get(SKILL_REL) ?? '';
			// The indented CLOSER that immediately follows the limitation LINE:
			// a leg that fenced something else - or that left the limitation
			// outside the fence - is caught.
			const start = applied.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = applied.indexOf('\n', start);
			const limitation = applied.slice(start, end);
			const indentedCloser = '\n    ' + '```' + '\n';
			expect(applied).toContain(limitation + indentedCloser);
		},
	},
	{
		// A hidden container whose OPENING TAG SPANS two lines: the
		// per-line scan never opened it, so the guidance inside it
		// stayed operative and the pin passed.
		label:
			'skill: hide the limitation paragraph in a SPLIT-TAG hidden container',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const original = f.get(SKILL_REL) ?? '';
			const start = original.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = original.indexOf('\n', start);
			const limitation = original.slice(start, end);
			f.set(
				SKILL_REL,
				`${original.slice(0, start)}<div\n hidden>\n\n${limitation}\n\n</div>\n${original.slice(end)}`,
			);
		},
		// The leg exercises a SPLIT container: the check reads the applied
		// text, so a leg that applied another placement - one that does
		// not split the tag - is caught. The opener that immediately WRAPS
		// the limitation is what makes the placement this one.
		expectApplied: (f) => {
			const applied = f.get(SKILL_REL) ?? '';
			expect(applied).toContain(
				'<div\n hidden>\n\n**Additional critical limitation',
			);
		},
	},
	{
		// A raw HTML block whose OPENER sits at a list item content
		// indentation: the guidance inside it is not prose a reader sees.
		label:
			'skill: hide the limitation paragraph in a LIST-CONTAINED raw HTML block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'expected exactly one paragraph containing',
		apply: (f) => {
			const original = f.get(SKILL_REL) ?? '';
			const start = original.indexOf(
				'**Additional critical limitation (Bun v1.3.11):**',
			);
			const end = original.indexOf('\n', start);
			const limitation = original.slice(start, end);
			f.set(
				SKILL_REL,
				`${original.slice(0, start)}-   Example\n    <pre>\n\n${limitation}\n\n</pre>\n${original.slice(end)}`,
			);
		},
		expectApplied: (f) => {
			const applied = f.get(SKILL_REL) ?? '';
			expect(applied).toContain('    <pre>');
		},
	},
	{
		label: 'skill: turn the limitation paragraph into a HEADING',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is not operative prose (it is a heading)',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'**Additional critical limitation (Bun v1.3.11):**',
					'## Additional critical limitation (Bun v1.3.11):',
				),
			),
	},
	{
		// CommonMark renders FOUR-SPACE-indented code as a code block. The
		// indentation was discarded, so a guidance paragraph indented under a
		// blank line arrived as prose while rendering as CODE.
		label: 'skill: hide the limitation paragraph in an INDENTED code block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'the marker is inside an indented code block',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '', `    ${lines[i] ?? ''}`);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A block quote may INTERRUPT a preceding paragraph. The quotation was
		// merged into the preceding prose, so the paragraph started with the
		// prose rather than `>`, and the quotation check accepted it.
		label: 'skill: quote the limitation paragraph after a prose line',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'is not operative prose (it is a quotation): > **Additional critical limitation',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, 'An ordinary prose line.', `> ${lines[i] ?? ''}`);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A block quote's paragraph may continue WITHOUT the `>`, so an
		// unmarked line right after a quotation is still part of it. Treating
		// that line as fresh prose would accept guidance that is quoted
		// material.
		label: 'skill: quote the limitation paragraph as a lazy continuation',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic:
			'is not operative prose (it is a quotation): > An introductory quotation.',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '> An introductory quotation.', lines[i] ?? '');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A `<div hidden>` renders its contents invisible to a reader while
		// CommonMark still renders the Markdown inside it as a prose paragraph.
		label: 'skill: hide the limitation paragraph in a HIDDEN HTML container',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<div hidden>', '', lines[i] ?? '', '', '</div>');
			f.set(SKILL_REL, lines.join('\n'));
		},
		// The opener that immediately WRAPS the limitation: this leg places a
		// SAME-LINE `<div hidden>`, and the SPLIT-TAG leg places a split one.
		// A leg that applied the other placement would be credited for this
		// one, so the applied text is asserted.
		expectApplied: (f) => {
			const applied = f.get(SKILL_REL) ?? '';
			expect(applied).toContain(
				'<div hidden>\n\n**Additional critical limitation',
			);
		},
	},
	{
		// A RAW HTML BLOCK's content is not rendered as Markdown, so guidance
		// inside one is not guidance - but the helper tracked HTML COMMENTS
		// only, so the block's contents looked like ordinary prose.
		label: 'skill: hide the limitation paragraph in a RAW HTML BLOCK',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'the marker is inside a raw HTML block',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<script>', '', lines[i] ?? '', '', '</script>');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A TILDE fence is a valid Markdown code fence, and only the backtick
		// form was recognised - so a guidance paragraph wrapped in `~~~` read
		// as prose while rendering as example code.
		label: 'skill: hide the limitation paragraph in a TILDE-FENCED code block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'the marker is inside a ~~~ fenced code block',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '~~~', lines[i] ?? '', '~~~');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// An HTML COMMENT is invisible to a reader. Commenting the guidance
		// out keeps every fragment present in the file and would satisfy the
		// pin if it only checked that the fragments are somewhere - so the
		// pin must reject a hidden placement.
		label: 'skill: hide the limitation paragraph in an HTML COMMENT',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside an HTML comment',
		apply: (f) =>
			f.set(
				SKILL_REL,
				replaceOnce(
					f.get(SKILL_REL) ?? '',
					'**Additional critical limitation (Bun v1.3.11):**',
					'<!-- **Additional critical limitation (Bun v1.3.11):**',
				),
			),
	},
	{
		// A comment may open on one line, span a blank line, and close several
		// paragraphs later. The guidance paragraph then carries NEITHER
		// delimiter, so the pin has to track the comment state across the
		// boundary rather than deciding from the paragraph alone.
		label:
			'skill: hide the limitation paragraph in a MULTI-PARAGRAPH HTML comment',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside an HTML comment',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<!--', '', lines[i] ?? '', '', '-->');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// One line can close one comment and open another: the `-->` ends the
		// first and the `<!--` starts the second, so the guidance that follows
		// is inside the SECOND comment. The delimiters have to be processed in
		// ORDER, not one per line.
		label:
			'skill: hide the limitation paragraph in a comment RE-OPENED on a closing line',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside an HTML comment',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '<!--', '', '--> <!--', '', lines[i] ?? '', '', '-->');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// CommonMark accepts a BACKTICK fence as well as a tilde fence, and the
		// backtick form is the common one - so a guidance paragraph wrapped in
		// ``` would read as prose while rendering as example code.
		label:
			'skill: hide the limitation paragraph in a BACKTICK-FENCED code block',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'the marker is inside a ``` fenced code block',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, '```', lines[i] ?? '', '```');
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A container opened AND CLOSED on the SAME line hides the text
		// between its tags just as a multi-line one does - but the container
		// stack is popped before the line ends, so a scanner that only reads
		// the stack cannot see that the guidance was hidden.
		label:
			'skill: hide the limitation paragraph in a SAME-LINE hidden container',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(i, 1, `<span hidden>${lines[i] ?? ''}</span>`);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// A REAL hidden tag on a line that also carries a COMMENT still opens
		// its container: the comment masks the comment's content, not the rest
		// of the line. Skipping the whole scan for such a line left the
		// guidance after it visible.
		label:
			'skill: hide the limitation paragraph in a hidden container whose tag shares a line with a comment',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(
				i,
				1,
				'<div hidden><!-- a note -->',
				'',
				lines[i] ?? '',
				'',
				'</div>',
			);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// CommonMark: a closing fence may carry only whitespace after it, so a
		// line reading "``` not a closing fence" leaves the block OPEN - and
		// treating it as a closer would expose whatever the fence was hiding.
		label:
			'skill: hide the limitation paragraph in a fence closed by a line with TRAILING TEXT',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'the marker is inside a ``` fenced code block',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(
				i,
				1,
				'```',
				'``` not a closing fence',
				lines[i] ?? '',
				'```',
			);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
	{
		// An ordinary container of the SAME NAME can sit inside a hiding one.
		// The inner `</div>` must close the container it opened - not the
		// hiding one - or the guidance that follows is treated as visible while
		// it is still inside the hidden container.
		label:
			'skill: hide the limitation paragraph in a NESTED hidden HTML container',
		expected: 'caught',
		expectFail: SKILL_TEST,
		expectChangedFiles: [SKILL_REL],
		expectDiagnostic: 'is inside a hidden HTML container',
		apply: (f) => {
			const lines = (f.get(SKILL_REL) ?? '').split('\n');
			const i = lines.findIndex((l) =>
				l.includes('**Additional critical limitation (Bun v1.3.11):**'),
			);
			if (i < 0) throw new Error('limitation paragraph not found');
			lines.splice(
				i,
				1,
				'<div hidden>',
				'',
				'<div>',
				'',
				'</div>',
				'',
				lines[i] ?? '',
				'',
				'</div>',
			);
			f.set(SKILL_REL, lines.join('\n'));
		},
	},
];
