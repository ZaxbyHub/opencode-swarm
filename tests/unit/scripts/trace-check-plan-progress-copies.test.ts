import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Split from trace-check-plan-progress.test.ts so each file stays under the per-file wall-clock
// ceiling of the Windows unit shard (each case spawns a full trace-check.sh
// pass). Shared fixtures are duplicated, not imported, to keep the files
// self-contained.

// issue-tracer critic-gate.md "Progress check": the critic reports a
// `progress:` line in every plan-critic round from round 2 on, and the
// orchestrator copies it verbatim under `## Progress` in
// 06a-findings-ledger.md. `trace-check.sh phase 3` enforces the copy (rule
// plan-progress-recorded), so the escalation ladder cannot be skipped by
// leaving the progress record out.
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
function phase3(rounds: string, ledger: string | null) {
	const { worktree, head, tree } = repo();
	const dir = freshTraceDir();
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		`# Trace State: issue-1\nprotocol: 3.0.0\nphase: 3\ntier: S\nclassification: VALID\nbase-ref: main\nbase-sha: ${head}\nfreshness: synced\nphase0-tree-id: ${tree}\ncheckpoint-tree-id: ${tree}\nhandshake: MATCH\ntools: none\nmerge: AWAITING_USER_APPROVAL\nnext-action: test\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n| plan-critic | APPROVE | ${head} | ${tree} | 06-critic-review.md |\n`,
	);
	fs.writeFileSync(
		path.join(dir, '05-fix-plan.md'),
		'## Selected Fix\nx\n## Candidate Fixes\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n',
	);
	fs.writeFileSync(
		path.join(dir, '06-critic-review.md'),
		`## Reviewed SHA / diff hash\nreviewed-commit: ${head}\ntree-id: ${tree}\n## Verdict\nAPPROVE\n## Check replay\nx\n${rounds}`,
	);
	fs.writeFileSync(path.join(dir, '07-approved-plan.md'), '## Plan\nx\n');
	if (ledger !== null)
		fs.writeFileSync(path.join(dir, '06a-findings-ledger.md'), ledger);
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'phase', '3', '--slug', 'issue-1'),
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

const P2 =
	'progress: closed=PC-1 narrowed= widened= reopened= new=PC-4 new_on_unchanged= open=1';
const P3 =
	'progress: closed=PC-4 narrowed= widened= reopened= new= new_on_unchanged= open=0';
const ROUNDS = `## Round 1\nfirst pass\n## Round 2\n## Findings\n${P2}\n- PC-4 | BLOCKING | x\n## Round 3\n## Findings\n${P3}\nNONE\n`;
const ledgerWith = (progress: string) =>
	`| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Progress\n${progress}\n`;
const OK = 'OK plan-progress-recorded';
const FAIL = 'FAIL plan-progress-recorded';

describe('trace-check.sh phase 3 progress record (plan-progress-recorded)', () => {
	test('a copy outside the ## Progress section does not count', () => {
		const ledger = `${ledgerWith('NONE')}\n## Notes\n${P2}\n${P3}\n`;
		expect(phase3(ROUNDS, ledger).out).toContain(FAIL);
	});

	test('an edited copy does not count (open=1 is not open=10)', () => {
		const edited = P2.replace('open=1', 'open=10');
		const result = phase3(
			ROUNDS,
			ledgerWith(`${edited} -> STALLED\n${P3} -> CONVERGING`),
		);
		expect(result.out).toMatch(/FAIL plan-progress-recorded: .* round-2$/m);
	});

	test('two rounds with the same progress text need two copies', () => {
		const rounds = `## Round 1\nx\n## Round 2\n${P2}\n## Round 3\n${P2}\n`;
		expect(phase3(rounds, ledgerWith(`${P2} -> STALLED`)).out).toContain(FAIL);
		expect(
			phase3(rounds, ledgerWith(`${P2} -> STALLED\n${P2} -> STALLED`)).out,
		).toContain(OK);
	});

	test('CRLF artifacts are parsed', () => {
		const result = phase3(
			ROUNDS.replace(/\n/g, '\r\n'),
			ledgerWith(`${P2} -> CONVERGING\n${P3} -> CONVERGING`).replace(
				/\n/g,
				'\r\n',
			),
		);
		expect(result.out).toContain(OK);
	});
});

describe('trace-check.sh phase 3 progress copy result in parentheses', () => {
	test('a copy ending "(CONVERGING)" counts', () => {
		const rounds = `## Round 1\nOWNER: None\n## Round 2\n${P2}\nOWNER: None\n`;
		const result = phase3(rounds, ledgerWith(`${P2} (CONVERGING)`));
		expect(result.out).toContain('OK plan-progress-recorded');
		expect(result.out).toContain('OK plan-owner-line');
	});

	test('an unbalanced "CONVERGING)" does not count', () => {
		const rounds = `## Round 1\nOWNER: None\n## Round 2\n${P2}\nOWNER: None\n`;
		const result = phase3(rounds, ledgerWith(`${P2} CONVERGING)`));
		expect(result.out).toContain('FAIL plan-progress-recorded');
	});

	test('a round heading with trailing whitespace still needs its copy', () => {
		const rounds = `## Round 1\nOWNER: None\n## Round 2\t\n${P2}\nOWNER: None\n`;
		const result = phase3(rounds, ledgerWith(''));
		expect(result.out).toMatch(/FAIL plan-progress-recorded: .* round-2$/m);
	});
});
