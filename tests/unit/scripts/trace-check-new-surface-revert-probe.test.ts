import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	phase,
	ruleLine,
	stateText,
	TEST_TIMEOUT_MS,
} from '../../helpers/trace-check-ladder-fixture';
import {
	createTraceRepo,
	type TraceRepo,
} from '../../helpers/trace-check-repo';

// Rule new-surface-revert-probe (W5, phase 4, protocol 3.2.0): a NEW-SURFACE
// check block in 08-test-results.md carries exactly one line
// "revert-probe: RED repro/<check>.revert.log" (an optional "- " marker) and
// that log exists (acceptance-checks.md revert-probe recipe). Below 3.2.0 a
// missing probe prints WARN and a recorded one prints nothing.
let shared: TraceRepo | undefined;
function repo(): TraceRepo {
	shared ??= createTraceRepo('trace-check-revert-probe-');
	return shared;
}
afterAll(() => {
	shared?.dispose();
	shared = undefined;
});

const RULE = 'new-surface-revert-probe';

function git(...args: string[]): string {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd: repo().worktree,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}

function phase4(opts: {
	protocol?: '3.2.0' | '3.1.0';
	probe?: string;
	revertLog?: boolean;
	cls?: 'NEW-SURFACE' | 'DISCRIMINATING';
}) {
	const { head, tree } = repo();
	const cls = opts.cls ?? 'NEW-SURFACE';
	const pre = cls === 'NEW-SURFACE' ? 'ERROR' : 'RED';
	const blob = git('hash-object', 'subject.txt');
	const dir = repo().freshTraceDir();
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		stateText(repo(), opts.protocol ?? '3.2.0').replace('phase: 3', 'phase: 4'),
	);
	fs.writeFileSync(
		path.join(dir, '02-reproduction.md'),
		`## Commands Tried\nx\n## Reproduction Verdict\nred\n## Acceptance checks\n| AC | class | check | argv | expect | pre-fix | post-fix | notes |\n|---|---|---|---|---|---|---|---|\n| AC1 | ${cls} | C1 | cmd | fail | ${pre} | GREEN | new |\n## Red checkpoint\ncheckpoint-tree-id: ${tree}\n`,
	);
	fs.writeFileSync(
		path.join(dir, 'repro', 'checkpoint.manifest'),
		`# issue-tracer checkpoint manifest v1 rows=1\n1\tCHECKPOINT\tsubject.txt\t${blob}\t100644\tC1\tcmd\tfail\t${head}\t-\n`,
	);
	const probe = opts.probe === undefined ? '' : `${opts.probe}\n`;
	fs.writeFileSync(
		path.join(dir, '08-test-results.md'),
		`## Regression Test\nrun\n## Acceptance check results\n### Check C1 (${cls})\n- base: ${head} exit=1 result=${pre} log=repro/C1.base.log\n- head: ${head} exit=0 result=GREEN log=repro/C1.head.log\n- argv: cmd\n- expect: fail\n${probe}- verdict: PASS\n## Quality Checks\nrun\n## Deferred-Work Scan\nscan-deferred: clean\n## Verification Reasoning\nrun\n## Checkpoint verification\nrun\n`,
	);
	fs.writeFileSync(path.join(dir, 'repro', 'C1.base.log'), 'fail\n');
	fs.writeFileSync(path.join(dir, 'repro', 'C1.head.log'), 'ok\n');
	if (opts.revertLog)
		fs.writeFileSync(
			path.join(dir, 'repro', 'C1.revert.log'),
			'fail at revert\n',
		);
	return phase(repo(), '4');
}

describe('new-surface-revert-probe', () => {
	// Mutant killed: the line-count test accepts zero lines (-ne 1 -> -gt 1).
	test(
		'a NEW-SURFACE block with no revert-probe line fails at 3.2.0 and warns at 3.1.0',
		() => {
			const want = `${RULE}: NEW-SURFACE check C1 needs exactly one line 'revert-probe: RED repro/C1.revert.log' in its 08-test-results.md block`;
			let r = phase4({});
			expect(ruleLine(r.out, RULE), r.out).toBe(`FAIL ${want}`);
			expect(ruleLine(r.out, 'check-evidence-C1'), r.out).toBe(
				'OK check-evidence-C1',
			);
			r = phase4({ protocol: '3.1.0' });
			expect(ruleLine(r.out, RULE), r.out).toBe(`WARN ${want}`);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the trace_path_safe check on repro/<check>.revert.log is
	// removed, so a probe line without its log passes.
	test(
		'a revert-probe line whose log is missing fails',
		() => {
			const r = phase4({ probe: '- revert-probe: RED repro/C1.revert.log' });
			expect(ruleLine(r.out, RULE), r.out).toBe(
				`FAIL ${RULE}: NEW-SURFACE check C1 records a revert probe but repro/C1.revert.log is missing or unsafe`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a revert-probe line with its log passes; a DISCRIMINATING check is not affected; 3.1.0 prints nothing on a pass',
		() => {
			let r = phase4({
				probe: 'revert-probe: RED repro/C1.revert.log',
				revertLog: true,
			});
			expect(ruleLine(r.out, RULE), r.out).toBe(`OK ${RULE}`);
			r = phase4({ cls: 'DISCRIMINATING' });
			expect(ruleLine(r.out, RULE), r.out).toBeUndefined();
			r = phase4({
				protocol: '3.1.0',
				probe: 'revert-probe: RED repro/C1.revert.log',
				revertLog: true,
			});
			expect(ruleLine(r.out, RULE), r.out).toBeUndefined();
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the comparison ignores the check id, so a probe naming
	// another check's log passes.
	test(
		'a probe line naming another check log does not count',
		() => {
			const r = phase4({
				probe: 'revert-probe: RED repro/C9.revert.log',
				revertLog: true,
			});
			expect(ruleLine(r.out, RULE), r.out).toMatch(
				new RegExp(
					`^FAIL ${RULE}: NEW-SURFACE check C1 needs exactly one line`,
				),
			);
		},
		TEST_TIMEOUT_MS,
	);

	// Mutant killed: the exact-match comparison becomes a prefix match, so a
	// probe line that only starts with the C1 line (a ".bak" log) passes while
	// repro/C1.revert.log exists.
	test(
		'a probe line naming repro/C1.revert.log.bak does not count',
		() => {
			const r = phase4({
				probe: 'revert-probe: RED repro/C1.revert.log.bak',
				revertLog: true,
			});
			expect(ruleLine(r.out, RULE), r.out).toBe(
				`FAIL ${RULE}: NEW-SURFACE check C1 needs exactly one line 'revert-probe: RED repro/C1.revert.log' in its 08-test-results.md block`,
			);
		},
		TEST_TIMEOUT_MS,
	);
});
