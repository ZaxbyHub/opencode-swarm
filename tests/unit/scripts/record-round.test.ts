import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	ledgerText,
	phase,
	progress,
	RECORD_ROUND,
	type Round,
	recorded,
	replyText,
	ruleLine,
	runScript,
	TEST_TIMEOUT_MS,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// record-round.sh (W6): records one plan-critic round of a protocol 3.2.0
// trace. It runs `trace-check.sh ladder --reply` first and refuses (exit 2,
// nothing written) on a missing consult or approach answer, a missing grant
// past round 12, an incomplete round history, or a reply without one
// "## Round N" heading for the next round; otherwise it
// archives the live file, writes the reply with exactly one trailing line
// feed, and appends "- <progress> (<LABEL>)" at the end of "## Progress".
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('record-round-');
	return shared;
}
const scratch: string[] = [];
afterAll(() => {
	shared?.dispose();
	shared = undefined;
	for (const d of scratch.splice(0))
		fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function replyFile(text: string): string {
	const dir = canonicalMkdtemp('record-round-reply-');
	scratch.push(dir);
	const file = path.join(dir, 'reply.md');
	fs.writeFileSync(file, text);
	return file;
}
const record = (reply: string) =>
	runScript(repo(), RECORD_ROUND, ['--slug', 'issue-1', '--reply', reply]);
/** Every file of the trace with its bytes, to prove a refusal wrote nothing. */
function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of fs.readdirSync(dir).sort()) {
		const p = path.join(dir, name);
		if (fs.statSync(p).isFile()) out[name] = fs.readFileSync(p, 'latin1');
	}
	return out;
}

const STEADY = progress({ narrowed: 'PC-1', open: 1 });
function steadyRounds(count: number): Round[] {
	return Array.from({ length: count }, (_, i) =>
		i === 0 ? { findings: ['PC-1 | BLOCKING | a'] } : { progress: STEADY },
	);
}

