import { afterAll, describe, expect, test } from 'bun:test';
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

// Check-age rule (W4, protocol 3.2.0): a check id in blocking_checks= of
// rounds N-2, N-1 and N makes round N STALLED even when open fell (rule
// plan-progress-state), and rule plan-consult-approach then needs the consult
// section with the greatest K <= N to hold "approach:" and "residual:" lines.
// Carried item PC-15: which consult is read, and the "(round N, approach)"
// heading form.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-check-age-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const AR = 'plan-consult-approach';
const P2 = progress({ closed: 'PC-1', open: 3, checks: 'C2' });
const P3 = progress({ closed: 'PC-2', open: 2, checks: 'C2' });
const P4 = progress({ closed: 'PC-3', open: 1, checks: 'C2' });
const P5 = progress({ closed: 'PC-4', open: 0 });
const PROGRESS = [
	recorded(P2, 'CONVERGING'),
	recorded(P3, 'CONVERGING'),
	recorded(P4, 'STALLED'),
	recorded(P5, 'CONVERGING'),
];
const APPROACH =
	'approach: WRONG - the recognizer cannot see the runtime path\nresidual: none';

function trace(sections: string) {
	writeLadderTrace(repo(), {
		rounds: [
			{
				findings: [
					'PC-1 | BLOCKING | a',
					'PC-2 | BLOCKING | b',
					'PC-3 | BLOCKING | c',
					'PC-4 | BLOCKING | d',
				],
			},
			{ progress: P2 },
			{ progress: P3 },
			{ progress: P4 },
			{ verdict: 'APPROVE', progress: P5 },
		],
		ledger: ledgerText(PROGRESS, sections),
	});
}

describe('check-age', () => {
	// Mutants killed: the check-age term is dropped from the STALLED condition
	// (round 4 computes CONVERGING), or it looks at two rounds instead of three
	// (round 3 computes STALLED). Both turn the recorded labels into a FAIL.
	test(
		'three consecutive rounds blocking on one check make the third STALLED though open fell',
		() => {
			trace(
				`## Consult (round 4)\n- PC-4: BLOCKING (subject.txt:1)\n${APPROACH}`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, 'plan-progress-state'), r.out).toBe(
				'OK plan-progress-state',
			);
			expect(ruleLine(r.out, AR), r.out).toBe(`OK ${AR}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: APPROACH ignores the approach/residual flag (cap[c]).
	test(
		'a consult without approach: and residual: lines fails',
		() => {
			trace('## Consult (round 4)\n- PC-4: BLOCKING (subject.txt:1)');
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, AR), r.out).toBe(
				`FAIL ${AR}: round-4 is STALLED on check(s) C2 blocking in three consecutive rounds and is followed by round 5, but the consult section with the greatest K <= 4 has no approach: <RIGHT|WRONG> - <reason> and residual: <text or none> lines`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// PC-15. Mutant killed: any consult section with approach lines counts,
	// not only the one with the greatest K <= N.
	test(
		'approach lines in an older consult do not satisfy the latest one',
		() => {
			trace(
				`## Consult (round 2)\n- PC-2: BLOCKING (subject.txt:1)\n${APPROACH}\n\n## Consult (round 4)\n- PC-4: BLOCKING (subject.txt:1)`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, AR), r.out).toMatch(
				new RegExp(`^FAIL ${AR}: round-4 `),
			);
		},
		TEST_TIMEOUT_MS,
	);

	// PC-15. Mutant killed: LEDGER_SCAN_AWK reads only "## Consult (round K)"
	// headings, so the "(round 4, approach)" section is not a consult.
	test(
		'the (round N, approach) heading passes',
		() => {
			trace(
				`## Consult (round 4)\n- PC-4: BLOCKING (subject.txt:1)\n\n## Consult (round 4, approach)\n${APPROACH}`,
			);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, AR), r.out).toBe(`OK ${AR}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});
