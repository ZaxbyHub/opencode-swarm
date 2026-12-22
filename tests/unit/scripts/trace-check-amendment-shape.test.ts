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

// Shape checks of plan-round-after-approval (the stamp against the highest
// round) and amendment-cycles (the "## Amendment A<n>" sections of
// 07a-execution-log.md), kept apart from trace-check-plan-frozen.test.ts so
// each file stays inside CI's per-file time limit. Below 3.2.0 each prints
// WARN on a violation and nothing on a pass.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-amendment-shape-');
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
		approvedPlan: PLAN,
		ledger: LEDGER,
	});
}

describe('plan-round-after-approval stamp above the highest round', () => {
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

	// Mutant killed: the "${#approved} -gt 9" guard is removed, so a 20-digit
	// stamp overflows the integer test and is not reported as above round 2.
	test(
		'a 20-digit stamp is above the highest round and fails',
		() => {
			trace({ approvedRound: '99999999999999999999', approvedSha: sha(PLAN) });
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-round-after-approval'), r.out).toBe(
				'FAIL plan-round-after-approval: plan-approved-round 99999999999999999999 is above the highest plan-critic round 2',
			);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('amendment-cycles shape', () => {
	const RL =
		'gate=plan-critic dispatch: subagent_type=swarm-plan-critic invocation=a1';
	const ruling = (v: string) => `ruling: ${v} ${RL}`;
	const NR = ruling('NEEDS_REVISION');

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

	// Mutant killed: alternatives are dropped from the deny-list regex in the
	// amendment-cycles awk, so general or explore passes as a gate type.
	test(
		'a ruling dispatched to general or explore is malformed',
		() => {
			for (const type of ['general', 'explore']) {
				const dir = trace({});
				fs.writeFileSync(
					path.join(dir, '07a-execution-log.md'),
					`## Amendment A1\nruling: APPROVE gate=plan-critic dispatch: subagent_type=${type} invocation=a1\n`,
				);
				const r = phase(repo(), '3');
				expect(r.code, `${type}\n${r.out}`).toBe(1);
				expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
					'FAIL amendment-cycles: A1(malformed ruling: line)',
				);
			}
		},
		TEST_TIMEOUT_MS,
	);

	// Mutants killed: the ruling-line normalization strips only backticks and
	// a list marker (or drops the tab or list-number step), so a bold, tabbed
	// or numbered ruling line is never counted and four rulings with no
	// consult pass; a "Ruling:" or "__ruling:__" line is skipped instead of
	// reported.
	test(
		'bold, numbered and tabbed ruling lines are counted, and a ruling line in another case or markup is malformed',
		() => {
			const bold = `- **ruling:** NEEDS_REVISION ${RL}`;
			const tabbed = `ruling:\tNEEDS_REVISION\t${RL}`;
			let dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\n${bold}\n1. ${tabbed}\n2. ${NR}\n> ${bold}\n`,
			);
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A1(a fourth ruling: before APPROVE with no consult: line after the third)',
			);

			dir = trace({});
			fs.writeFileSync(
				path.join(dir, '07a-execution-log.md'),
				`## Amendment A1\nRuling: APPROVE ${RL}\n## Amendment A2\n__ruling:__ APPROVE ${RL}\n`,
			);
			r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'amendment-cycles'), r.out).toBe(
				'FAIL amendment-cycles: A1(malformed ruling: line); A2(malformed ruling: line)',
			);
		},
		TEST_TIMEOUT_MS,
	);
});
