import {
	afterAll,
	afterEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Split from trace-check-carry-discharge-lines.test.ts so each file stays under the per-file wall-clock
// ceiling of the Windows unit shard (each case spawns a full trace-check.sh
// pass). Shared fixtures are duplicated, not imported, to keep the files
// self-contained.

// Split from trace-check-carry-discharge.test.ts so each file stays under the
// per-file wall-clock ceiling of the Windows unit shard (each case spawns a
// full phase-4.6 pass). Shared fixtures are duplicated, not imported, to keep
// both files self-contained.

// issue-tracer critic-gate.md "What blocks": every CARRY finding in
// 06a-findings-ledger.md must be discharged, and an undischarged CARRY ID is a
// NEEDS_REVISION item at the final critic. `trace-check.sh phase 4.6` enforces
// that each CARRY ID has a line under the final critic's "## CARRY discharge"
// section carrying a discharging path:line (rule final-carry-discharged).

// Each trace() call runs git plus a full phase-4.6 pass (~11 s on Windows), and
// several tests loop over shapes, so bun's 5 s default is far too short.
setDefaultTimeout(120_000);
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
function run(cwd: string, args: string[], env = process.env) {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, ...args),
		cwd,
		env,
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
	opts: {
		crlf?: boolean;
		unreadableLedger?: boolean;
		review?: string;
		unreadableReview?: boolean;
		failingAwk?: boolean;
	} = {},
) {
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
	const final = `## Reviewed SHA / diff hash\nreviewed-commit: ${head}\ntree-id: ${tree}\n## Verdict\nAPPROVE\n## Review Freshness\nx\n## Acceptance criteria evidence\nAC1 ok\n## CARRY discharge\n${carrySection}\n## Deferred / Scoped-Out / Unwired\nNONE\n`;
	fs.writeFileSync(
		path.join(dir, '09-final-critic.md'),
		opts.crlf ? final.replace(/\n/g, '\r\n') : final,
	);
	if (opts.review !== undefined) {
		const reviewPath = path.join(dir, '06-critic-review.md');
		fs.writeFileSync(reviewPath, opts.review);
		if (opts.unreadableReview) fs.chmodSync(reviewPath, 0o000);
	}
	if (ledger !== null) {
		const ledgerPath = path.join(dir, '06a-findings-ledger.md');
		fs.writeFileSync(ledgerPath, ledger);
		if (opts.unreadableLedger) fs.chmodSync(ledgerPath, 0o000);
	}
	const args = ['phase', '4.6', '--slug', 'issue-1'];
	if (!opts.failingAwk) return run(worktree, args);
	// BASH_ENV defines an awk function that fails only on the latest-class program.
	const env = path.join(canonicalMkdtemp('trace-check-awk-'), 'env.sh');
	roots.push(path.dirname(env));
	fs.writeFileSync(
		env,
		'awk() { case "$*" in *"function norm"*) return 2;; esac; command awk "$@"; }\n',
	);
	const BASH_ENV = env.replace(/\\/g, '/');
	return run(worktree, args, { ...process.env, BASH_ENV });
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

describe('trace-check.sh phase 4.6 CARRY discharge (final-carry-discharged): discharge lines and row shapes', () => {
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

	test('prose with pipes and the word carry is not read as a row', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\nwe carry | on | carry it\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('a claim that starts with carry is read in the ledger shape, not as a class', () => {
		const ledger = `${HEADER}| PC-4 | 1 | BLOCKING | Carry the flag through b.ts | fixed | CLOSED |\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('an owner quote in the documented table-row shape is not read as a class', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n| owner | 2026-12-03 | answer | "PC-1: carry on with option a" |\n| round-4 | 2026-12-03 | exception | "round 4 running under the exception; PC-1 carry" |\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('one discharge line naming two CARRY IDs discharges neither', () => {
		const result = trace(LEDGER, '- PC-2 and PC-12 at src/b.ts:10');
		expect(result.out).toContain(FAIL);
		expect(result.out).toMatch(/FAIL final-carry-discharged: .* PC-12 PC-2$/m);
	});

	test('a fenced ledger row is read as a class, so its discharge is still required', () => {
		const fenced =
			`${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n` +
			'```' +
			`\n| PC-9 | 1 | CARRY | x | y | OPEN |\n` +
			'```' +
			`\n`;
		const result = trace(fenced, 'NONE');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-9');
	});

	test('a fenced row does not stand in for the ledger row of a 06 CARRY ID', () => {
		const review = 'PC-9 | BLOCKING | was CARRY in round 1\n';
		const ledger =
			`${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n` +
			'```' +
			`\n| PC-9 | 1 | BLOCKING | x | y | OPEN |\n` +
			'```' +
			`\n`;
		const result = trace(ledger, 'NONE', { review });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('no row in 06a-findings-ledger.md');
	});

	test('an unclosed fence in the ledger fails the CARRY row check closed', () => {
		const review = 'PC-1 | BLOCKING | was CARRY in round 1\n';
		const ledger =
			`${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n` +
			'```' +
			`\nnotes\n`;
		const result = trace(ledger, 'NONE', { review });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('could not parse 06a-findings-ledger.md');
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
