import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Frozen acceptance check for the uniqueness of the frozen-`--expect`
 * authoring rule (issue #4153, AC7). RED at base, GREEN after the fix.
 *
 * AC7: the issue-tracer acceptance-check documents at the fix head contain
 *      exactly ONE statement of that authoring rule and no competing looser
 *      statement. The rule complements the DISCRIMINATING class definition;
 *      it never replaces it.
 *
 * Documents scanned: the acceptance-check reference and the issue-tracer
 * SKILL.md.
 */
const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const REFERENCE = path.join(
	REPO_ROOT,
	'.opencode/skills/issue-tracer/references/acceptance-checks.md',
);
const SKILL = path.join(REPO_ROOT, '.opencode/skills/issue-tracer/SKILL.md');
const RULE_MARKER = 'Frozen --expect authoring rule (DISCRIMINATING)';
/** Phrasings that would state the rule loosely, competing with the rule. */
const LOOSER_PHRASINGS = [
	'any failure of the named test satisfies',
	'title-only oracles are acceptable',
	'matching the test title is sufficient',
];

/** Count non-overlapping occurrences of a literal in a text. */
function countOccurrences(text: string, needle: string): number {
	let count = 0;
	let index = text.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = text.indexOf(needle, index + needle.length);
	}
	return count;
}

/**
 * The rule section: the lines between the nearest `## ` heading before the
 * marker and the next `## ` heading after it, plus the lines outside it.
 */
function ruleSection(text: string): {
	section: string | null;
	outside: string;
} {
	const lines = text.split(/\r?\n/);
	const markerLine = lines.findIndex((line) => line.includes(RULE_MARKER));
	if (markerLine === -1) return { section: null, outside: text };
	let start = markerLine;
	while (start > 0 && !lines[start].startsWith('## ')) start -= 1;
	let end = markerLine + 1;
	while (end < lines.length && !lines[end].startsWith('## ')) end += 1;
	return {
		section: lines.slice(start, end).join('\n'),
		outside: [...lines.slice(0, start), ...lines.slice(end)].join('\n'),
	};
}

test('AC7: exactly one statement of the frozen --expect authoring rule ships', () => {
	const reference = fs.readFileSync(REFERENCE, 'utf8');
	const skill = fs.readFileSync(SKILL, 'utf8');
	const inReference = countOccurrences(reference, RULE_MARKER);
	const inSkill = countOccurrences(skill, RULE_MARKER);
	expect(
		inReference + inSkill,
		`occurrences of "${RULE_MARKER}" across the two acceptance-check documents`,
	).toBe(1);
	expect(
		inReference,
		`occurrences of "${RULE_MARKER}" in the acceptance-check reference`,
	).toBe(1);
}, 30_000);

test('AC7: no competing looser statement of the rule ships', () => {
	const reference = fs.readFileSync(REFERENCE, 'utf8');
	const skill = fs.readFileSync(SKILL, 'utf8');
	const { section, outside } = ruleSection(reference);
	expect(
		section,
		`the reference must contain a rule section marked "${RULE_MARKER}"`,
	).not.toBeNull();
	for (const phrase of LOOSER_PHRASINGS) {
		expect(
			(section ?? '').toLowerCase(),
			`the rule section must not state the looser rule: ${phrase}`,
		).not.toContain(phrase);
		expect(
			`${outside}\n${skill}`.toLowerCase(),
			`the looser rule must not appear outside the rule section: ${phrase}`,
		).not.toContain(phrase);
	}
}, 30_000);

test('AC7: the DISCRIMINATING class definition still requires base exit nonzero and --expect', () => {
	const reference = fs.readFileSync(REFERENCE, 'utf8');
	const lines = reference.split(/\r?\n/);
	let defined = false;
	for (const [index, line] of lines.entries()) {
		if (!line.includes('**DISCRIMINATING**')) continue;
		const window = lines.slice(index, index + 3).join(' ');
		if (/base exit nonzero/i.test(window) && window.includes('--expect')) {
			defined = true;
			break;
		}
	}
	expect(
		defined,
		'the DISCRIMINATING class definition must still require a nonzero base exit and output matching --expect',
	).toBe(true);
}, 30_000);
