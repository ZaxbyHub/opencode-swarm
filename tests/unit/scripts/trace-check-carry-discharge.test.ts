import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

// issue-tracer critic-gate.md "What blocks": every CARRY finding in
// 06a-findings-ledger.md must be discharged, and an undischarged CARRY ID is a
// NEEDS_REVISION item at the final critic. `trace-check.sh phase 4.6` enforces
// that each CARRY ID is named under the final critic's
// "## Deferred / Scoped-Out / Unwired" section (rule final-carry-discharged).
const SCRIPT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});
function git(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}
function run(cwd: string, args: string[]) {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, ...args),
		cwd,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	return { code: p.exitCode, out: p.stdout.toString() };
}
function trace(ledger: string | null, deferredSection: string) {
	const worktree = canonicalMkdtemp('trace-check-carry-');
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
		`## Reviewed SHA / diff hash\nreviewed-commit: ${head}\ntree-id: ${tree}\n## Verdict\nAPPROVE\n## Review Freshness\nx\n## Deferred / Scoped-Out / Unwired\n${deferredSection}\n## Acceptance criteria evidence\nAC1 ok\n`,
	);
	if (ledger !== null)
		fs.writeFileSync(path.join(dir, '06a-findings-ledger.md'), ledger);
	return run(worktree, ['phase', '4.6', '--slug', 'issue-1']);
}

const LEDGER = [
	'# Findings ledger',
	'',
	'| ID | round opened | class | verbatim claim | response | status |',
	'|---|---|---|---|---|---|',
	'| PC-1 | 1 | BLOCKING | fails AC1 | fixed | CLOSED |',
	'| PC-2 | 1 | CARRY | sweep must cover b.ts | Phase 4.2 | OPEN |',
	'| PC-12 | 2 | CARRY | guard must be wired | Phase 4.5 | OPEN |',
	'',
	'## Consult (round 3)',
	'| PC-1 | NOT_SHOWN | x |',
	'',
].join('\n');

describe('trace-check.sh phase 4.6 CARRY discharge (final-carry-discharged)', () => {
	test('passes when no findings ledger exists', () => {
		const result = trace(null, 'none');
		expect(result.out).toContain('OK final-carry-discharged');
	});

	test('passes when the ledger has no CARRY rows', () => {
		const result = trace(
			'| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n',
			'none',
		);
		expect(result.out).toContain('OK final-carry-discharged');
	});

	test('passes when every CARRY ID is discharged in the Deferred section', () => {
		const result = trace(
			LEDGER,
			'- PC-2 discharged at src/b.ts:10\n- PC-12 discharged at src/guard.ts:4',
		);
		expect(result.out).toContain('OK final-carry-discharged');
	});

	test('fails naming the CARRY ID missing from the Deferred section', () => {
		const result = trace(LEDGER, '- PC-2 discharged at src/b.ts:10');
		expect(result.code).toBe(1);
		expect(result.out).toContain('FAIL final-carry-discharged');
		expect(result.out).toContain('PC-12');
	});

	test('a prefix ID does not discharge a longer ID (PC-1 is not PC-12)', () => {
		const result = trace(LEDGER, '- PC-1 and PC-2 discharged');
		expect(result.out).toContain('FAIL final-carry-discharged');
		expect(result.out).toContain('PC-12');
	});

	test('a CARRY ID cited only outside the Deferred section is not a discharge', () => {
		const ledger =
			'| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n| PC-2 | 1 | CARRY | x | Phase 4.2 | OPEN |\n';
		const result = trace(ledger, 'none\n## Review Notes\nPC-2 at src/b.ts:10');
		expect(result.out).toContain('FAIL final-carry-discharged');
	});

	test('CRLF ledgers are parsed', () => {
		const result = trace(
			LEDGER.replace(/\n/g, '\r\n'),
			'- PC-2 at src/b.ts:10',
		);
		expect(result.out).toContain('FAIL final-carry-discharged');
		expect(result.out).toContain('PC-12');
	});
});
