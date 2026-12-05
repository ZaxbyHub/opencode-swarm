import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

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

	test('an ID reclassified to CARRY in a later round needs a CARRY ledger row', () => {
		const ledger = `${HEADER}| PC-1 | 1 | BLOCKING | fails AC1 | revised | OPEN |\n`;
		for (const review of [
			'## Round 1\nNEEDS_REVISION\nPC-1 | BLOCKING | fails AC1\n## Round 2\nAPPROVE\nPC-1 | CARRY (Phase 4.5) | now only verifiable in code\n',
			'## Round 1\n- PC-1 | BLOCKING | fails AC1\n## Round 2\n#### PC-1 [CARRY] only verifiable in code\n',
			'## Round 1\nPC-1 | BLOCKING | x\n## Round 2\n#### **PC-1** [CARRY] only verifiable in code\n',
			'## Round 2\nPC-1 | CARRY (Phase 4.5) | x\n## Notes\nPC-1 | see PC-2 | context only\n',
			'## Round 2\n#### PC-1 [CARRY_FORWARD] only verifiable in code\n',
			'## Round 2\nPC-1 | CARRY_FORWARD | x\n',
			'## Findings\nPC-1 | Phase 4.5 CARRY | x\n',
			'## Round 2\n#### PC-1 [Phase 4.5 CARRY] only verifiable in code\n',
			'#### PC-1 [CARRY] only verifiable in code\n#### PC-1 [note] see round 3\n',
			'PC-1 | BLOCKING | x\nPC-1 | Phase 4.5 CARRYOVER | x\n',
			'## Round 1\nPC-1 | BLOCKING | x\n## Round 2\n| PC-1 | 2 | CARRY (Phase 4.5) | x | - | OPEN |\n',
			'| ID | status | class | claim |\n|---|---|---|---|\n| PC-1 | OPEN | CARRY | x |\n',
		]) {
			const result = trace(ledger, 'NONE', { review });
			expect(result.out).toContain(FAIL);
			expect(result.out).toContain('is CARRY (update the class cell');
		}
	}, 300_000);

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
