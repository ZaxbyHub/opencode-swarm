import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

// issue-tracer critic-gate.md "Trace-record findings": a TRACE_RECORD finding
// does not block plan APPROVE, but the record it names must be true before
// publication. `trace-check.sh phase 4.6` enforces that each TRACE_RECORD ID
// of 06a-findings-ledger.md has a line under the final critic's
// "## TRACE_RECORD discharge" section with a path:line and not marked
// "open:" (rule final-trace-record-discharged).
const SCRIPT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
function git(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (p.exitCode === null)
		throw new Error(`git ${args.join(' ')} was killed (timeout or signal)`);
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}
function phase46(ledger: string | null, discharge: string) {
	const worktree = canonicalMkdtemp('trace-check-trace-record-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'base\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	fs.mkdirSync(path.join(worktree, '.git/info'), { recursive: true });
	fs.appendFileSync(
		path.join(worktree, '.git/info/exclude'),
		'.agents/issue-traces/\n',
	);
	const dir = path.join(worktree, '.agents/issue-traces/issue-1');
	fs.mkdirSync(path.join(dir, 'repro'), { recursive: true });
	const head = git(worktree, 'rev-parse', 'HEAD');
	const tree = git(worktree, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		`# Trace State: issue-1\nprotocol: 3.0.0\nphase: 4.6\ntier: S\nclassification: VALID\nbase-ref: main\nbase-sha: ${head}\nfreshness: synced\nphase0-tree-id: ${tree}\ncheckpoint-tree-id: ${tree}\nhandshake: MATCH\ntools: none\nmerge: AWAITING_USER_APPROVAL\nnext-action: test\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n| final-critic | APPROVE | ${head} | ${tree} | 09-final-critic.md |\n`,
	);
	fs.writeFileSync(
		path.join(dir, '01-issue-summary.md'),
		'## Source\nx\n## Observed Behavior\nx\n## Expected Behavior\nx\n## Acceptance Criteria\n- [ ] AC1: works\n## Classification\nVALID\n## Related Issues\nx\n',
	);
	fs.writeFileSync(
		path.join(dir, '09-final-critic.md'),
		`## Reviewed SHA / diff hash\nreviewed-commit: ${head}\ntree-id: ${tree}\n## Verdict\nAPPROVE\n## Review Freshness\nx\n## Acceptance criteria evidence\nAC1 ok\n## CARRY discharge\nNONE\n## TRACE_RECORD discharge\n${discharge}\n## Deferred / Scoped-Out / Unwired\nNONE\n`,
	);
	if (ledger !== null)
		fs.writeFileSync(path.join(dir, '06a-findings-ledger.md'), ledger);
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'phase', '4.6', '--slug', 'issue-1'),
		cwd: worktree,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 120_000,
	});
	if (p.exitCode === null)
		throw new Error(
			`trace-check.sh was killed (timeout or signal): ${p.stderr.toString()}`,
		);
	return { code: p.exitCode, out: p.stdout.toString() };
}

const HEADER =
	'| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n';
