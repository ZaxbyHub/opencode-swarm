import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

// issue-tracer critic-gate.md "What blocks": every CARRY finding in
// 06a-findings-ledger.md must be discharged, and an undischarged CARRY ID is a
// NEEDS_REVISION item at the final critic. `trace-check.sh phase 4.6` enforces
// that each CARRY ID has a line under the final critic's "## CARRY discharge"
// section carrying a discharging path:line (rule final-carry-discharged).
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
function trace(
	ledger: string | null,
	carrySection: string,
	opts: { crlf?: boolean } = {},
) {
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
	const final = `## Reviewed SHA / diff hash\nreviewed-commit: ${head}\ntree-id: ${tree}\n## Verdict\nAPPROVE\n## Review Freshness\nx\n## Acceptance criteria evidence\nAC1 ok\n## CARRY discharge\n${carrySection}\n## Deferred / Scoped-Out / Unwired\nNONE\n`;
	fs.writeFileSync(
		path.join(dir, '09-final-critic.md'),
		opts.crlf ? final.replace(/\n/g, '\r\n') : final,
	);
	if (ledger !== null)
		fs.writeFileSync(path.join(dir, '06a-findings-ledger.md'), ledger);
	return run(worktree, ['phase', '4.6', '--slug', 'issue-1']);
}

const HEADER =
	'| ID | round opened | class | verbatim claim | response | status |\n|---|---|---|---|---|---|\n';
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
const OK = 'OK final-carry-discharged';
const FAIL = 'FAIL final-carry-discharged';

describe('trace-check.sh phase 4.6 CARRY discharge (final-carry-discharged)', () => {
	test('passes when no findings ledger exists', () => {
		expect(trace(null, 'NONE').out).toContain(OK);
	});

	test('passes when the ledger has no CARRY rows', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('passes when every CARRY ID has a discharging path:line', () => {
		const result = trace(
			LEDGER,
			'- PC-2 discharged at src/b.ts:10\n- PC-12 discharged at src/guard.ts:4',
		);
		expect(result.out).toContain(OK);
	});

	test('a NONE section fails while the ledger has CARRY rows', () => {
		const result = trace(LEDGER, 'NONE');
		expect(result.code).toBe(1);
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-2');
		expect(result.out).toContain('PC-12');
	});

	test('fails naming the CARRY ID that has no discharge line', () => {
		const result = trace(LEDGER, '- PC-2 discharged at src/b.ts:10');
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/FAIL final-carry-discharged: .* PC-12$/m);
	});

	test('a longer ID does not discharge its prefix (PC-12 is not PC-1)', () => {
		const ledger = `${HEADER}| PC-1 | 1 | CARRY | x | Phase 4.2 | OPEN |\n`;
		expect(trace(ledger, '- PC-12 at src/b.ts:10').out).toContain(FAIL);
	});

	test('a mention without a path:line is not a discharge', () => {
		const ledger = `${HEADER}| PC-2 | 1 | CARRY | x | Phase 4.2 | OPEN |\n`;
		const result = trace(ledger, '- PC-2: NOT discharged, no path:line found');
		expect(result.out).toContain(FAIL);
	});

	test('a time of day is not a path:line', () => {
		const ledger = `${HEADER}| PC-2 | 1 | CARRY | x | Phase 4.2 | OPEN |\n`;
		const result = trace(ledger, '- PC-2: NOT discharged (time 12:30)');
		expect(result.out).toContain(FAIL);
	});

	test('consult tables are advisory and not read as ledger rows', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Consult (round 3)\n| ID | stall | class | evidence |\n|---|---|---|---|\n| PC-3 | x | CARRY | src/a.ts:1 |\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('a CARRY row in a section after a consult section is still read', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Consult (round 3)\n| PC-1 | x | NOT_SHOWN | src/a.ts:1 |\n\n## Round 4 findings\n${HEADER}| PC-5 | 4 | CARRY | x | Phase 4.5 | OPEN |\n`;
		const result = trace(ledger, 'NONE');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-5');
	});

	test('an ID followed by letters does not discharge the bare ID (PC-1extra is not PC-1)', () => {
		const ledger = `${HEADER}| PC-1 | 1 | CARRY | x | Phase 4.2 | OPEN |\n`;
		expect(trace(ledger, '- PC-1extra at src/a.ts:4').out).toContain(FAIL);
	});

	test('a discharge cited only outside the CARRY discharge section does not count', () => {
		const ledger = `${HEADER}| PC-2 | 1 | CARRY | x | Phase 4.2 | OPEN |\n`;
		const result = trace(ledger, 'NONE\n## Review Notes\nPC-2 at src/b.ts:10');
		expect(result.out).toContain(FAIL);
	});

	test('emphasis, backticks, case and a trailing note in the class cell still read as CARRY', () => {
		for (const row of [
			'| `PC-2` | 1 | CARRY | x | y | OPEN |',
			'| PC-2 | 1 | CARRY (4.2) | x | y | OPEN |',
			'| PC-2 | 1 | **CARRY** | x | y | OPEN |',
			'| PC-2 | 1 | Carry | x | y | OPEN |',
			'| _PC-2_ | 1 | _CARRY_ | x | y | OPEN |',
			'| PC-2 | 1 | __carry__ | x | y | OPEN |',
		]) {
			const result = trace(`${HEADER}${row}\n`, 'NONE');
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('PC-2');
		}
	});

	test('a CARRY row without a bare PC-<n> ID fails closed', () => {
		const ledger = `${HEADER}| finding 2 | 1 | CARRY | x | y | OPEN |\n`;
		const result = trace(ledger, 'NONE');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('without a bare PC-<n> ID');
	});

	test('CRLF ledger and CRLF final-critic artifact are parsed', () => {
		const result = trace(
			LEDGER.replace(/\n/g, '\r\n'),
			'- PC-2 at src/b.ts:10\n- PC-12 at src/guard.ts:4',
			{ crlf: true },
		);
		expect(result.out).toContain(OK);
	});
});
