import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Split from trace-check-trace-record-discharge.test.ts so each file stays
// under the per-file wall-clock ceiling of the Windows unit shard (each case
// spawns a full phase-4.6 pass). Shared fixtures are duplicated, not
// imported, to keep both files self-contained.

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
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	// One fixture repo per file; each case only recreates the trace directory.
	shared ??= createTraceRepo('trace-check-shared-');
	return shared;
}
function freshTraceDir() {
	return repo().freshTraceDir();
}
function phase46(ledger: string | null, discharge: string) {
	const { worktree, head, tree } = repo();
	const dir = freshTraceDir();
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
const FAIL = 'FAIL final-trace-record-discharged';

describe('trace-check.sh phase 4.6 TRACE_RECORD discharge (final-trace-record-discharged): spellings and row shapes', () => {
	test('open spellings with emphasis, a table cell, a dash or "not true" are read as open (1 of 2)', () => {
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
		]) {
			const result = phase46(LEDGER, `${line}\n- PC-7 true at state.md:3`);
			// Name the probe so a failure says which shape broke.
			expect(`${line} -> ${result.out.includes('marked open: PC-3')}`).toBe(
				`${line} -> true`,
			);
		}
	}, 300_000);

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
});