const LEDGER = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n| PC-3 | 2 | TRACE_RECORD | PR body count stale | fix before publish | OPEN |\n| PC-7 | 3 | TRACE_RECORD | state.md phase stale | fix | OPEN |\n`;
const OK = 'OK final-trace-record-discharged';
const FAIL = 'FAIL final-trace-record-discharged';

describe('trace-check.sh phase 4.6 TRACE_RECORD discharge (final-trace-record-discharged)', () => {
	test('passes when no ledger exists or it has no TRACE_RECORD rows', () => {
		expect(phase46(null, 'NONE').out).toContain(OK);
		expect(
			phase46(`${HEADER}| PC-1 | 1 | BLOCKING | x | y | CLOSED |\n`, 'NONE')
				.out,
		).toContain(OK);
	});

	test('passes when every TRACE_RECORD ID is shown true with a path:line', () => {
		const result = phase46(
			LEDGER,
			'- PC-3 true: count now 7 at 10-pr-body.md:12\n- PC-7 true at state.md:3',
		);
		expect(result.out).toContain(OK);
	});

	test('one discharge line naming two TRACE_RECORD IDs discharges neither', () => {
		const result = phase46(LEDGER, '- PC-3 and PC-7 true at state.md:3');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-3');
		expect(result.out).toContain('PC-7');
	});

	test('fails naming the TRACE_RECORD ID with no discharge line', () => {
		const result = phase46(LEDGER, '- PC-3 true at 10-pr-body.md:12');
		expect(result.code).toBe(1);
		expect(result.out).toMatch(
			/FAIL final-trace-record-discharged: .*without a discharging path:line: PC-7$/m,
		);
	});

	test('a line marked open fails even when it cites a path:line', () => {
		const result = phase46(
			LEDGER,
			'- PC-3 open: count still 6 at 10-pr-body.md:12\n- PC-7 true at state.md:3',
		);
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('marked open: PC-3');
	});

	test('open spellings with emphasis, a table cell, a dash or "not true" are read as open', () => {
		for (const line of [
			'- PC-3: **open**: count still stale at 10-pr-body.md:12',
			'- PC-3 | OPEN | count still stale at 10-pr-body.md:12',
			'- PC-3: still open - count stale at 10-pr-body.md:12',
			'- PC-3: Open - count stale at 10-pr-body.md:12',
			'- PC-3: NOT true, 10-pr-body.md:12 still says 5',
			// "still open" with no delimiter after it (#4038 review F-001).
			'- PC-3 still open, see 10-pr-body.md:12',
			'- PC-3 still open at 10-pr-body.md:12',
			'- PC-3 (still open): 10-pr-body.md:12',
			// An OPEN last cell with no closing pipe.
			'| PC-3 | 10-pr-body.md:12 | OPEN',
			// "still open" at the end of the line (#4045 review F-5).
			'- PC-3 count stale at 10-pr-body.md:12, still open',
			// A word ending in "not" is not the "not still open" exemption (#4045 review F-3).
			'- PC-3 cannot still open: 10-pr-body.md:12',
			'- PC-3 can not still open: 10-pr-body.md:12',
			'- PC-3 1not still open: 10-pr-body.md:12',
			'- PC-3 can-not still open: 10-pr-body.md:12',
			'- PC-3 do-not still open: 10-pr-body.md:12',
			// The can-not fold must not hide the "not true" marker.
			'- PC-3 can not true, 10-pr-body.md:12 still says 5',
			// Upper-case OPEN in prose and a status field (#4045 review F-1).
			'- PC-3 Status: OPEN, 10-pr-body.md:12',
			'- PC-3 status: open, 10-pr-body.md:12',
			'- PC-3 OPEN, see 10-pr-body.md:12',
			'- PC-3 OPEN (see 10-pr-body.md:12)',
		]) {
			const result = phase46(LEDGER, `${line}\n- PC-7 true at state.md:3`);
			// Name the probe so a failure says which shape broke.
			expect(`${line} -> ${result.out.includes('marked open: PC-3')}`).toBe(
				`${line} -> true`,
			);
		}
	}, 300_000);

	test('a true line that mentions the open count or an open- path is not read as open', () => {
		const result = phase46(
			LEDGER,
			'- PC-3 true: the open count now reads 7 at 10-pr-body.md:12, was reopened, no longer open, not still open, NOT STILL OPEN, still open-source | open now, REOPENED then CLOSED, OPEN-SOURCE, status: opened, status: open123, ID1OPEN, OPEN3\n- PC-7 true at docs/open-questions.md:3',
		);
		expect(result.out).toContain(OK);
	});

	test('a NONE section fails while the ledger has TRACE_RECORD rows', () => {
		const result = phase46(LEDGER, 'NONE');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-3 PC-7');
	});

	test('class spellings with emphasis, backticks, case or a space still read as TRACE_RECORD', () => {
		for (const cls of [
			'`TRACE_RECORD`',
			'**TRACE_RECORD**',
			'trace_record',
			'TRACE RECORD',
			'TRACE_RECORD (PR body)',
		]) {
			const result = phase46(
				`${HEADER}| PC-3 | 2 | ${cls} | x | y | OPEN |\n`,
				'NONE',
			);
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('PC-3');
		}
	}, 300_000);

	test('consult classes are advisory and not read as TRACE_RECORD rows', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | y | CLOSED |\n\n## Consult (round 3)\n| PC-1 | x | TRACE_RECORD | 10-pr-body.md:1 |\n`;
		expect(phase46(ledger, 'NONE').out).toContain(OK);
	});

	test('ledger rows after a consult table, under ###, with no heading or indented, are still read', () => {
		const consult = `${HEADER}| PC-1 | 1 | BLOCKING | x | y | CLOSED |\n\n## Consult (round 3)\n| PC-1 | x | TRACE_RECORD | 10-pr-body.md:1 |\n`;
		for (const tail of [
			`\n### Round 4 rows\n| PC-9 | 4 | TRACE_RECORD | x | y | OPEN |\n`,
			`\n| PC-9 | 4 | TRACE_RECORD | x | y | OPEN |\n`,
			`\n\t| PC-9 | 4 | TRACE_RECORD | x | y | OPEN |\n`,
		]) {
			const result = phase46(`${consult}${tail}`, 'NONE');
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('PC-9');
		}
	}, 300_000);

	test('a ledger row is read by its status cell after any consult shape; consult rows stay advisory', () => {
		const base = `${HEADER}| PC-1 | 1 | BLOCKING | x | y | CLOSED |\n\n`;
		const row = '| PC-9 | 6 | TRACE_RECORD | x | y | OPEN |\n';
		for (const consult of [
			'## Consult (round 6)\n- PC-1: NOT_SHOWN at a.ts:1\nrecommendation: z\n\n',
			'## Consulted IDs\n- PC-1\n\n',
			'## Consult (round 6)\n| read | why |\n|---|---|\n| a.ts | x |\n\n| PC-1 | 6 | TRACE_RECORD | a.ts:1 |\n\n',
			'### consult (round 6)\n| PC-1 | 6 | TRACE_RECORD | a.ts:1 |\n',
			'   ## Consult (round 7)\n| PC-1 | 6 | TRACE_RECORD | a.ts:1 |\n',
		]) {
			const result = phase46(`${base}${consult}${row}`, 'NONE');
			expect(result.out).toMatch(
				/FAIL final-trace-record-discharged: .*path:line: PC-9$/m,
			);
		}
		// Ledger rows straight after a consult list: a pipe inside the claim
		// must not hide the status, and an unrecognised status still reads.
		const consult = '## Consult (round 6)\n- stall: X\n';
		for (const ledgerRow of [
			'| PC-9 | 7 | TRACE_RECORD | regex `a\\|b` | y | OPEN |\n',
			'| PC-9 | 7 | TRACE_RECORD | x | y | still open |\n',
			'| PC-9 | 7 | TRACE_RECORD | x | y | ~~CLOSED~~ OPEN |\n',
		]) {
			const result = phase46(`${base}${consult}${ledgerRow}`, 'NONE');
			expect(result.out).toMatch(
				/FAIL final-trace-record-discharged: .*path:line: PC-9$/m,
			);
		}
	}, 300_000);

	test('a TRACE_RECORD row without a bare PC-<n> ID fails closed', () => {
		const result = phase46(
			`${HEADER}| finding 3 | 2 | TRACE_RECORD | x | y | OPEN |\n`,
			'NONE',
		);
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('without a bare PC-<n> ID');
	});

	test('the CARRY rule still passes alongside (no CARRY rows)', () => {
		const result = phase46(
			LEDGER,
			'- PC-3 true at 10-pr-body.md:12\n- PC-7 true at state.md:3',
		);
		expect(result.out).toContain('OK final-carry-discharged');
	});
});
