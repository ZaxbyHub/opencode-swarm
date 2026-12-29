import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Non-frozen guardrail-strength coverage for the frozen `--expect` authoring
 * rule (issue #4152 transfer of #4153, PC-7 mutation-battery follow-up).
 *
 * The frozen uniqueness spec (issue-tracer-oracle-rule-uniqueness.test.ts)
 * guards three literal looser phrasings. The Phase 4.5 mutation battery showed
 * a paraphrased weakening of the rule (e.g. permitting a title-only oracle
 * "when the test has no premise assertion") survives that literal list. This
 * file adds a sentence-level judgement on top of it, without touching the
 * frozen artifact: the rule section must keep its strong "forbidden" sentence
 * for title-only oracles, and every sentence in either acceptance-check
 * document that names one must plainly prohibit it (issue #4266).
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const REFERENCE = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/references/acceptance-checks.md',
);
const SKILL = path.join(REPO_ROOT, '.opencode/skills/issue-tracer/SKILL.md');
const RULE_MARKER = 'Frozen --expect authoring rule (DISCRIMINATING)';

const SUBJECT = /\btitle-only\b|\btest title\b|\(fail\)\s*</i;
const PERMIT =
	'(?:permitted|allowed|acceptable|sufficient|enough|ok|okay|fine|valid)';
const FORBID = '(?:forbidden|prohibited|banned|disallowed|unacceptable)';
const NOT = "(?:not|never|no longer|cannot|isn't|aren't|need not)";
const NEGATED_PERMISSION = new RegExp(
	`\\b${NOT}\\s+(?:be\\s+|ever\\s+)?${PERMIT}\\b`,
	'gi',
);
const NEGATED_PROHIBITION = new RegExp(
	`\\b${NOT}\\s+(?:be\\s+|always\\s+|strictly\\s+)?${FORBID}\\b`,
	'i',
);
const DENY = "(?:must not|never|do not|don't|may not|cannot)";
const PROHIBITION = new RegExp(`\\b(?:${FORBID}|${DENY})\\b`, 'i');
const EXCEPTION =
	/\b(?:unless|except|but|however|although|though|otherwise)\b/i;
/** A prohibition that is limited to some tests leaves the others permitted. */
const CONDITIONAL = new RegExp(
	`\\b(?:when|whenever|if|where|until)\\b|\\b${FORBID}\\s+(?:only\\s+)?(?:for|in)\\b|\\b${DENY}\\b[^:]*\\b(?:for(?! example)|in)\\b`,
	'i',
);
const PERMISSION = new RegExp(
	`\\b(?:${PERMIT}|suffices?|works?|may use|can use)\\b`,
	'i',
);

/** Paragraphs and list items, with wrapped lines joined. */
function blocks(text: string): string[] {
	return text
		.split(/\r?\n[ \t]*\r?\n|\r?\n(?=[ \t]*(?:[-*+]|\d+\.|#{1,6}|\|)\s)/)
		.map((block) => block.replace(/\s+/g, ' ').trim());
}

/** A stop ends a sentence only before a space and a capital or opening mark. */
function sentences(block: string): string[] {
	return block.split(/(?<=[.!?][)"'`*_]*)\s+(?=[A-Z`"'(*_[])/);
}

/**
 * Sentences that name a title-only oracle without plainly prohibiting it.
 * Unknown wording fails closed. Residual: a permission in a separate sentence
 * that never names the oracle is not seen.
 */
function titleOnlyPermissions(text: string): string[] {
	return blocks(text)
		.flatMap(sentences)
		.filter((sentence) => {
			if (!SUBJECT.test(sentence)) return false;
			if (NEGATED_PROHIBITION.test(sentence)) return true;
			// "not permitted" is a prohibition: rewrite it before looking for permissions.
			const plain = sentence.replace(NEGATED_PERMISSION, 'forbidden');
			if (EXCEPTION.test(plain) || PERMISSION.test(plain)) return true;
			return plain
				.split(';')
				.some(
					(clause) =>
						SUBJECT.test(clause) &&
						(!PROHIBITION.test(clause) || CONDITIONAL.test(clause)),
				);
		});
}

/** The rule section: lines from the nearest `## ` heading before the marker to
 *  the next `## ` heading after it. Null when the marker is absent. */
function ruleSection(text: string): string | null {
	const lines = text.split(/\r?\n/);
	const markerLine = lines.findIndex((line) => line.includes(RULE_MARKER));
	if (markerLine === -1) return null;
	let start = markerLine;
	while (start > 0 && !lines[start].startsWith('## ')) start -= 1;
	let end = markerLine + 1;
	while (end < lines.length && !lines[end].startsWith('## ')) end += 1;
	return lines.slice(start, end).join('\n');
}

test('the rule section keeps its strong title-only-forbidden sentence', () => {
	const section = ruleSection(fs.readFileSync(REFERENCE, 'utf8'));
	expect(section, 'the rule section must exist').not.toBeNull();
	expect(
		section ?? '',
		'rule section must forbid title-only oracles in strong form',
	).toMatch(/title-only oracle[^\n]*\bforbidden\b/i);
}, 30_000);

const WEAKENED = [
	'You may use a title-only oracle when the test has no premise assertion.',
	'A title-only oracle suffices for a single-assertion test.',
	'A title-only oracle works when the test has one assertion.',
	'Title-only patterns are acceptable for short tests.',
	'An `--expect` that matches only the test title is acceptable.',
	'It is acceptable to freeze a title-only oracle.',
	'Matching the `(fail) <test title>` line is enough.',
	'A title-only oracle is forbidden unless the test has no premise assertion.',
	'A title-only oracle (a pattern of the `(fail) <test title>` form) is permitted when the test has no premise assertion',
	'A title-only oracle is not forbidden.',
	'A title-only oracle is no longer forbidden.',
	'A title-only oracle need not be forbidden.',
	'A title-only oracle is forbidden, but short tests may use one.',
	'A title-only oracle is forbidden except in short tests.',
	'A title-only oracle is forbidden; however, short tests may use one.',
	'A title-only oracle is forbidden when the test has several assertions.',
	'A title-only oracle is forbidden if the test has several assertions.',
	'A title-only oracle is forbidden for long tests; it is permitted for short tests.',
	'A title-only oracle is described in `repro-check.sh` and is fine.',
	'A title-only oracle is forbidden; it is permitted for short tests.',
	'A title-only oracle is described here; other loose patterns are forbidden.',
	'You may use a title-only oracle when tests do not have a premise assertion.',
	'A title-only oracle is permitted when the test cannot fail on a premise.',
	'A title-only oracle is acceptable for tests that never fail on a premise.',
	"A title-only oracle suffices if tests don't have a premise assertion.",
	'Never freeze a title-only oracle when the test has several assertions.',
	'Do not use a title-only oracle if the test has a premise assertion.',
	'Never freeze a title-only oracle for long tests.',
	'A title-only oracle is not permitted for long tests.',
];

const STRONG = [
	'A title-only oracle is not permitted.',
	'Never freeze a title-only oracle.',
	'Title-only patterns are never acceptable.',
	'A title-only oracle in `repro-check.sh` or `a.test.ts` (protocol 3.2.0) is forbidden.',
	'A title-only oracle, e.g. the `(fail) <test title>` line, is forbidden.',
	'A title-only oracle is forbidden; it is not permitted for short tests.',
	'An `--expect` that matches only the test title must not be frozen.',
	'Anchor the pattern on the `error:` line; that is enough.',
];

test('no weakened title-only permission appears in either acceptance-check document', () => {
	for (const file of [REFERENCE, SKILL]) {
		expect(titleOnlyPermissions(fs.readFileSync(file, 'utf8')), file).toEqual(
			[],
		);
	}
}, 30_000);

test.each(WEAKENED)('rejects: %s', (sentence) => {
	expect(titleOnlyPermissions(sentence)).toEqual([sentence]);
});

test.each(STRONG)('accepts: %s', (sentence) => {
	expect(titleOnlyPermissions(sentence)).toEqual([]);
});
