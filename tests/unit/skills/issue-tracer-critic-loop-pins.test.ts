import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Text pins for the bounded plan-critic loop (issue-tracer critic-gate.md
// Revision Rules) and the cross-family adjudication of follow-up items
// (swarm-pr-feedback followup-dispositions.md). Deleting or weakening one of
// these rules must fail a test.
function read(rel: string): string {
	return fs
		.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
		.replace(/\s+/g, ' ');
}
const gate = read('.opencode/skills/issue-tracer/references/critic-gate.md');
const skill = read('.opencode/skills/issue-tracer/SKILL.md');
const followup = read(
	'.opencode/skills/swarm-pr-feedback/references/followup-dispositions.md',
);

// Host-specific agent names may appear only inside an "(in ZCode, ...)" clause
// with no nested parentheses; the SolCritic and model-family names never may.
const IN_ZCODE_CLAUSE = /\(in ZCode, [^()]*\)/g;
const withoutZcodeClauses = (text: string): string =>
	text.replace(IN_ZCODE_CLAUSE, '');
const CLAUSE_SCOPED_NAMES = [
	'swarm-plan-critic',
	'swarm-counsel',
	'swarm-reviewer',
	'swarm-critic',
];
const ALWAYS_BANNED_NAMES = ['SolCritic', 'Kimi', 'GPT'];
function hostNeutralViolations(text: string): string[] {
	const stripped = withoutZcodeClauses(text);
	return [
		...CLAUSE_SCOPED_NAMES.filter((name) => stripped.includes(name)),
		...ALWAYS_BANNED_NAMES.filter((name) => text.includes(name)),
	];
}

describe('issue-tracer plan-critic loop', () => {
	test('findings ledger with stable PC-n IDs is passed to later rounds', () => {
		expect(gate).toContain(
			'**Findings ledger.** Keep `06a-findings-ledger.md`',
		);
		expect(gate).toContain("IDs are the critic's `PC-<n>`");
		expect(gate).toContain(
			'Only the critic assigns or changes a class; neither the author nor a consult writes the class cell.',
		);
	});

	test('only BLOCKING and BOOKKEEPING block; CARRY is discharged and checked at 4.5/4.6', () => {
		expect(gate).toContain(
			'Only BLOCKING findings (fails AC n, data loss, regression, an unsatisfiable frozen check, or a stated plan claim shown false) and BOOKKEEPING findings prevent APPROVE.',
		);
		expect(gate).toContain(
			'An undischarged CARRY row is a NEEDS_REVISION item at 4.5/4.6, never silently closed.',
		);
		expect(gate).toContain(
			'the CARRY rows of `06a-findings-ledger.md` (ID, verbatim claim, named discharge point; not the rest of the ledger)',
		);
		expect(gate).toContain(
			'every CARRY ID in 06a-findings-ledger.md is discharged with a `path:line` in the diff, 08a, or 08b; an undischarged CARRY ID means NEEDS_REVISION',
		);
	});

	test('consult uses a cross-family helper that never approves or writes a class', () => {
		expect(gate).toContain(
			'a consult-mode advisor from a model family different from both the author and the plan critic',
		);
		expect(gate).toContain(
			'NOT_SHOWN when the cited evidence shows no such consequence',
		);
		expect(gate).toContain(
			'It never approves, closes a finding, waives anything, or patches',
		);
		expect(gate).toContain('Never the Phase 4.6 final critic');
		expect(gate).toContain(
			"never in a row's class cell. No second-opinion shopping: never re-ask another helper on IDs already consulted.",
		);
	});

	test('the retired owner-per-round stop rules are gone', () => {
		for (const retired of [
			'Round-4 exception',
			'Hard stop at round 6',
			'round 6 is a hard stop',
			'Round-3 consult',
			'Each answer authorizes one round',
		]) {
			expect(gate).not.toContain(retired);
			expect(skill).not.toContain(retired);
		}
	});

	test('progress check: critic-reported progress line, CONVERGING vs STALLED, enforced at phase 3', () => {
		expect(gate).toContain(
			'The critic reports progress itself, in its `progress:` line (template above).',
		);
		expect(gate).toContain(
			'A round that closes one ID and opens another on changed text is STALLED, so a one-in, one-out treadmill does not count as progress.',
		);
		expect(gate).toContain(
			'`trace-check.sh phase 3` (rule `plan-progress-recorded`) fails',
		);
	});

	test('escalation ladder: agents before the owner, breaker, options (a)-(e)', () => {
		expect(gate).toContain(
			'The loop climbs to other agents before it reaches the owner, and stops only when an agent cannot unblock it.',
		);
		expect(gate).toContain(
			'0. The breaker: round 12, or the last round covered by any recorded owner-grant line (options a-d), whichever is later.',
		);
		expect(gate).toContain(
			'1. CONVERGING, unless this is round 6 or later and no step-2 consult has run yet in this trace: run the next round. No consult and no owner question.',
		);
		expect(gate).toContain(
			'The critic must show the observation that proves the consult wrong, or reclassify or close the finding itself.',
		);
		expect(gate).toContain(
			"(a) redesign, (b) accept a quoted residual under the PR body's `## Waivers (or none)`, (c) cut scope, (d) continue, (e) answer the owner question asked",
		);
		expect(gate).toContain(
			'A message that does not answer the escalation ("continue the work" after a restart, "keep going") is not an answer; with no answer, stop.',
		);
	});

	test('TRACE_RECORD findings do not extend the loop but are checked at 4.6 and before publication', () => {
		expect(gate).toContain('The list is complete.');
		expect(gate).toContain(
			'TRACE_RECORD does not block plan APPROVE and does not count in the progress check.',
		);
		expect(gate).toContain(
			'A trace-record error that hides a product defect is BLOCKING.',
		);
		expect(gate).toContain(
			'every TRACE_RECORD ID in 06a-findings-ledger.md names a record that is now true; an open one means NEEDS_REVISION',
		);
		expect(gate).toContain('rule `final-trace-record-discharged`');
		expect(skill).toContain(
			'Before publishing, re-read `10-pr-body.md` against every TRACE_RECORD row of `06a-findings-ledger.md`',
		);
	});

	test('4.5/4.6 loop bound applies a READ/EXPERIMENT unblock before asking the owner', () => {
		expect(gate).toContain(
			"When the consult's unblock is READ or EXPERIMENT and no finding needs an owner decision, apply it and run one more cycle without asking;",
		);
	});

	test('SKILL.md Phase 3 and escalation triggers point at the loop rules', () => {
		expect(skill).toContain(
			'Keep the `06a-findings-ledger.md` findings ledger',
		);
		expect(skill).toContain(
			'the owner is asked only when an agent cannot unblock it',
		);
		expect(skill).toContain(
			'See the escalation ladder in `references/critic-gate.md`.',
		);
		expect(skill).toContain(
			'the Phase 3 escalation ladder reaches its owner step (a `BLOCKED` verdict goes to a consult first',
		);
		expect(skill).toContain(
			'Phase 4.5/4.6 review cycles still do not converge after the consult and the extra cycle their loop bound allows',
		);
		expect(skill).toContain(
			'From round 2 on, whatever the verdict, copy the critic',
		);
		expect(skill).not.toContain('a critic returns `BLOCKED`;');
	});

	test('canonical text names no ZCode-only agent outside an "in ZCode" clause', () => {
		expect(hostNeutralViolations(gate)).toEqual([]);
		expect(hostNeutralViolations(skill)).toEqual([]);
	});

	test('the in-ZCode clause rule still rejects a swarm-* name outside a clause', () => {
		expect(
			hostNeutralViolations('dispatch `swarm-reviewer` for the gate'),
		).toEqual(['swarm-reviewer']);
		expect(
			hostNeutralViolations(
				'gate type (in ZCode, `swarm-critic`) then `swarm-critic` again',
			),
		).toEqual(['swarm-critic']);
		expect(
			hostNeutralViolations('(in ZCode, a (nested) `swarm-counsel` clause)'),
		).toEqual(['swarm-counsel']);
		expect(
			hostNeutralViolations('gate type (in ZCode, `swarm-plan-critic`)'),
		).toEqual([]);
	});

	test('SolCritic and model-family names fail even inside an in-ZCode clause', () => {
		for (const name of ALWAYS_BANNED_NAMES) {
			expect(
				hostNeutralViolations(`consult (in ZCode, ${name} as advisor)`),
			).toEqual([name]);
		}
	});
});

describe('swarm-pr-feedback follow-up item adjudication', () => {
	test('items go to a cross-family adjudicator, never the ship-gate critic', () => {
		expect(followup).toContain(
			'an independent adjudicator from a model family different from the author, where the harness defines one (in ZCode, `swarm-counsel` in ADJUDICATE mode)',
		);
		expect(followup).toContain('is never used for item adjudication');
	});

	test('followup-dispositions.md names ZCode-only agents only inside an "in ZCode" clause', () => {
		const pattern =
			/SolCritic|swarm-counsel|swarm-reviewer|swarm-critic|Kimi|GPT/;
		const lines = followup.split('\n').filter((l) => pattern.test(l));
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			// Every agent name must follow an "in ZCode" marker on its line.
			const stripped = line.replace(
				/in ZCode, `(SolCritic|swarm-counsel|swarm-reviewer|swarm-critic|Kimi|GPT)`/g,
				'',
			);
			expect(stripped, line).not.toMatch(pattern);
		}
	});

	test('the .agents swarm-pr-feedback shim puts the cross-family adjudicator first', () => {
		const shim = read('.agents/skills/swarm-pr-feedback/SKILL.md');
		const adjudicator = shim.indexOf('`swarm-counsel` in ADJUDICATE mode');
		expect(adjudicator).toBeGreaterThan(-1);
		expect(adjudicator).toBeLessThan(
			shim.indexOf('another independent critic agent'),
		);
		expect(shim).toContain('is never used for item adjudication');
		expect(shim).not.toContain(
			"the swarm's critic agent (`swarm-critic` in ZCode)",
		);
	});
});
