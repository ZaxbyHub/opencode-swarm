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

describe('issue-tracer plan-critic loop', () => {
	test('findings ledger with stable PC-n IDs is passed to later rounds', () => {
		expect(gate).toContain(
			'**Findings ledger.** Keep `06a-findings-ledger.md`',
		);
		expect(gate).toContain("IDs are the critic's `PC-<n>`");
		expect(gate).toContain('the author never reclassifies a finding');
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

	test('round-3 consult uses a cross-family helper that never approves', () => {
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
	});

	test('owner escalation: options (a)-(d), one round per quoted answer, no answer means stop', () => {
		expect(gate).toContain(
			"(a) redesign, (b) accept a quoted residual under the PR body's `## Waivers`, (c) cut scope, (d) one more round limited to named finding IDs",
		);
		expect(gate).toContain(
			'Each answer authorizes one round; a standing ruling ("continue until approved", "keep going under option a") is not accepted, and no answer means stop.',
		);
	});

	test('round-4 exception is bounded and checked against the recorded consult', () => {
		expect(gate).toContain(
			"each checked against the consult's recorded output, not the author's judgment",
		);
		expect(gate).toContain(
			"the consult ran on round 3's output (a consult from an earlier round does not qualify)",
		);
		expect(gate).toContain(
			'The exception never applies to round 5 or later, never applies twice in one trace',
		);
	});

	test('hard stop at round 6', () => {
		expect(gate).toContain('**Hard stop at round 6.**');
		expect(gate).toContain('After round 6, option (d) is gone');
	});

	test('SKILL.md Phase 3 and escalation triggers point at the loop rules', () => {
		expect(skill).toContain(
			'Keep the `06a-findings-ledger.md` findings ledger',
		);
		expect(skill).toContain('round 6 is a hard stop');
		expect(skill).toContain(
			'consult a cross-family helper first and include its output, per `references/critic-gate.md` Revision Rules',
		);
	});

	test('canonical gate and SKILL.md name no ZCode-only agent at all', () => {
		for (const name of [
			'SolCritic',
			'swarm-counsel',
			'swarm-reviewer',
			'swarm-critic',
			'Kimi',
			'GPT',
		]) {
			expect(gate).not.toContain(name);
			expect(skill).not.toContain(name);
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
