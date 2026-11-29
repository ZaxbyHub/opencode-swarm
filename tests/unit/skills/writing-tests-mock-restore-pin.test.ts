/**
 * Text pin for the Bun `mock.module` restore-semantics guidance.
 *
 * The guidance added to `.opencode/skills/writing-tests/SKILL.md` and to
 * `AGENTS.md` invariant 7 is BINDING prose: it names the required restore
 * shape for `node:*` mocks (capture the original exports BEFORE
 * `mock.module(...)`, delegate to those captures). The progressive-disclosure
 * ratchet only caps the skill's line count and pins no content, so without
 * this file the prose could be deleted silently and the guidance would keep
 * pointing at the pattern that caused the defect it documents.
 *
 * The pin is whitespace-normalized so that rewrapping the surrounding prose
 * does not break it, but it is NOT so loose that the mechanism itself could
 * be removed: every fragment below is load-bearing.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

const CANONICAL_SKILL = '.opencode/skills/writing-tests/SKILL.md';
const AGENTS = 'AGENTS.md';

/** Collapse all whitespace runs so a rewrap does not break the pin. */
function normalize(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function readNormalized(relative: string): string {
	return normalize(readFileSync(join(ROOT, relative), 'utf-8'));
}

describe('writing-tests: Bun mock.module restore-semantics guidance (FB-108)', () => {
	test('the canonical skill names the restore semantics and the required capture shape', () => {
		const skill = readNormalized(CANONICAL_SKILL);

		// The mechanism: a namespace read at call or restore time returns the mock.
		expect(skill).toContain(
			'a namespace read at call time or restore time returns the MOCK, not the original module',
		);

		// The two live consequences that make the mechanism actionable.
		expect(skill).toContain(
			'spreading the live namespace at restore time re-registers the poisoned export',
		);
		expect(skill).toContain('re-enters itself');

		// The required restore shape.
		expect(skill).toContain(
			'Capture the original exports BEFORE `mock.module(...)` and delegate to those captures',
		);
		expect(skill).toContain('const realRm = realFs.rm;');

		// Rule 1 must keep the spread for the OTHER exports and require the
		// capture for the overridden ones.
		expect(skill).toContain(
			'Capture the real exports before registering the mock and delegate to those captures',
		);
	});

	test('AGENTS.md invariant 7 carries the same rule', () => {
		const agents = readNormalized(AGENTS);

		expect(agents).toContain('Bun `mock.module` restore semantics');
		expect(agents).toContain(
			'`mock.restore()` does NOT undo a `mock.module` registration',
		);
		expect(agents).toContain(
			'a namespace read at call time or restore time returns the MOCK, not the original module',
		);
		expect(agents).toContain(
			'Capture the original exports BEFORE `mock.module(...)` and delegate to those captures',
		);
		expect(agents).toContain('const realRm = realFs.rm;');
	});
});
