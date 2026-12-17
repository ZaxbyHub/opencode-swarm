/**
 * AC3 (issue #4156) — phase 4.6 of trace-check.sh must report a criterion's
 * evidence rule as failed when the final-critic evidence mentions the
 * criterion only as part of a longer id.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against a throwaway trace that reaches phase 4.6
 * in a throwaway git repository. The rule under test is `final-AC1`. The
 * fixture is built so that the only way to satisfy it is a whole-token match
 * inside the `## Acceptance criteria evidence` section:
 *   - the section names the longer id `AC10` and nothing else
 *   - the longer id starts the line, so a line-anchored match finds it
 *   - the section carries a lower-case mention, so a case-insensitive match
 *     finds it
 *   - a LATER section names `AC1` verbatim, so a match that leaks past the
 *     next `## ` heading finds it
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/trace-check.sh',
);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode === null) throw new Error(`git ${args.join(' ')} was killed`);
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}

/**
 * A trace whose final-critic artifact carries the given evidence section and
 * the given trailing section.
 */
function traceWith(evidenceSection: string, trailingSection: string): string {
	const repo = canonicalMkdtemp('p4156-ac3-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'ac3@example.invalid');
	git(repo, 'config', 'user.name', 'AC3');
	// The guest's git runs with core.autocrlf effectively on; the fixture
	// keeps LF bytes so the committed tree and the working tree agree.
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	// Phase 4.6 starts with a clean-tree check. The trace artifacts live
	// inside the repository but are not part of it, so they are excluded
	// locally - the same fixture the repository's own trace-check tests use.
	// Without the exclusion git reports the untracked parent directory
	// ("?? .agents/"), which the clean-tree filter does not recognise, and
	// every case would fail on an unrelated rule.
	fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
	fs.appendFileSync(
		path.join(repo, '.git', 'info', 'exclude'),
		'.agents/issue-traces/\n',
	);
	const dir = path.join(repo, '.agents', 'issue-traces', 'issue-1');
	fs.mkdirSync(path.join(dir, 'repro'), { recursive: true });
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		`# Trace State: issue-1\nprotocol: 3.0.0\nphase: 4.6\ntier: S\nclassification: VALID\nbase-ref: main\nbase-sha: ${head}\nfreshness: synced\nphase0-tree-id: ${tree}\ncheckpoint-tree-id: ${tree}\nhandshake: MATCH\ntools: none\nmerge: AWAITING_USER_APPROVAL\nnext-action: test\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n| final-critic | APPROVE | ${head} | ${tree} | 09-final-critic.md |\n`,
	);
	fs.writeFileSync(
		path.join(dir, '01-issue-summary.md'),
		[
			'## Source',
			'x',
			'## Observed Behavior',
			'x',
			'## Expected Behavior',
			'x',
			'## Acceptance Criteria',
			'- [ ] AC1: works',
			'- [ ] AC10: remains',
			'## Classification',
			'VALID',
			'## Related Issues',
			'x',
			'',
		].join('\n'),
	);
	fs.writeFileSync(
		path.join(dir, '09-final-critic.md'),
		[
			'## Reviewed SHA / diff hash',
			`reviewed-commit: ${head}`,
			`tree-id: ${tree}`,
			'## Verdict',
			'APPROVE',
			'## Review Freshness',
			'x',
			'## Deferred / Scoped-Out / Unwired',
			'NONE',
			'## Acceptance criteria evidence',
			evidenceSection,
			trailingSection,
			'',
		].join('\n'),
	);
	return repo;
}

function phase46(repo: string): { code: number; out: string; err: string } {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'phase', '4.6', '--slug', 'issue-1'),
		cwd: repo,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

/**
 * The verdict line of one named rule. The rule names are prefix-compatible
 * (`final-AC1` and `final-AC10`), so the line is matched exactly.
 */
function ruleLine(out: string, rule: string): string | undefined {
	return out
		.split('\n')
		.find((line) => line === `OK ${rule}` || line.startsWith(`FAIL ${rule}:`));
}

describe('trace-check.sh phase 4.6 final evidence boundary (AC3)', () => {
	test('evidence naming only a longer criterion id fails the rule', () => {
		const repo = traceWith(
			[
				'AC10 - evidence for the tenth criterion only.',
				'ac1 - a lower-case mention is not the criterion id.',
			].join('\n'),
			'',
		);
		const result = phase46(repo);
		expect(result.out, 'AC3-DEFECT: the criterion rule passed').toContain(
			'FAIL final-AC1:',
		);
		expect(
			ruleLine(result.out, 'final-AC1'),
			'AC3-DEFECT: the criterion rule passed',
		).not.toBe('OK final-AC1');
	}, 20_000);

	test('the criterion id in a LATER section does not pass the rule', () => {
		const repo = traceWith(
			'AC10 - evidence for the tenth criterion only.',
			['## Notes', 'AC1 is discussed here, outside the evidence section.'].join(
				'\n',
			),
		);
		const result = phase46(repo);
		expect(result.out, 'AC3-DEFECT: later section satisfied it').toContain(
			'FAIL final-AC1:',
		);
		expect(
			ruleLine(result.out, 'final-AC1'),
			'AC3-DEFECT: later section satisfied it',
		).not.toBe('OK final-AC1');
	}, 20_000);

	test('evidence naming the criterion id passes the rule', () => {
		const repo = traceWith('AC1 - evidence for the first criterion.', '');
		const result = phase46(repo);
		expect(result.out, 'AC3-CONTRACT: whole-token evidence failed').toContain(
			'OK final-AC1',
		);
		expect(
			ruleLine(result.out, 'final-AC1'),
			'AC3-CONTRACT: whole-token evidence failed',
		).toBe('OK final-AC1');
	}, 20_000);
});
