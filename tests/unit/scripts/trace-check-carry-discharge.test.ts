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

describe('trace-check.sh phase 4.6 CARRY discharge (final-carry-discharged)', () => {
	test('passes when no findings ledger exists', () => {
		expect(trace(null, 'NONE').out).toContain(OK);
	});

	test('with no ledger, a CARRY finding in 06-critic-review.md fails closed', () => {
		const review =
			'## Verdict\nAPPROVE\n## Findings\nPC-1 | CARRY (Phase 4.5) | the sweep must also cover b.ts\n';
		const result = trace(null, 'NONE', { review });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('06a-findings-ledger.md is missing');
	});

	test('with no ledger, a review without a CARRY finding passes', () => {
		const review =
			'## Verdict\nAPPROVE\n## Findings\nPC-1 | BLOCKING | fails AC1\n';
		expect(trace(null, 'NONE', { review }).out).toContain(OK);
	});

	test('a CARRY finding in 06 with no ledger row fails even when a ledger exists', () => {
		const review =
			'## Round 1\nNEEDS_REVISION\nPC-1 | BLOCKING | fails AC1\n## Round 2\n## Verdict\nAPPROVE\n## Findings\nPC-2 | CARRY (Phase 4.5) | sweep must cover b.ts\n';
		for (const ledger of [
			`${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n`,
			HEADER,
		]) {
			const result = trace(ledger, 'NONE', { review });
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('no row in 06a-findings-ledger.md');
		}
	});

	test('a consult row does not stand in for the ledger row of a 06 CARRY ID', () => {
		const review = 'PC-3 | BLOCKING | was CARRY in round 1\n';
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n## Consult (round 3)\n| PC-3 | CARRY | stall | a.ts:1 |\n`;
		const result = trace(ledger, 'NONE', { review });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('no row in 06a-findings-ledger.md');
	});

	test('a short non-ledger row, or a consult row behind a mismatched fence, is not a ledger row', () => {
		const review = 'PC-3 | BLOCKING | was CARRY in round 1\n';
		for (const tail of [
			'| PC-3 | noted |\n',
			'~~~\n```\n## Notes\n~~~\n## Consult (round 3)\n| PC-3 | CARRY | stall | a.ts:1 |\n',
		]) {
			const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n\n${tail}`;
			const result = trace(ledger, 'NONE', { review });
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('no row in 06a-findings-ledger.md');
		}
	}, 120_000);

	test('a backtick line inside a tilde fence does not end it (consult rows stay advisory)', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n~~~\n\`\`\`\n## Notes\n~~~\n## Consult (round 3)\n| PC-3 | 1 | CARRY | x |\n`;
		expect(trace(ledger, 'NONE').out).toContain(OK);
	});

	test('a lower-case carry class in the ledger-shaped third cell is read', () => {
		const review = '| PC-1 | 2 | carry | x |\n';
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		expect(trace(ledger, 'NONE', { review }).out).toContain(
			'is CARRY (update the class cell',
		);
	});

	test('a qualified class in the ledger-shaped third cell is read', () => {
		const review =
			'## Round 1\nPC-2 | BLOCKING | x\n## Round 2\n| PC-2 | 2 | Phase 4.5 CARRY | x |\n';
		const ledger = `${HEADER}| PC-2 | 1 | BLOCKING | x | fixed | CLOSED |\n`;
		const result = trace(ledger, 'NONE', { review });
		expect(result.out).toContain(FAIL);
		expect(result.out).toContain('is CARRY (update the class cell');
	});
});
