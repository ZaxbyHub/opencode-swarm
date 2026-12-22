import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	ledgerText,
	phase,
	progress,
	type Round,
	recorded,
	ruleLine,
	TEST_TIMEOUT_MS,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Rules plan-consult-recorded, plan-breaker-grant (phase 3) and pr-owner-grants
// (phase 5), protocol 3.2.0 (critic-gate.md "Escalation ladder"): a STALLED
// round followed by another needs every open ID in a ## Consult (round K
// section with K <= N; round 7 needs some consult at K <= 6 (consults-carried
// counts); every round past 12 needs an owner-grant line of at most four
// rounds with no overlap; each grant quote is shown in the PR body. PC-24: a
// carried trace starts a fresh ledger and its IDs restart at PC-1.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-consult-grant-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const CR = 'plan-consult-recorded';
const GR = 'plan-breaker-grant';
const STEADY = progress({ narrowed: 'PC-1', open: 1 });

/** Rounds first..last: round `first` opens PC-1, the rest narrow it. */
function steadyRounds(count: number, lastVerdict = 'APPROVE'): Round[] {
	return Array.from({ length: count }, (_, i) => {
		if (i === 0) return { findings: ['PC-1 | BLOCKING | a'] };
		return {
			progress: STEADY,
			verdict: i === count - 1 ? lastVerdict : 'NEEDS_REVISION',
		};
	});
}
const steadyLedger = (judged: number, sections = '') =>
	ledgerText(
		Array.from({ length: judged }, () => recorded(STEADY, 'CONVERGING')),
		sections,
	);
const grants = (...lines: string[]) => `## Owner grants\n${lines.join('\n')}`;
const CONSULT2 = '## Consult (round 2)\n- PC-1: BLOCKING (subject.txt:1)';

