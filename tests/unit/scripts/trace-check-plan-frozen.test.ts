import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	ledgerText,
	phase,
	progress,
	recorded,
	ruleLine,
	TEST_TIMEOUT_MS,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// APPROVE is final (W2): plan-frozen binds 07-approved-plan.md to state.md
// plan-approved-sha256 (phases 3, 4, 4.5, 4.6), and from phase 4 on requires
// both stamps once 07 exists; plan-round-after-approval
// needs "## Design amendment (round M)" for each plan-critic round above
// plan-approved-round (phase 3); amendment-cycles bounds the ruling: lines of
// an "## Amendment A<n>" section in 07a-execution-log.md (phases 3, 4.5).
// Below 3.2.0 each prints WARN on a violation and nothing on a pass.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-plan-frozen-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const PLAN = '## Plan\napproved text\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const P2 = progress({ closed: 'PC-1', open: 0 });
const LEDGER = ledgerText([recorded(P2, 'CONVERGING')]);

function trace(opts: {
	protocol?: '3.2.0' | '3.1.0';
	approvedRound?: number | string;
	approvedSha?: string;
	plan?: string;
	ledger?: string;
}) {
	const extra: string[] = [];
	if (opts.approvedRound !== undefined)
		extra.push(`plan-approved-round: ${opts.approvedRound}`);
	if (opts.approvedSha !== undefined)
		extra.push(`plan-approved-sha256: ${opts.approvedSha}`);
	return writeLadderTrace(repo(), {
		protocol: opts.protocol,
		stateExtra: extra,
		rounds: [
			{ findings: ['PC-1 | BLOCKING | a'] },
			{ verdict: 'APPROVE', progress: P2 },
		],
		approvedPlan: opts.plan ?? PLAN,
		ledger: opts.ledger ?? LEDGER,
	});
}

describe('plan-frozen', () => {
	// Mutant killed: plan_frozen reports OK without comparing the hash (or is
	// not called from phase3 / phase46).
	test(
		'a changed 07-approved-plan.md fails at 3.2.0 in phases 3 and 4.6, and warns at 3.1.0',
		() => {
			trace({ approvedRound: 2, approvedSha: sha(PLAN) });
			let r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			expect(r.code, r.out).toBe(0);

			const changed = `${PLAN}edited after approval\n`;
			trace({ approvedRound: 2, approvedSha: sha(PLAN), plan: changed });
			const want = `FAIL plan-frozen: 07-approved-plan.md sha256 ${sha(changed)} differs from state.md plan-approved-sha256 ${sha(PLAN)};`;
			r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);
			r = phase(repo(), '4.6');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);

			trace({
				protocol: '3.1.0',
				approvedRound: 2,
				approvedSha: sha(PLAN),
				plan: changed,
			});
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(
				want.replace('FAIL', 'WARN'),
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: plan_frozen skips the stamp check when no stamp exists
	// (the "require" branch is removed, or phases 4.5 / 4.6 stop passing it),
	// so a trace that never stamps approval is never frozen.
	test(
		'an approved plan with a missing stamp fails at 3.2.0 in phases 4.5 and 4.6, not in phase 3 or at 3.1.0',
		() => {
			const want =
				'FAIL plan-frozen: 07-approved-plan.md exists but state.md lacks plan-approved-sha256 or plan-approved-round;';
			trace({});
			let r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			r = phase(repo(), '4');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);
			r = phase(repo(), '4.5');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);

			trace({ approvedRound: 'banana', approvedSha: sha(PLAN) });
			r = phase(repo(), '4.6');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe(
				'FAIL plan-frozen: state.md plan-approved-round must appear once as a positive round number',
			);

			trace({ approvedSha: sha(PLAN) });
			r = phase(repo(), '4.6');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);

			trace({ approvedRound: 2 });
			r = phase(repo(), '4.6');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(want);

			trace({ approvedRound: 2, approvedSha: sha(PLAN) });
			r = phase(repo(), '4.6');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');

			trace({ protocol: '3.1.0' });
			r = phase(repo(), '4.6');
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);
});

