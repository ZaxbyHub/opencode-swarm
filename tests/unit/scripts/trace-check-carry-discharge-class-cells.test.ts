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

// Split from trace-check-carry-discharge.test.ts so each file stays under the per-file wall-clock
// ceiling of the Windows unit shard (each case spawns a full trace-check.sh
// pass). Shared fixtures are duplicated, not imported, to keep the files
// self-contained.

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
const OK = 'OK final-carry-discharged';
const FAIL = 'FAIL final-carry-discharged';

describe('trace-check.sh phase 4.6 CARRY discharge (final-carry-discharged)', () => {
	test('a third cell that only mentions carry is not read as the latest class', () => {
		const review = '| PC-2 | round 3 | resolved; no longer a carry |\n';
		const ledger = `${HEADER}| PC-2 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		expect(trace(ledger, 'NONE', { review }).out).toContain(OK);
	});

	test('a CARRY finding in 06 with a ledger row is checked against the ledger', () => {
		const review =
			'## Verdict\nAPPROVE\n## Findings\nPC-2 | CARRY (Phase 4.5) | sweep\n';
		const ledger = `${HEADER}| PC-2 | 1 | CARRY | sweep | Phase 4.5 | OPEN |\n`;
		expect(trace(ledger, 'NONE', { review }).out).toContain(FAIL);
		expect(trace(ledger, '- PC-2 at src/b.ts:10', { review }).out).toContain(
			OK,
		);
	});

	test('an ID reclassified from CARRY to another class later is not required to be CARRY', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		for (const review of [
			'## Round 1\nPC-1 | CARRY (Phase 4.5) | x\n## Round 2\nPC-1 | BLOCKING | x\n',
			'## Round 1\nPC-1 | CARRY | x\n## Round 2\nPC-1 | Phase 4.5 BLOCKING (was CARRY) | x\n',
			'## Round 1\nPC-1 | CARRY | x\n## Round 2\n#### PC-1 [Phase 4.5 BLOCKING] x\n',
		]) {
			expect(trace(ledger, 'NONE', { review }).out, review).toContain(OK);
		}
	});

	test('a 06-critic-review.md the rule cannot parse fails closed', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		const review = 'PC-1 | BLOCKING | x\n';
		expect(trace(ledger, 'NONE', { review }).out).toContain(OK);
		const result = trace(ledger, 'NONE', { review, failingAwk: true });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('could not parse 06-critic-review.md');
	});

	test('plan-critic classes MINOR and TRACE_RECORD are class words', () => {
		for (const row of [
			'PC-1 | MINOR | we carry the flag',
			'PC-1 | TRACE_RECORD | note to carry',
		]) {
			expect(trace(`${HEADER}${row}\n`, 'NONE').out, row).toContain(OK);
		}
	});
});
