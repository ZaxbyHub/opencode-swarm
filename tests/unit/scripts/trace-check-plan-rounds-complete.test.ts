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
	statusLines,
	TEST_TIMEOUT_MS,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Protocol 3.2.0 round history (critic-gate.md "Progress check"): the live
// 06-critic-review.md holds the latest round only and each earlier round K of
// the trace is archived as 06-critic-review-round<K>.md with one "## Round K"
// heading. Rule plan-rounds-complete; carried item PC-13 (rounds-carried and
// multi-round archives); W9 protocol gate (3.2.0 accepted, nothing new below).
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-rounds-complete-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const P2 = progress({ closed: 'PC-1', open: 1 });
const P3 = progress({ closed: 'PC-2', open: 0 });
const threeRounds = () => [
	{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BOOKKEEPING | b'] },
	{ progress: P2, findings: ['PC-2 | BOOKKEEPING | b'] },
	{ verdict: 'APPROVE', progress: P3 },
];
const threeRoundLedger = ledgerText([
	recorded(P2, 'CONVERGING'),
	recorded(P3, 'CONVERGING'),
]);

describe('plan-rounds-complete (protocol 3.2.0)', () => {
	test(
		'a complete three-round history passes every ladder rule',
		() => {
			writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(0);
			for (const rule of LADDER_RULES)
				expect(ruleLine(r.out, rule), r.out).toBe(`OK ${rule}`);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: ladder_compute treats a missing archive as present (drop
	// the trace_path_safe check on 06-critic-review-round<K>.md).
	test(
		'a missing round archive fails and names the round',
		() => {
			writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
				omitArchives: [2],
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toBe(
				'FAIL plan-rounds-complete: missing round archive 06-critic-review-round<K>.md for K = 2 (live round 3)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// PC-13. Mutant killed: ROUND_SCAN_AWK counts only the first round heading
	// of a file (drop the hc[f] != 1 test), so a two-round archive passes.
	test(
		'an archive holding two round headings fails, and so does a live file with two',
		() => {
			const dir = writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
			});
			const archive = path.join(dir, '06-critic-review-round2.md');
			fs.appendFileSync(archive, '## Round 9\nstray\n');
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toBe(
				'FAIL plan-rounds-complete: 06-critic-review-round2.md must hold exactly one ## Round 2 heading (found 2 heading(s), first ## Round 2)',
			);

			const again = writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
			});
			fs.appendFileSync(
				path.join(again, '06-critic-review.md'),
				'## Round 2\nold round kept in the live file\n',
			);
			r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toContain(
				'06-critic-review.md holds 2 ## Round headings',
			);
			for (const rule of LADDER_RULES.slice(1))
				expect(ruleLine(r.out, rule), r.out).toBe(
					`FAIL ${rule}: the round history could not be read (see plan-rounds-complete)`,
				);
		},
		TEST_TIMEOUT_MS,
	);

	// PC-13. Mutant killed: the archive scan starts at round 1 regardless of
	// rounds-carried (start=1 in ladder_compute), so rounds 1..8 are reported
	// missing.
	test(
		'rounds-carried: archives start after the carried rounds',
		() => {
			const p10 = progress({ closed: 'PC-1', open: 0 });
			writeLadderTrace(repo(), {
				stateExtra: [
					'rounds-carried: 8 from old-slug',
					'consults-carried: 5 from old-slug',
				],
				firstRound: 9,
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a'] },
					{ verdict: 'APPROVE', progress: p10 },
				],
				ledger: ledgerText([recorded(p10, 'CONVERGING')]),
			});
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(0);
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toBe(
				'OK plan-rounds-complete',
			);

			writeLadderTrace(repo(), {
				stateExtra: [
					'rounds-carried: 8 from old-slug',
					'consults-carried: 5 from old-slug',
				],
				firstRound: 9,
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a'] },
					{ verdict: 'APPROVE', progress: p10 },
				],
				ledger: ledgerText([recorded(p10, 'CONVERGING')]),
				omitArchives: [9],
			});
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toBe(
				'FAIL plan-rounds-complete: missing round archive 06-critic-review-round<K>.md for K = 9 (live round 10)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: plan-progress-recorded still requires a progress: line
	// for the first round after the carried prefix at protocol 3.2.0.
	test(
		'rounds-carried: the first live round needs no progress: line at 3.2.0 only',
		() => {
			const opts = {
				stateExtra: ['rounds-carried: 8 from old-slug'],
				firstRound: 9,
				rounds: [{ verdict: 'APPROVE' }],
				ledger: ledgerText([]),
			};
			writeLadderTrace(repo(), opts);
			let r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-progress-recorded'), r.out).toBe(
				'OK plan-progress-recorded',
			);

			writeLadderTrace(repo(), { ...opts, protocol: '3.1.0' });
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-progress-recorded'), r.out).toContain(
				'FAIL plan-progress-recorded: progress: line(s) not copied verbatim under ## Progress in 06a-findings-ledger.md: round-9(no progress: line in 06-critic-review.md)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a malformed rounds-carried line fails closed',
		() => {
			writeLadderTrace(repo(), {
				stateExtra: ['rounds-carried: eight'],
				rounds: threeRounds(),
				ledger: threeRoundLedger,
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'plan-rounds-complete'), r.out).toBe(
				"FAIL plan-rounds-complete: state.md rounds-carried must be '<n> from <slug>'",
			);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('protocol gate (W9)', () => {
	// AC9. Mutant killed: plan_ladder_rules without its protocol_320 guard (the
	// reader runs at 3.1.0 and prints the new rule names).
	test(
		'a 3.1.0 trace with archive files gives the same status lines as without them',
		() => {
			const rounds = [
				{ findings: ['PC-1 | BLOCKING | a'] },
				{ verdict: 'APPROVE', progress: P2 },
			];
			const ledger = ledgerText([recorded(P2, 'CONVERGING')]);
			const dir = writeLadderTrace(repo(), {
				protocol: '3.1.0',
				rounds,
				ledger,
			});
			const withArchive = phase(repo(), '3');
			fs.rmSync(path.join(dir, '06-critic-review-round1.md'));
			const without = phase(repo(), '3');
			expect(statusLines(withArchive.out)).toEqual(statusLines(without.out));
			expect(withArchive.code).toBe(without.code);
			for (const rule of [
				...LADDER_RULES,
				'plan-frozen',
				'plan-round-after-approval',
				'amendment-cycles',
				'plan-size',
			])
				expect(
					ruleLine(withArchive.out, rule),
					withArchive.out,
				).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: drop 3.2.0 from the phase0 protocol case (FAIL protocol).
	test(
		'phase 0 accepts protocol 3.2.0',
		() => {
			writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
			});
			const r = phase(repo(), '0');
			expect(ruleLine(r.out, 'protocol'), r.out).toBe('OK protocol');
			expect(r.out).not.toContain('FAIL state-protocol');
		},
		TEST_TIMEOUT_MS,
	);
});

describe('plan-size (WARN only)', () => {
	// Mutant killed: plan_size compares with -lt instead of -gt (or is not
	// called from phase3), so a 150 KB plan prints OK.
	test(
		'a fix plan over 150000 bytes warns at 3.2.0 and prints nothing at 3.1.0',
		() => {
			const big = `${'superseded text\n'.repeat(10_000)}`;
			writeLadderTrace(repo(), {
				rounds: threeRounds(),
				ledger: threeRoundLedger,
				fixPlanExtra: big,
			});
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(0);
			expect(ruleLine(r.out, 'plan-size'), r.out).toMatch(
				/^WARN plan-size: 05-fix-plan\.md is \d+ bytes, over 150000;/,
			);

			writeLadderTrace(repo(), {
				protocol: '3.1.0',
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a'] },
					{ verdict: 'APPROVE', progress: P2 },
				],
				ledger: ledgerText([recorded(P2, 'CONVERGING')]),
				fixPlanExtra: big,
			});
			r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-size'), r.out).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);
});