describe('record-round.sh', () => {
	// Mutants killed: the live file is not archived; the reply's trailing
	// blank lines are kept; the progress line is appended at the end of the
	// ledger instead of the end of ## Progress; the label is left out.
	test(
		'archives the live round, writes one trailing line feed, and appends the progress line with its label',
		() => {
			const p2 = progress({ open: 2 });
			const dir = writeLadderTrace(repo(), {
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'] },
					{ progress: p2 },
				],
				ledger: ledgerText(
					[recorded(p2, 'STALLED')],
					'## Consult (round 2)\n- PC-1: BLOCKING (subject.txt:1)\n- PC-2: BLOCKING (subject.txt:1)',
				),
			});
			const liveBefore = fs.readFileSync(
				path.join(dir, '06-critic-review.md'),
				'latin1',
			);
			const p3 = progress({ closed: 'PC-1,PC-2', open: 0 });
			const text = replyText(repo(), 3, { verdict: 'APPROVE', progress: p3 });
			const r = record(replyFile(`${text}\n\n\r\n`));
			expect(r.code, r.err).toBe(0);
			expect(r.out).toContain(
				'record-round: recorded round 3 (label CONVERGING)',
			);

			expect(
				fs.readFileSync(path.join(dir, '06-critic-review-round2.md'), 'latin1'),
			).toBe(liveBefore);
			expect(
				fs.readFileSync(path.join(dir, '06-critic-review.md'), 'latin1'),
			).toBe(text);
			const ledger = fs.readFileSync(
				path.join(dir, '06a-findings-ledger.md'),
				'utf8',
			);
			expect(ledger).toContain(
				`## Progress\n${recorded(p2, 'STALLED')}\n${recorded(p3, 'CONVERGING')}\n\n## Consult (round 2)`,
			);

			const check = phase(repo(), '3');
			for (const rule of [
				'plan-rounds-complete',
				'plan-progress-state',
				'plan-progress-recorded',
			])
				expect(ruleLine(check.out, rule), check.out).toBe(`OK ${rule}`);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'records round 1 into an empty trace and creates the ## Progress section from round 2',
		() => {
			const dir = writeLadderTrace(repo(), { rounds: steadyRounds(1) });
			fs.rmSync(path.join(dir, '06-critic-review.md'));
			let r = record(
				replyFile(replyText(repo(), 1, { findings: ['PC-1 | BLOCKING | a'] })),
			);
			expect(r.code, r.err).toBe(0);
			expect(fs.existsSync(path.join(dir, '06a-findings-ledger.md'))).toBe(
				false,
			);

			const p2 = progress({ closed: 'PC-1', open: 0 });
			r = record(
				replyFile(replyText(repo(), 2, { verdict: 'APPROVE', progress: p2 })),
			);
			expect(r.code, r.err).toBe(0);
			expect(
				fs.readFileSync(path.join(dir, '06a-findings-ledger.md'), 'utf8'),
			).toBe(`## Progress\n${recorded(p2, 'CONVERGING')}\n`);
			expect(fs.existsSync(path.join(dir, '06-critic-review-round1.md'))).toBe(
				true,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: record-round writes before checking the ladder exit code.
	test(
		'refuses a reply with no ## Round N heading and an existing archive, writing nothing',
		() => {
			const dir = writeLadderTrace(repo(), {
				rounds: steadyRounds(2),
				ledger: ledgerText([recorded(STEADY, 'CONVERGING')]),
			});
			const before = snapshot(dir);
			let r = record(replyFile('a reply with no round heading\n'));
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'the reply must hold exactly one ## Round N heading (found 0)',
			);
			expect(r.err).toContain('record-round: refused, nothing was written');
			expect(snapshot(dir)).toEqual(before);

			fs.writeFileSync(path.join(dir, '06-critic-review-round2.md'), 'stale\n');
			const withArchive = snapshot(dir);
			r = record(replyFile(replyText(repo(), 3, { progress: STEADY })));
			expect(r.code).toBe(2);
			expect(r.err).toContain('06-critic-review-round2.md already exists');
			expect(snapshot(dir)).toEqual(withArchive);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the reply-round "error round K:" ladder refusal is removed.
	test(
		'refuses a reply whose new= ID has no finding line, writing nothing',
		() => {
			const dir = writeLadderTrace(repo(), {
				rounds: steadyRounds(2),
				ledger: ledgerText([recorded(STEADY, 'CONVERGING')]),
			});
			const before = snapshot(dir);
			const r = record(
				replyFile(
					replyText(repo(), 3, {
						progress: progress({ narrowed: 'PC-1', new: 'PC-9', open: 2 }),
					}),
				),
			);
			expect(r.code).toBe(2);
			expect(r.err).toContain('record-round: refused, nothing was written');
			expect(r.err).toContain('PC-9 has no finding line');
			expect(snapshot(dir)).toEqual(before);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "unconsulted round N-1" refusal is removed.
	test(
		'exits 2 when the previous round is STALLED and an open ID has no consult',
		() => {
			const p2 = progress({ open: 1 });
			const dir = writeLadderTrace(repo(), {
				rounds: [{ findings: ['PC-1 | BLOCKING | a'] }, { progress: p2 }],
				ledger: ledgerText([recorded(p2, 'STALLED')]),
			});
			const before = snapshot(dir);
			const r = record(
				replyFile(
					replyText(repo(), 3, {
						progress: progress({ closed: 'PC-1', open: 0 }),
					}),
				),
			);
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'round 2 is STALLED and open ID(s) PC-1 have no ## Consult',
			);
			expect(snapshot(dir)).toEqual(before);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "breaker round K grant MISSING" refusal is removed.
	test(
		'exits 2 on round 13 with no grant covering round 13, and records it once a grant does',
		() => {
			const progressLines = Array.from({ length: 11 }, () =>
				recorded(STEADY, 'CONVERGING'),
			);
			const consult = '## Consult (round 2)\n- PC-1: BLOCKING (subject.txt:1)';
			const dir = writeLadderTrace(repo(), {
				rounds: steadyRounds(12),
				ledger: ledgerText(progressLines, consult),
			});
			const before = snapshot(dir);
			const reply = replyFile(replyText(repo(), 13, { progress: STEADY }));
			let r = record(reply);
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'round 13 is past the breaker (round 12) and no owner-grant line',
			);
			expect(snapshot(dir)).toEqual(before);

			fs.writeFileSync(
				path.join(dir, '06a-findings-ledger.md'),
				ledgerText(
					progressLines,
					`${consult}\n\n## Owner grants\nowner-grant: rounds=13-14 option=d ask=ask-1 quote="two more rounds"`,
				),
			);
			r = record(reply);
			expect(r.code, r.err).toBe(0);
			expect(fs.existsSync(path.join(dir, '06-critic-review-round12.md'))).toBe(
				true,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the history-error refusal is removed (or runs after the
	// ladder exit-status check), so a missing archive gets only the generic
	// "ladder --reply exited 1" refusal and not the round-history message.
	test(
		'refuses when a round archive is missing, naming the round history, writing nothing',
		() => {
			const dir = writeLadderTrace(repo(), {
				rounds: steadyRounds(3),
				ledger: ledgerText(
					Array.from({ length: 2 }, () => recorded(STEADY, 'CONVERGING')),
				),
				omitArchives: [2],
			});
			const before = snapshot(dir);
			const r = record(replyFile(replyText(repo(), 4, { progress: STEADY })));
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'record-round: refused, nothing was written: the round history is incomplete',
			);
			expect(r.err).toContain(
				'missing round archive 06-critic-review-round<K>.md for K = 2 (live round 3)',
			);
			expect(snapshot(dir)).toEqual(before);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "approach round N-1 MISSING" refusal is removed, so
	// a round follows a check-age STALLED round whose consult never answered
	// the approach question. Fixture: trace-check-plan-check-age.test.ts with
	// round 4 live; PC-4, the one open ID, is consulted, so only the approach
	// lines are missing.
	test(
		'refuses the round after a check-age STALLED round whose consult has no approach: lines, and records it once they exist',
		() => {
			const c2 = progress({ closed: 'PC-1', open: 3, checks: 'C2' });
			const c3 = progress({ closed: 'PC-2', open: 2, checks: 'C2' });
			const c4 = progress({ closed: 'PC-3', open: 1, checks: 'C2' });
			const entries = [
				recorded(c2, 'CONVERGING'),
				recorded(c3, 'CONVERGING'),
				recorded(c4, 'STALLED'),
			];
			const consult = '## Consult (round 4)\n- PC-4: BLOCKING (subject.txt:1)';
			const dir = writeLadderTrace(repo(), {
				rounds: [
					{
						findings: [
							'PC-1 | BLOCKING | a',
							'PC-2 | BLOCKING | b',
							'PC-3 | BLOCKING | c',
							'PC-4 | BLOCKING | d',
						],
					},
					{ progress: c2 },
					{ progress: c3 },
					{ progress: c4 },
				],
				ledger: ledgerText(entries, consult),
			});
			const before = snapshot(dir);
			const reply = replyFile(
				replyText(repo(), 5, {
					verdict: 'APPROVE',
					progress: progress({ closed: 'PC-4', open: 0 }),
				}),
			);
			let r = record(reply);
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'record-round: refused, nothing was written: round 4 is STALLED by check age (checks C2), and the ## Consult (round K section with the greatest K <= 4 in 06a-findings-ledger.md is missing or has no approach: <RIGHT|WRONG> - <reason> and residual: <text or none> lines',
			);
			expect(snapshot(dir)).toEqual(before);

			fs.writeFileSync(
				path.join(dir, '06a-findings-ledger.md'),
				ledgerText(entries, `${consult}\napproach: WRONG - x\nresidual: none`),
			);
			r = record(reply);
			expect(r.code, r.err).toBe(0);
			expect(r.out).toContain(
				'record-round: recorded round 5 (label CONVERGING)',
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the "round-6-consult MISSING" refusal is removed.
	test(
		'refuses round 7 with no ## Consult (round K<=6) section, writing nothing',
		() => {
			const dir = writeLadderTrace(repo(), {
				rounds: steadyRounds(6),
				ledger: ledgerText(
					Array.from({ length: 5 }, () => recorded(STEADY, 'CONVERGING')),
				),
			});
			const before = snapshot(dir);
			const r = record(replyFile(replyText(repo(), 7, { progress: STEADY })));
			expect(r.code).toBe(2);
			expect(r.err).toContain('record-round: refused, nothing was written');
			expect(r.err).toContain('no ## Consult (round K section with K <= 6');
			expect(snapshot(dir)).toEqual(before);
		},
		TEST_TIMEOUT_MS,
	);
});
