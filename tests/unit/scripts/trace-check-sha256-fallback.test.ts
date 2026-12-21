import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import {
	ledgerText,
	progress,
	recorded,
	ruleLine,
	SPAWN_TIMEOUT_MS,
	TEST_TIMEOUT_MS,
	TRACE_CHECK,
	writeLadderTrace,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// file_sha256 in trace-check.sh (rule plan-frozen): a sha256sum that rejects
// -b is retried without it, and shasum is tried when sha256sum fails.
//
// The stubs must come first on PATH inside the script's own bash. The shared
// runScript cannot do that on Windows: bashCommand() exports
// PATH="/usr/bin:/bin:$PATH" before it runs the script, which puts the real
// /usr/bin/sha256sum ahead of any directory added to process.env.PATH. So this
// file spawns its own bash: it adds /usr/bin:/bin first (Git Bash needs
// them), then the stub directory in front, then execs the running bash. A
// BASH_ENV file runs at every non-interactive bash start and can put
// /usr/bin first again, so BASH_ENV and ENV are removed from the environment.
// Each stub prints a hash the test computes, never the real tool's output,
// so the result does not depend on which sha256 tools the host has. The
// "ffff..." case proves the stub, not a real binary, produced the hash.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-sha256-fallback-');
	return shared;
}
const scratch: string[] = [];
afterAll(() => {
	shared?.dispose();
	shared = undefined;
	for (const d of scratch.splice(0))
		fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const PLAN = '## Plan\napproved text\n';
const PLAN_SHA = createHash('sha256').update(PLAN).digest('hex');
const OTHER_SHA = 'f'.repeat(64);
const P2 = progress({ closed: 'PC-1', open: 0 });

function trace() {
	writeLadderTrace(repo(), {
		stateExtra: ['plan-approved-round: 2', `plan-approved-sha256: ${PLAN_SHA}`],
		rounds: [
			{ findings: ['PC-1 | BLOCKING | a'] },
			{ verdict: 'APPROVE', progress: P2 },
		],
		approvedPlan: PLAN,
		ledger: ledgerText([recorded(P2, 'CONVERGING')]),
	});
}

const REJECT_B = 'for a in "$@"; do [ "$a" = -b ] && exit 1; done';
const PRINT = (hash: string) =>
	`for f in "$@"; do :; done\nprintf '%s  %s\\n' ${hash} "$f"`;

/** A directory holding the given stub tools (name -> shell body). */
function stubs(tools: Record<string, string>): string {
	const dir = canonicalMkdtemp('sha256-stub-');
	scratch.push(dir);
	for (const [name, body] of Object.entries(tools)) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
		fs.chmodSync(file, 0o755);
	}
	return dir;
}

const WITH_STUBS =
	'export PATH="/usr/bin:/bin:$PATH"; d=$STUB_DIR; if command -v cygpath >/dev/null 2>&1; then d=$(cygpath -u "$d"); fi; export PATH="$d:$PATH"; exec "$BASH" "$@"';

function phase3(stubDir: string): { code: number; out: string } {
	const env: Record<string, string | undefined> = {
		...process.env,
		STUB_DIR: stubDir,
	};
	delete env.BASH_ENV;
	delete env.ENV;
	const p = Bun.spawnSync({
		cmd: [
			resolveBash(),
			'-c',
			WITH_STUBS,
			'bash',
			TRACE_CHECK,
			'phase',
			'3',
			'--slug',
			'issue-1',
		],
		cwd: repo().worktree,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: SPAWN_TIMEOUT_MS,
	});
	if (p.exitCode === null)
		throw new Error(
			`trace-check.sh was killed (timeout or signal): ${p.stderr.toString()}`,
		);
	return { code: p.exitCode, out: p.stdout.toString() };
}

describe('file_sha256 fallback (plan-frozen)', () => {
	// Mutant killed: file_sha256 gives up when "sha256sum -b" fails (the
	// previous code), so plan-frozen fails with "could not hash".
	test(
		'a sha256sum that rejects -b is retried without it',
		() => {
			trace();
			let r = phase3(stubs({ sha256sum: `${REJECT_B}\n${PRINT(PLAN_SHA)}` }));
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			expect(r.code, r.out).toBe(0);

			r = phase3(stubs({ sha256sum: `${REJECT_B}\n${PRINT(OTHER_SHA)}` }));
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toStartWith(
				`FAIL plan-frozen: 07-approved-plan.md sha256 ${OTHER_SHA} differs from state.md plan-approved-sha256 ${PLAN_SHA};`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: shasum is tried only when sha256sum is absent (the
	// previous "elif"), so a sha256sum that always fails ends the hash.
	test(
		'shasum is tried when sha256sum fails',
		() => {
			trace();
			const r = phase3(
				stubs({
					sha256sum: 'exit 1',
					shasum: `${REJECT_B}\n${PRINT(PLAN_SHA)}`,
				}),
			);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: file_sha256 does not strip the leading backslash GNU
	// sha256sum prints for a file name that holds a backslash, so the "hash"
	// is "\<64hex>" and fails the 64-hex test ("could not hash").
	test(
		'a sha256sum line that starts with a backslash is accepted',
		() => {
			trace();
			const r = phase3(
				stubs({
					sha256sum: `for f in "$@"; do :; done\nprintf '\\\\%s  *%s\\n' ${PLAN_SHA} "$f"`,
				}),
			);
			expect(ruleLine(r.out, 'plan-frozen'), r.out).toBe('OK plan-frozen');
			expect(r.code, r.out).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);
});
