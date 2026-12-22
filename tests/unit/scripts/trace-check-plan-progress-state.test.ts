import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	LADDER_RULES,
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

// Rule plan-progress-state (protocol 3.2.0, critic-gate.md "Progress check"):
// the label of each round from round 2 on is computed from the round's own
// reply (progress line and finding lines) and must equal the label recorded
// after the copied line under ## Progress. Carried item PC-14 (grammar): the
// unparseable-line and legacy-prose cases.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-progress-state-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const BASE = ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'];
const R = 'plan-progress-state';

describe('plan-progress-state labels', () => {
	// One trace walks every branch; each recorded label is the expected one, so
	// a mutant on any branch turns that round into "recorded X, computed Y".
	// Mutants killed: drop reopened, widened or new_on_unchanged from the
	// STALLED condition; drop the "equal open with narrowed" CONVERGING branch;
	// treat "open did not fall" as CONVERGING.
	test(
		'each branch of the label rule gives the recorded label',
		() => {
			const p = [
				progress({ narrowed: 'PC-1', open: 2 }), // 2: equal + narrowed
				progress({ open: 2 }), // 3: equal, nothing narrowed
				progress({ closed: 'PC-1', open: 1 }), // 4: open fell
				progress({ widened: 'PC-2', open: 1 }), // 5: widened
				progress({ reopened: 'PC-1', open: 1 }), // 6: reopened, open fell
				progress({ newOnUnchanged: 'PC-3', open: 0 }), // 7: new_on_unchanged
				progress({ closed: 'PC-1', open: 0 }), // 8: equal, nothing narrowed
				progress({ open: 1 }), // 9: open rose
			];
			const labels = [
				'CONVERGING',
				'STALLED',
				'CONVERGING',
				'STALLED',
				'STALLED',
				'STALLED',
				'STALLED',
				'STALLED',
			] as const;
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: BASE },
					...p.map((progressLine) => ({ progress: progressLine })),
				],
				ledger: ledgerText(p.map((l, i) => recorded(l, labels[i]))),
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, R), r.out).toBe(`OK ${R}`);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the comparison of the recorded with the computed label is
	// removed from plan_ladder_rules.
	test(
		'a wrong recorded label fails and names both labels',
		() => {
			const p2 = progress({ closed: 'PC-1', open: 1 });
			writeLadderTrace(repo(), {
				rounds: [{ findings: BASE }, { verdict: 'APPROVE', progress: p2 }],
				ledger: ledgerText([recorded(p2, 'STALLED')]),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, R), r.out).toBe(
				`FAIL ${R}: round-2(recorded STALLED, computed CONVERGING)`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the newbbk test is dropped, so an equal open count with a
	// narrowed ID is CONVERGING even when a new BLOCKING ID replaced a closed one.
	test(
		'one-in-one-out (a BLOCKING ID closed, a new BLOCKING ID opened) is STALLED',
		() => {
			const p2 = progress({
				closed: 'PC-1',
				narrowed: 'PC-2',
				new: 'PC-3',
				open: 2,
			});
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: BASE },
					{
						verdict: 'APPROVE',
						progress: p2,
						findings: ['PC-3 | BLOCKING | c'],
					},
				],
				ledger: ledgerText([recorded(p2, 'STALLED')]),
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, R), r.out).toBe(`OK ${R}`);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the base open count counts every finding line of the
	// round-1 reply (CARRY and MINOR too), giving 4, so open=2 is CONVERGING.
	test(
		'round 2 compares with the BLOCKING and BOOKKEEPING lines of the round-1 reply',
		() => {
			const p2 = progress({ open: 2 });
			writeLadderTrace(repo(), {
				rounds: [
					{
						findings: [
							'PC-1 | BLOCKING | a',
							'PC-2 | BOOKKEEPING | b',
							'PC-3 | CARRY | c',
							'PC-4 | MINOR | d',
						],
					},
					{ verdict: 'APPROVE', progress: p2 },
				],
				ledger: ledgerText([recorded(p2, 'STALLED')]),
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, R), r.out).toBe(`OK ${R}`);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: classes are read from the latest round (or the ledger's
	// class cells) instead of each round's own reply, so PC-5, CARRY in round
	// 9, makes round 5 CONVERGING.
	test(
		'a finding BLOCKING in round 5 and CARRY in round 9 keeps round 5 STALLED',
		() => {
			const steady = progress({ narrowed: 'PC-1', open: 2 });
			const p5 = progress({
				closed: 'PC-1',
				narrowed: 'PC-2',
				new: 'PC-5',
				open: 2,
			});
			const later = progress({ narrowed: 'PC-2', open: 2 });
			const p9 = progress({ narrowed: 'PC-2', open: 1 });
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: BASE },
					{ progress: steady },
					{ progress: steady },
					{ progress: steady },
					{ progress: p5, findings: ['PC-5 | BLOCKING | e'] },
					{ progress: later },
					{ progress: later },
					{ progress: later },
					{
						verdict: 'APPROVE',
						progress: p9,
						findings: ['PC-5 | CARRY | moved'],
					},
				],
				ledger: `| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n| PC-5 | 5 | CARRY | e | moved | OPEN |\n\n${ledgerText(
					[
						recorded(steady, 'CONVERGING'),
						recorded(steady, 'CONVERGING'),
						recorded(steady, 'CONVERGING'),
						recorded(p5, 'STALLED'),
						recorded(later, 'CONVERGING'),
						recorded(later, 'CONVERGING'),
						recorded(later, 'CONVERGING'),
						recorded(p9, 'CONVERGING'),
					],
					'## Consult (round 5)\n- PC-2: BLOCKING (subject.txt:1)\n- PC-5: BLOCKING (subject.txt:1)',
				)}`,
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, R), r.out).toBe(`OK ${R}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('plan-progress-state grammar (PC-14)', () => {
	// Mutant killed: the "new= ID has no finding line" check is removed.
	test(
		'a new= ID with no finding line in the round reply fails',
		() => {
			const p2 = progress({ closed: 'PC-1', new: 'PC-3', open: 1 });
			writeLadderTrace(repo(), {
				rounds: [{ findings: BASE }, { verdict: 'APPROVE', progress: p2 }],
				ledger: ledgerText([recorded(p2, 'CONVERGING')]),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, R), r.out).toBe(
				`FAIL ${R}: round-2(new= ID PC-3 has no finding line in the round reply)`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: parse() accepts a line with fewer than eight fields or
	// empty lists (drop the n != 8 test or the "none" requirement).
	test(
		'an unparseable progress line fails at 3.2.0',
		() => {
			const oldGrammar =
				'progress: closed=PC-1 narrowed= widened= reopened= new= new_on_unchanged= open=1';
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: BASE },
					{ verdict: 'APPROVE', progress: oldGrammar },
				],
				ledger: ledgerText([recorded(oldGrammar, 'CONVERGING')]),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, R), r.out).toBe(
				`FAIL ${R}: round-2(progress: line does not match the protocol 3.2.0 grammar)`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: plan_ladder_rules runs below 3.2.0 (prose would then fail
	// the grammar and the new rule names would appear).
	test(
		'a prose progress line on a 3.0.0 trace keeps its old status lines',
		() => {
			const prose = 'progress: we closed PC-1 and nothing else moved';
			const dir = writeLadderTrace(repo(), {
				protocol: '3.0.0',
				rounds: [{ verdict: 'APPROVE' }],
				ledger: ledgerText([recorded(prose)]),
			});
			fs.writeFileSync(
				path.join(dir, '06-critic-review.md'),
				`## Reviewed SHA / diff hash\nreviewed-commit: ${repo().head}\ntree-id: ${repo().tree}\n## Verdict\nAPPROVE\n## Check replay\nx\n## Round 1\nfirst pass\n## Round 2\n## Findings\n${prose}\nNONE\n`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-progress-recorded'), r.out).toBe(
				'OK plan-progress-recorded',
			);
			for (const rule of LADDER_RULES)
				expect(ruleLine(r.out, rule), r.out).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);
});
