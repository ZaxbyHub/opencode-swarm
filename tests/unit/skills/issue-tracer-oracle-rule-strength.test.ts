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
 * file adds the generalized regex family on top of it, without touching the
 * frozen artifact: the rule section must keep its strong "forbidden" sentence
 * for title-only oracles, and no negated/weakened title-only permission may
 * appear in either acceptance-check document.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const REFERENCE = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/references/acceptance-checks.md',
);
const SKILL = path.join(REPO_ROOT, '.opencode/skills/issue-tracer/SKILL.md');
const RULE_MARKER = 'Frozen --expect authoring rule (DISCRIMINATING)';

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

test('no weakened title-only permission appears in either acceptance-check document', () => {
	const reference = fs.readFileSync(REFERENCE, 'utf8');
	const skill = fs.readFileSync(SKILL, 'utf8');
	// Any "title-only oracle(s) is/are <permission>" construction, in any
	// wording, competes with the frozen rule and must not ship.
	const WEAKENING =
		/title-only oracle[s]?\b[^.\n]*\b(is|are|may be|can be|remains?|stays?)\b[^.\n]*\b(permitted|allowed|acceptable|sufficient|enough|ok|fine)\b/i;
	const targetDiagnostic =
		/matching the test title\b[^.\n]*\b(is|are)\b[^.\n]*\b(sufficient|acceptable|permitted|allowed|enough)\b/i;
	expect(
		WEAKENING.test(reference),
		'the reference must not permit title-only oracles in any wording',
	).toBe(false);
	expect(
		targetDiagnostic.test(reference),
		'the reference must not call title matching sufficient in any wording',
	).toBe(false);
	expect(
		WEAKENING.test(skill),
		'SKILL.md must not permit title-only oracles in any wording',
	).toBe(false);
	expect(
		targetDiagnostic.test(skill),
		'SKILL.md must not call title matching sufficient in any wording',
	).toBe(false);
}, 30_000);

test('the M5 battery mutant wording is rejected by this guard', () => {
	// Self-proof of the guard's bite: the exact mutant phrasing that survived
	// the frozen literal list must be caught by the regex family.
	const mutant =
		'A title-only oracle (a pattern of the `(fail) <test title>` form) is permitted when the test has no premise assertion';
	const WEAKENING =
		/title-only oracle[s]?\b[^.\n]*\b(is|are|may be|can be|remains?|stays?)\b[^.\n]*\b(permitted|allowed|acceptable|sufficient|enough|ok|fine)\b/i;
	expect(WEAKENING.test(mutant), 'the documented M5 mutant must match').toBe(
		true,
	);
}, 30_000);
