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

	test('a CARRY row after a consult section with no new "## " heading is read', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Consult (round 3)\n| PC-1 | x | NOT_SHOWN | src/a.ts:1 |\n\n### Round 4\n| PC-7 | 4 | CARRY | x | Phase 4.5 | OPEN |\n`;
		const result = trace(ledger, 'NONE');
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('PC-7');
	});

	test('a claim cell that mentions carry does not make a row CARRY', () => {
		for (const row of [
			'| PC-1 | 1 | BLOCKING | must carry the flag | fixed | CLOSED |',
			'PC-4 | BLOCKING | the carry flag is dropped',
		]) {
			expect(trace(`${HEADER}${row}\n`, 'NONE').out, row).toContain(OK);
		}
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
});