describe('plan-round-after-approval', () => {
	// Mutant killed: rounds above plan-approved-round are not checked (the
	// loop's "-gt approved" test is inverted or removed).
	test(
		'a round above the approved round without a design amendment fails, and names the amendment procedure once 08 exists',
		() => {
			let dir = trace({ approvedRound: 1, approvedSha: sha(PLAN) });
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				'FAIL plan-round-after-approval: plan-critic round(s) 2 are above plan-approved-round 1 with no ## Design amendment (round M) section in 06a-findings-ledger.md',
			);

			dir = trace({ approvedRound: 1, approvedSha: sha(PLAN) });
			fs.writeFileSync(
				path.join(dir, '08-test-results.md'),
				'## Regression Test\nx\n',
			);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toContain(
				'08-test-results.md exists, so an execution outcome goes to 07a-execution-log.md',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: DESIGN records are not read from the ledger (the design
	// amendment section does not discharge the round). Approved at round 1, a
	// design amendment ran round 2 and was re-approved (restamp to round 2 and
	// the new hash); a second design amendment is now in round 3.
	test(
		'a design amendment plus a restamp passes',
		() => {
			const replan = '## Plan\nredesigned after the owner changed AC2\n';
			const p3 = progress({ open: 0 });
			writeLadderTrace(repo(), {
				stateExtra: [
					'plan-approved-round: 2',
					`plan-approved-sha256: ${sha(replan)}`,
				],
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a'] },
					{ verdict: 'APPROVE', progress: P2 },
					{ verdict: 'APPROVE', progress: p3 },
				],
				approvedPlan: replan,
				ledger: ledgerText(
					[recorded(P2, 'CONVERGING'), recorded(p3, 'STALLED')],
					'## Design amendment (round 2)\nreason: the owner changed AC2 after the round-1 approval\n\n## Design amendment (round 3)\nreason: the owner changed AC3 after the round-2 approval',
				),
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				'OK plan-round-after-approval',
			);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "plan-approved-round is above the highest round" test
	// is removed, so a stamp that names no round of the trace leaves every
	// round "at or below" it and the rule passes.
	test(
		'a stamp above the highest plan-critic round fails at 3.2.0 and warns at 3.1.0; a valid stamp passes',
		() => {
			const want =
				'plan-round-after-approval: plan-approved-round 99 is above the highest plan-critic round 2';
			trace({ approvedRound: 99, approvedSha: sha(PLAN) });
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				`FAIL ${want}`,
			);

			trace({ protocol: '3.1.0', approvedRound: 99, approvedSha: sha(PLAN) });
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				`WARN ${want}`,
			);

			trace({ approvedRound: 2, approvedSha: sha(PLAN) });
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				'OK plan-round-after-approval',
			);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('amendment-cycles', () => {
	const RL =
		'gate=plan-critic dispatch: subagent_type=swarm-plan-critic invocation=a1';
	const ruling = (v: string) => `ruling: ${v} ${RL}`;
	const NR = ruling('NEEDS_REVISION');

	// Mutant killed: drop the "nr == 4 && !consulted" test.
	test(
		'a fourth ruling without consult: fails in phases 3 and 4.5; with consult: it passes',
		() => {
			let dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n- ${NR}\n- ${NR}\n- ${NR}\n- ${NR}\n- ${ruling('APPROVE')}\n`,
			);
			const want =
				'FAIL amendment-cycles: A1(a fourth ruling: before APPROVE with no consult: line after the third)';
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(want);
			r = phase(repo(), '4.5');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(want);

			dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n${NR}\n${NR}\n${NR}\nconsult: repro/consult-a1.md\n${NR}\n${ruling('APPROVE')}\n`,
			);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'OK amendment-cycles',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: a consult: line counts wherever it appears (the
	// "nr == 3" test is dropped), so a consult after only two rulings
	// discharges the fourth.
	test(
		'a consult: line after only two rulings does not discharge the fourth',
		() => {
			const dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n${NR}\n${NR}\nconsult: repro/consult-a1.md\n${NR}\n${NR}\n${ruling('APPROVE')}\n`,
			);
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A1(a fourth ruling: before APPROVE with no consult: line after the third)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutants killed: a repeated ## Amendment A<n> heading is not reported, so
	// it restarts the ruling count unseen; the section key is the raw third
	// field, so "A1(again)" (no space before the parenthesis) is a new section.
	test(
		'a repeated ## Amendment A1 heading fails, with or without a space before "("; distinct headings pass',
		() => {
			const want = 'FAIL amendment-cycles: A1(duplicate ## Amendment heading)';
			for (const second of ['## Amendment A1', '## Amendment A1(again)']) {
				const dir = trace({});
				fs.writeFileSync(
					path.join(dir, '07a-execution-log.md'),
					`## Amendment A1\n${NR}\n${NR}\n${NR}\n${second}\n${NR}\n${ruling('APPROVE')}\n`,
				);
				const r = phase(repo(), '3');
				expect(r.code, r.out).toBe(1);
				expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(want);
			}

			const dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n${NR}\n${ruling('APPROVE')}\n## Amendment A2 (C3 expect)\n${NR}\n${ruling('APPROVE')}\n`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'OK amendment-cycles',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the gate-type test is removed, so a ruling dispatched to
	// general-purpose (never a gate type, critic-gate.md "Gate agent types")
	// passes. A type that only starts with the name is still accepted.
	test(
		'a ruling dispatched to general-purpose or Explore is malformed (FAIL at 3.2.0, WARN at 3.1.0)',
		() => {
			const gp = (type: string) =>
				`## Amendment A1\nruling: APPROVE gate=plan-critic dispatch: subagent_type=${type} invocation=a1\n`;
			let dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				gp('general-purpose'),
			);
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A1(malformed ruling: line)',
			);

			dir = trace({ protocol: '3.1.0' });
			fs.writeFileSync(path.join(dir, '07a-execution-log.md'), gp('Explore'));
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'WARN amendment-cycles: A1(malformed ruling: line)',
			);

			dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				gp('general-purpose-critic'),
			);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'OK amendment-cycles',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the amendment heading regex rejects a "(...)" suffix, so
	// the section's rulings escape the cycle bound.
	test(
		'a suffixed ## Amendment A1 (C3 expect) heading is still bounded',
		() => {
			const dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1 (C3 expect)\n${NR}\n${NR}\n${NR}\n${NR}\n${ruling('APPROVE')}\n`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A1(a fourth ruling: before APPROVE with no consult: line after the third)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: a heading that is not A<n> or A<n> (...) sets no section,
	// so its rulings escape the cycle bound.
	test(
		'a malformed ## Amendment A1: C3 heading fails at 3.2.0 and warns at 3.1.0',
		() => {
			const log = `## Amendment A1: C3\n${NR}\n${NR}\n${NR}\n${NR}\n${ruling('APPROVE')}\n`;
			const want =
				'amendment-cycles: malformed ## Amendment heading: ## Amendment A1: C3';
			let dir = trace({});
			fs.writeFileSync(path.join(dir, '07a-execution-log.md'), log);
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(`FAIL ${want}`);

			dir = trace({ protocol: '3.1.0' });
			fs.writeFileSync(path.join(dir, '07a-execution-log.md'), log);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(`WARN ${want}`);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'three rulings then APPROVE pass, and a malformed ruling line fails',
		() => {
			let dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n${NR}\n${NR}\n${NR}\n${ruling('APPROVE')}\n`,
			);
			let r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'OK amendment-cycles',
			);

			dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				'## Amendment A2\nruling: maybe\n',
			);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A2(malformed ruling: line)',
			);
		},
		TEST_TIMEOUT_MS,
	);
});