describe('plan-consult-recorded', () => {
	// Mutant killed: UNCONSULTED is never emitted (the consult membership loop
	// always reports found).
	test(
		'a STALLED round followed by another with an unconsulted open ID fails',
		() => {
			const p2 = progress({ open: 2 });
			const p3 = progress({ closed: 'PC-1,PC-2', open: 0 });
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'] },
					{ progress: p2 },
					{ verdict: 'APPROVE', progress: p3 },
				],
				ledger: ledgerText([
					recorded(p2, 'STALLED'),
					recorded(p3, 'CONVERGING'),
				]),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, CR), r.out).toBe(
				`FAIL ${CR}: round-2 is STALLED and followed by round 3 but open ID(s) PC-1,PC-2 are in no ## Consult (round K section with K <= 2`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: new= IDs join the open set whatever their class, so the
	// CARRY ID PC-3 needs a consult after round 3 stalls.
	test(
		'all open IDs consulted earlier, a new CARRY ID, then STALLED passes with no new consult',
		() => {
			const p2 = progress({ open: 2 });
			const p3 = progress({ new: 'PC-3', open: 2 });
			const p4 = progress({ closed: 'PC-1,PC-2', open: 0 });
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'] },
					{ progress: p2 },
					{ progress: p3, findings: ['PC-3 | CARRY | c'] },
					{ verdict: 'APPROVE', progress: p4 },
				],
				ledger: ledgerText(
					[
						recorded(p2, 'STALLED'),
						recorded(p3, 'STALLED'),
						recorded(p4, 'CONVERGING'),
					],
					'## Consult (round 2)\n- PC-1: BLOCKING (subject.txt:1)\n- PC-2: BLOCKING (subject.txt:1)',
				),
			});
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, CR), r.out).toBe(`OK ${CR}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the reclassified-up term is dropped from the open-set
	// recurrence, so PC-2 (CARRY in round 3, BLOCKING in round 7) never joins.
	test(
		'an ID CARRY in round 3 and BLOCKING in round 7, STALLED, with no consult on it fails',
		() => {
			const p2 = progress({ open: 1 });
			const p3 = progress({ narrowed: 'PC-1', new: 'PC-2', open: 1 });
			const p7 = progress({ open: 2 });
			const p8 = progress({ closed: 'PC-1,PC-2', open: 0 });
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a'] },
					{ progress: p2 },
					{ progress: p3, findings: ['PC-2 | CARRY | b'] },
					{ progress: STEADY },
					{ progress: STEADY },
					{ progress: STEADY },
					{ progress: p7, findings: ['PC-2 | BLOCKING | reclassified'] },
					{ verdict: 'APPROVE', progress: p8 },
				],
				ledger: ledgerText(
					[
						recorded(p2, 'STALLED'),
						recorded(p3, 'CONVERGING'),
						recorded(STEADY, 'CONVERGING'),
						recorded(STEADY, 'CONVERGING'),
						recorded(STEADY, 'CONVERGING'),
						recorded(p7, 'STALLED'),
						recorded(p8, 'CONVERGING'),
					],
					CONSULT2,
				),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, CR), r.out).toBe(
				`FAIL ${CR}: round-7 is STALLED and followed by round 8 but open ID(s) PC-2 are in no ## Consult (round K section with K <= 7`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "last >= 7" round-6 consult condition is removed.
	test(
		'round 7 with no consult at K <= 6 fails',
		() => {
			writeLadderTrace(repo(), {
				rounds: steadyRounds(7),
				ledger: steadyLedger(6),
			});
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, CR), r.out).toBe(
				`FAIL ${CR}: round 7 or later exists but no ## Consult (round K section with K <= 6 is recorded and no consults-carried round is 6 or lower`,
			);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('rounds-carried traces', () => {
	// Mutants killed: the first carried round is judged (its prose progress
	// line then fails the grammar); round 10 is compared with something other
	// than round 9's base count; consults-carried is ignored by ROUND6.
	test(
		'rounds-carried 8: round 9 not judged, round 10 judged against round 9, round 13 needs a grant, consults-carried counts for round 6',
		() => {
			const p10 = progress({ closed: 'PC-1', open: 1 });
			const p11 = progress({ narrowed: 'PC-2', open: 1 });
			const p13 = progress({ closed: 'PC-2', open: 0 });
			const rounds: Round[] = [
				{
					progress: 'progress: carried over from the old slug, not judged',
					findings: ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'],
				},
				{ progress: p10 },
				{ progress: p11 },
				{ progress: p11 },
				{ verdict: 'APPROVE', progress: p13 },
			];
			const progressLines = [
				recorded(p10, 'CONVERGING'),
				recorded(p11, 'CONVERGING'),
				recorded(p11, 'CONVERGING'),
				recorded(p13, 'CONVERGING'),
			];
			const grant = grants(
				'- owner-grant: rounds=13-13 option=d ask=ask-1 quote="one more round"',
			);
			const carried = 'rounds-carried: 8 from old-slug';
			const consults = 'consults-carried: 5 from old-slug';

			writeLadderTrace(repo(), {
				stateExtra: [carried, consults],
				firstRound: 9,
				rounds,
				ledger: ledgerText(progressLines, grant),
			});
			let r = phase(repo(), '3');
			expect(r.code, r.out).toBe(0);
			for (const rule of [
				'plan-progress-state',
				CR,
				GR,
				'plan-rounds-complete',
			])
				expect(ruleLine(r.out, rule), r.out).toBe(`OK ${rule}`);

			writeLadderTrace(repo(), {
				stateExtra: [carried, consults],
				firstRound: 9,
				rounds,
				ledger: ledgerText(progressLines),
			});
			r = phase(repo(), '3');
			expect(ruleLine(r.out, GR), r.out).toBe(
				`FAIL ${GR}: round-13 is past the breaker (round 12) and no owner-grant line under ## Owner grants in 06a-findings-ledger.md covers it`,
			);

			writeLadderTrace(repo(), {
				stateExtra: [carried],
				firstRound: 9,
				rounds,
				ledger: ledgerText(progressLines, grant),
			});
			r = phase(repo(), '3');
			expect(ruleLine(r.out, CR), r.out).toBe(
				`FAIL ${CR}: round 7 or later exists but no ## Consult (round K section with K <= 6 is recorded and no consults-carried round is 6 or lower`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// PC-24. Mutant killed: consults-carried is treated as consulting every
	// open ID, so the fresh PC-1 and PC-2 of this trace pass unconsulted.
	test(
		'a carried trace restarts IDs at PC-1 and they need a consult in this ledger',
		() => {
			const p5 = progress({ open: 2 });
			const p6 = progress({ closed: 'PC-1,PC-2', open: 0 });
			const opts = (sections: string) => ({
				stateExtra: [
					'rounds-carried: 3 from old-slug',
					'consults-carried: 2 from old-slug',
				],
				firstRound: 4,
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BOOKKEEPING | b'] },
					{ progress: p5 },
					{ verdict: 'APPROVE', progress: p6 },
				],
				ledger: ledgerText(
					[recorded(p5, 'STALLED'), recorded(p6, 'CONVERGING')],
					sections,
				),
			});
			writeLadderTrace(repo(), opts(''));
			let r = phase(repo(), '3');
			expect(ruleLine(r.out, CR), r.out).toBe(
				`FAIL ${CR}: round-5 is STALLED and followed by round 6 but open ID(s) PC-1,PC-2 are in no ## Consult (round K section with K <= 5`,
			);
			writeLadderTrace(
				repo(),
				opts(
					'## Consult (round 5)\n- PC-1: BLOCKING (subject.txt:1)\n- PC-2: BOOKKEEPING (subject.txt:1)',
				),
			);
			r = phase(repo(), '3');
			expect(ruleLine(r.out, CR), r.out).toBe(`OK ${CR}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('plan-breaker-grant', () => {
	const thirteen = (grantLines: string[]) =>
		writeLadderTrace(repo(), {
			rounds: steadyRounds(13),
			ledger: steadyLedger(12, `${CONSULT2}\n\n${grants(...grantLines)}`),
		});

	// Mutant killed: GRANTCOV is not emitted for rounds past 12.
	test(
		'round 13 with no grant fails',
		() => {
			thirteen([]);
			const r = phase(repo(), '3');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, GR), r.out).toBe(
				`FAIL ${GR}: round-13 is past the breaker (round 12) and no owner-grant line under ## Owner grants in 06a-findings-ledger.md covers it`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: remove the b - a + 1 <= 4 bound.
	test(
		'a five-round grant fails',
		() => {
			thirteen([
				'owner-grant: rounds=13-17 option=d ask=ask-1 quote="five more"',
			]);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, GR), r.out).toBe(
				`FAIL ${GR}: owner-grant rounds=13-17 covers more than four rounds; round-13 is past the breaker (round 12) and no owner-grant line under ## Owner grants in 06a-findings-ledger.md covers it`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: drop the pairwise overlap test.
	test(
		'overlapping grants fail',
		() => {
			thirteen([
				'owner-grant: rounds=13-14 option=d ask=ask-1 quote="two more"',
				'owner-grant: rounds=14-15 option=d ask=ask-2 quote="two again"',
			]);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, GR), r.out).toBe(
				`FAIL ${GR}: owner-grant rounds=13-14 overlaps rounds=14-15`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the grant pattern accepts option=d only.
	test(
		'an option (c) grant passes',
		() => {
			thirteen([
				'owner-grant: rounds=13-13 option=c ask=ask-1 quote="cut AC4 and review once more"',
			]);
			const r = phase(repo(), '3');
			expect(ruleLine(r.out, GR), r.out).toBe(`OK ${GR}`);
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('pr-owner-grants (phase 5)', () => {
	// Mutant killed: pr_owner_grants is not called from phase5.
	test(
		'a grant quote absent from 10-pr-body.md fails at 3.2.0 and warns at 3.1.0',
		() => {
			const ledger = steadyLedger(
				1,
				grants(
					'owner-grant: rounds=13-14 option=d ask=ask-1 quote="keep going two rounds"',
				),
			);
			let dir = writeLadderTrace(repo(), { rounds: steadyRounds(2), ledger });
			fs.writeFileSync(path.join(dir, '10-pr-body.md'), '## Summary\nx\n');
			let r = phase(repo(), '5');
			expect(r.code, r.out).toBe(1);
			expect(ruleLine(r.out, 'pr-owner-grants'), r.out).toBe(
				'FAIL pr-owner-grants: owner-grant quote(s) from 06a-findings-ledger.md are absent from 10-pr-body.md (list them under ## Owner grants): "keep going two rounds"',
			);

			fs.writeFileSync(
				path.join(dir, '10-pr-body.md'),
				'## Owner grants\n- rounds 13-14: "keep going two rounds"\n',
			);
			r = phase(repo(), '5');
			expect(ruleLine(r.out, 'pr-owner-grants'), r.out).toBe(
				'OK pr-owner-grants',
			);

			// A quote present only outside ## Owner grants does not count.
			fs.writeFileSync(
				path.join(dir, '10-pr-body.md'),
				'## Summary\nthe owner said "keep going two rounds"\n\n## Owner grants\n- rounds 13-14\n\n## Waivers\n"keep going two rounds"\n',
			);
			r = phase(repo(), '5');
			expect(ruleLine(r.out, 'pr-owner-grants'), r.out).toMatch(
				/^FAIL pr-owner-grants: /,
			);

			dir = writeLadderTrace(repo(), {
				protocol: '3.1.0',
				rounds: steadyRounds(2),
				ledger,
			});
			fs.writeFileSync(path.join(dir, '10-pr-body.md'), '## Summary\nx\n');
			r = phase(repo(), '5');
			expect(ruleLine(r.out, 'pr-owner-grants'), r.out).toMatch(
				/^WARN pr-owner-grants: /,
			);
		},
		TEST_TIMEOUT_MS,
	);
});
