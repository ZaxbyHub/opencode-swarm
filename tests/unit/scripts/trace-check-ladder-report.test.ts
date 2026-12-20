import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	ledgerText,
	progress,
	type Round,
	recorded,
	replyText,
	runScript,
	TEST_TIMEOUT_MS,
	TRACE_CHECK,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// `trace-check.sh ladder --slug <slug> [--reply <path>]` (W7): the read-only
// owner page of the plan-critic loop, computed by the same ladder_compute that
// phase 3 and record-round.sh use. Carried item PC-16: parser and usage.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-ladder-report-');
	return shared;
}
const scratch: string[] = [];
afterAll(() => {
	shared?.dispose();
	shared = undefined;
	for (const d of scratch.splice(0))
		fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const STEADY = progress({ narrowed: 'PC-1', open: 1 });
function steadyRounds(count: number): Round[] {
	return Array.from({ length: count }, (_, i) =>
		i === 0
			? { findings: ['PC-1 | BLOCKING | a'] }
			: {
					progress: STEADY,
					verdict: i === count - 1 ? 'APPROVE' : 'NEEDS_REVISION',
				},
	);
}
const ladder = (...extra: string[]) =>
	runScript(repo(), TRACE_CHECK, ['ladder', '--slug', 'issue-1', ...extra]);
const reportLines = (out: string) =>
	out
		.split('\n')
		.filter(
			(l) => l.startsWith('ladder: ') && !l.startsWith('ladder: trace-dir '),
		);

describe('ladder report', () => {
	// Mutants killed: the ladder subcommand falls through to usage (dispatch
	// removed); GRANTCOV or LASTGRANT lines are not printed.
	test(
		'prints the full report for a 14-round trace',
		() => {
			writeLadderTrace(repo(), {
				rounds: steadyRounds(14),
				ledger: ledgerText(
					Array.from({ length: 13 }, () => recorded(STEADY, 'CONVERGING')),
					'## Consult (round 2)\n- PC-1: BLOCKING (subject.txt:1)\n\n## Owner grants\nowner-grant: rounds=13-14 option=d ask=ask-1 quote="two more rounds"',
				),
			});
			const r = ladder();
			expect(r.code, r.err).toBe(0);
			const labels: string[] = [];
			for (let k = 1; k <= 14; k++)
				labels.push(
					`ladder: label round ${k} ${k === 1 ? 'NOT_JUDGED' : 'CONVERGING'}`,
					`ladder: open round ${k} PC-1`,
				);
			expect(reportLines(r.out)).toEqual([
				'ladder: rounds first=1 last=14 total=14 carried=0',
				'ladder: live-round 14',
				'ladder: approve-rounds 14',
				...labels,
				'ladder: round-6-consult present',
				'ladder: breaker round 13 grant 13-14 option=d',
				'ladder: breaker round 14 grant 13-14 option=d',
				'ladder: last-grant 13-14 option=d rounds-since=0',
			]);
		},
		TEST_TIMEOUT_MS,
	);

	// The reviewed trace's shape, with synthetic IDs: 34 rounds, every round a
	// one-in-one-out STALLED round, APPROVE twice, no consult and no grant.
	// Mutants killed: UNCONSULTED only for the last judged round; ROUND6 not
	// emitted; GRANTCOV stops at the first missing grant.
	test(
		'reports the missing consults and grants of a 34-round trace',
		() => {
			const rounds: Round[] = [
				{
					findings: [
						'PC-1 | BLOCKING | a',
						'PC-2 | BLOCKING | b',
						'PC-3 | BLOCKING | c',
					],
				},
			];
			for (let k = 2; k <= 34; k++)
				rounds.push({
					verdict: k === 20 || k === 34 ? 'APPROVE' : 'NEEDS_REVISION',
					progress: progress({
						closed: `PC-${k - 1}`,
						new: `PC-${k + 2}`,
						open: 3,
					}),
					findings: [`PC-${k + 2} | BLOCKING | new in round ${k}`],
				});
			writeLadderTrace(repo(), { rounds });
			const r = ladder();
			expect(r.code, r.err).toBe(0);
			const lines = reportLines(r.out);
			expect(lines).toContain(
				'ladder: rounds first=1 last=34 total=34 carried=0',
			);
			expect(lines).toContain('ladder: approve-rounds 20,34');
			expect(lines).toContain('ladder: label round 34 STALLED');
			const unconsulted = lines.filter((l) =>
				l.startsWith('ladder: unconsulted round '),
			);
			expect(unconsulted).toHaveLength(32);
			expect(unconsulted[0]).toBe('ladder: unconsulted round 2 PC-2,PC-3,PC-4');
			expect(unconsulted[31]).toBe(
				'ladder: unconsulted round 33 PC-33,PC-34,PC-35',
			);
			expect(lines).toContain('ladder: round-6-consult MISSING');
			const missingGrants = lines.filter((l) =>
				/^ladder: breaker round \d+ grant MISSING$/.test(l),
			);
			expect(missingGrants).toHaveLength(22);
			expect(missingGrants[0]).toBe('ladder: breaker round 13 grant MISSING');
			expect(missingGrants[21]).toBe('ladder: breaker round 34 grant MISSING');
			expect(lines).toContain('ladder: last-grant none');
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: --reply is parsed but not added to the computation (no
	// reply-round line, round 4 not labelled).
	test(
		'--reply adds one not-yet-recorded round and refuses a reply for the wrong round',
		() => {
			const p2 = progress({ open: 2 });
			writeLadderTrace(repo(), {
				rounds: [
					{ findings: ['PC-1 | BLOCKING | a', 'PC-2 | BLOCKING | b'] },
					{ progress: p2 },
					{ progress: progress({ closed: 'PC-1', open: 1 }) },
				],
				ledger: ledgerText([recorded(p2, 'STALLED')]),
			});
			const dir = canonicalMkdtemp('ladder-reply-');
			scratch.push(dir);
			const p4 = progress({ closed: 'PC-2', open: 0 });
			const reply = path.join(dir, 'reply.md');
			fs.writeFileSync(
				reply,
				replyText(repo(), 4, { verdict: 'APPROVE', progress: p4 }),
			);
			let r = ladder('--reply', reply);
			expect(r.code, r.err).toBe(0);
			const lines = reportLines(r.out);
			expect(lines).toContain(
				'ladder: rounds first=1 last=4 total=4 carried=0',
			);
			expect(lines).toContain('ladder: live-round 3');
			expect(lines).toContain('ladder: reply-round 4');
			expect(lines).toContain(`ladder: reply-progress ${p4}`);
			expect(lines).toContain('ladder: label round 4 CONVERGING');
			expect(lines).toContain('ladder: unconsulted round 2 PC-1,PC-2');

			fs.writeFileSync(reply, replyText(repo(), 6, { progress: p4 }));
			r = ladder('--reply', reply);
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'the reply is round 6 but the next round of this trace is 4',
			);
			expect(r.out).toBe('');
		},
		TEST_TIMEOUT_MS,
	);
});

describe('parser and usage (PC-16)', () => {
	// Mutant killed: the option parser accepts --reply for every command.
	test(
		'usage names ladder, and --reply with phase exits 2',
		() => {
			writeLadderTrace(repo(), { rounds: steadyRounds(2) });
			let r = runScript(repo(), TRACE_CHECK, ['no-such-command']);
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'ladder --slug <slug> [--reply <path>] [--trace-dir <dir>]',
			);

			r = runScript(repo(), TRACE_CHECK, [
				'phase',
				'3',
				'--slug',
				'issue-1',
				'--reply',
				'x.md',
			]);
			expect(r.code).toBe(2);
			expect(r.err).toContain('usage: trace-check.sh');
			expect(r.out).toBe('');

			r = runScript(repo(), TRACE_CHECK, [
				'ladder',
				'--slug',
				'issue-1',
				'--reply',
			]);
			expect(r.code).toBe(2);
			expect(r.err).toContain('usage: trace-check.sh');
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: ladder_report without its protocol check reads a 3.1.0
	// live file as if it held one round.
	test(
		'ladder refuses a trace below protocol 3.2.0',
		() => {
			writeLadderTrace(repo(), { protocol: '3.1.0', rounds: steadyRounds(2) });
			const r = ladder();
			expect(r.code).toBe(2);
			expect(r.err).toContain(
				'ladder reads the protocol 3.2.0 round archives; state.md protocol is 3.1.0',
			);
		},
		TEST_TIMEOUT_MS,
	);
});
