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
const ledgerWith = (progress: string) =>
	`| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Progress\n${progress}\n`;
const OK = 'OK plan-progress-recorded';
const FAIL = 'FAIL plan-progress-recorded';

// critic-gate.md findings template: every round ends with "OWNER: <question>"
// or "OWNER: None"; step 0a of the escalation ladder routes on it, so
// `trace-check.sh phase 3` (rule plan-owner-line) fails a round without one.
describe('trace-check.sh phase 3 owner line (plan-owner-line)', () => {
	const OWNER_OK = 'OK plan-owner-line';
	const OWNER_FAIL = 'FAIL plan-owner-line';
	const ledger = ledgerWith(`${P2} -> CONVERGING`);

	test('passes when every round has an OWNER line, in any emphasis or list form', () => {
		const rounds = `## Round 1\nfirst pass\nOWNER: None\n## Round 2\n${P2}\n- **OWNER:** is the API public?\n`;
		const result = phase3(rounds, ledger);
		expect(result.out).toContain(OWNER_OK);
		expect(result.code).toBe(0);
	});

	test('fails naming each round with no OWNER line or an empty one', () => {
		const rounds = `## Round 1\nOWNER: None\n## Round 2\n${P2}\n## Round 3\n${P3}\nOWNER:\n`;
		const result = phase3(
			rounds,
			ledgerWith(`${P2} -> CONVERGING\n${P3} -> CONVERGING`),
		);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/FAIL plan-owner-line: .* round-2 round-3$/m);
	});

	test('a pre-ledger trace warns instead of failing', () => {
		const result = phase3('## Round 1\nfirst pass\n', null);
		expect(result.out).not.toContain(OWNER_FAIL);
		expect(result.out).toContain(
			'WARN plan-owner-line: no non-empty OWNER: line in 06-critic-review.md for round-1 (trace predates the findings ledger)',
		);
	});

	test('a round-1 trace with a ledger fails when round 1 has no OWNER line', () => {
		const result = phase3('## Round 1\nfirst pass\n', ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/FAIL plan-owner-line: .* round-1$/m);
	});

	test('an OWNER line in a code fence or a responses section does not count', () => {
		const rounds = `## Round 1\n\`\`\`\nOWNER: None\n\`\`\`\n## Round 1 responses\nOWNER: None\n## Round 2\n${P2}\nOWNER: None\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/FAIL plan-owner-line: .* round-1$/m);
	});

	test('an unclosed fence fails instead of hiding later rounds', () => {
		const rounds = `## Round 1\nOWNER: None\n\`\`\`\n## Round 2\n${P2}\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(
			/FAIL plan-owner-line: unclosed code fence; ## Round heading inside a code fence in 06-critic-review\.md$/m,
		);
	});

	test('a round heading inside a closed fence fails', () => {
		const rounds = `## Round 1\nOWNER: None\n\`\`\`markdown\n## Round 2\n${P2}\n\`\`\`\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(
			/FAIL plan-owner-line: ## Round heading inside a code fence in 06-critic-review\.md$/m,
		);
	});

	const ONLY_ROUND_1 =
		/FAIL plan-owner-line: no non-empty OWNER: line in 06-critic-review\.md for round-1$/m;

	test('a fence closes only on its own marker, at least as long', () => {
		const rounds = `## Round 1\n\`\`\`\`\n~~~\nOWNER: None\n\`\`\`\nOWNER: None\n\`\`\`\`\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(ONLY_ROUND_1);
	});

	test('a fence of the other character does not close it', () => {
		const rounds = `## Round 1\n\`\`\`\n~~~\nOWNER: None\n\`\`\`\n`;
		const result = phase3(rounds, ledger);
		expect(result.out).toMatch(ONLY_ROUND_1);
	});

	test('a closer with trailing text does not close the fence', () => {
		const rounds = `## Round 1\n\`\`\`\nx\n\`\`\` trailing\nOWNER: None\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(
			/FAIL plan-owner-line: no non-empty OWNER: line in 06-critic-review\.md for round-1; unclosed code fence in 06-critic-review\.md$/m,
		);
	});

	test('inline code and 4-space indented backticks are not fences', () => {
		const rounds = `## Round 1\n\`\`\`x\`\`\` is inline code\n    \`\`\`\nOWNER: None\n`;
		const result = phase3(rounds, ledger);
		expect(result.out).toContain(OWNER_OK);
	});

	test('a round heading with trailing whitespace is still a round', () => {
		const rounds = `## Round 1 \nOWNER: None\n## Round 2\t\n${P2}\n`;
		const result = phase3(rounds, ledger);
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/FAIL plan-owner-line: .* round-2$/m);
	});

	test('the next ## heading ends a responses section', () => {
		const rounds = `## Round 1\nfirst pass\n## Round 1 responses\nnotes\n## Verdict\nOWNER: None\n`;
		const result = phase3(rounds, ledger);
		expect(result.out).toContain(OWNER_OK);
	});
});
