/**
 * AC2 (issue #4156) — phase 1 of trace-check.sh must report the classification
 * rule as failed when the artifact's `## Classification` section does not
 * contain the state's classification value as a whole token.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against a throwaway trace in a throwaway git
 * repository. The rule under test is the `classification` rule; the fixture is
 * deliberately built so that the ONLY way to satisfy it is a whole-token match
 * inside the `## Classification` section:
 *   - the section holds tokens that merely CONTAIN the state value
 *   - the section holds the value in a different case
 *   - a LATER section holds the state value verbatim (the section must not
 *     leak past the next `## ` heading)
 *
 * The line-ending boundary is pinned too: a CRLF artifact holds the value in
 * backticks (spelling, not a different value) and must still satisfy the rule,
 * while a CRLF artifact that holds only a longer id must not.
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

/** A repository whose `issue-1` trace carries the given Classification. */
function traceWith(
	classificationSection: string,
	relatedSection: string,
	crlf = false,
): string {
	const repo = canonicalMkdtemp('p4156-ac2-repo-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'ac2@example.invalid');
	git(repo, 'config', 'user.name', 'AC2');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const dir = path.join(repo, '.agents', 'issue-traces', 'issue-1');
	fs.mkdirSync(path.join(dir, 'repro'), { recursive: true });
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		`# Trace State: issue-1\nprotocol: 3.0.0\nphase: 1\ntier: S\nclassification: VALID\nbase-ref: main\nbase-sha: ${head}\nfreshness: synced\nphase0-tree-id: ${tree}\ncheckpoint-tree-id: ${tree}\nhandshake: MATCH\ntools: none\nmerge: AWAITING_USER_APPROVAL\nnext-action: test\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n`,
	);
	const summary = [
		'## Source',
		'x',
		'## Observed Behavior',
		'x',
		'## Expected Behavior',
		'x',
		'## Acceptance Criteria',
		'- [ ] AC1: works',
		'## Classification',
		classificationSection,
		'## Related Issues',
		relatedSection,
		'',
	].join('\n');
	// A CRLF artifact must be read the same way as an LF one: the value is
	// still the value, and a longer id is still not the value.
	fs.writeFileSync(
		path.join(dir, '01-issue-summary.md'),
		crlf ? summary.replace(/\n/g, '\r\n') : summary,
	);
	return repo;
}

function phase1(repo: string): { code: number; out: string; err: string } {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'phase', '1', '--slug', 'issue-1'),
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

describe('trace-check.sh phase 1 classification boundary (AC2)', () => {
	test('a Classification section without the state value fails', () => {
		// "INVALIDATED" and "VALIDATED" contain the state value as a substring
		// but are not the value; the lower-case mention is the value in another
		// case. None of them is the whole token "VALID".
		const repo = traceWith(
			[
				'INVALIDATED - the classification value does not appear here.',
				'VALIDATED - this line starts with the token but is not the token.',
				'The value remains valid pending independent reproduction.',
			].join('\n'),
			'x',
		);
		const result = phase1(repo);
		expect(result.out, 'AC2-DEFECT: classification rule passed').toContain(
			'FAIL classification',
		);
		expect(result.out, 'AC2-DEFECT: classification rule passed').not.toContain(
			'OK classification',
		);
	}, 20_000);

	test('the state value in a LATER section does not satisfy the rule', () => {
		const repo = traceWith(
			'UNDETERMINED - this section records no classification value.',
			'VALID - the state value appears here, outside the Classification section.',
		);
		const result = phase1(repo);
		expect(result.out, 'AC2-DEFECT: later section satisfied it').toContain(
			'FAIL classification',
		);
		expect(result.out, 'AC2-DEFECT: later section satisfied it').not.toContain(
			'OK classification',
		);
	}, 20_000);

	test('the state value as a whole token passes the rule', () => {
		const repo = traceWith(
			'VALID - pending independent reproduction in 02-reproduction.md.',
			'x',
		);
		const result = phase1(repo);
		expect(result.out, 'AC2-CONTRACT: whole-token value failed').toContain(
			'OK classification',
		);
		expect(result.out, 'AC2-CONTRACT: whole-token value failed').not.toContain(
			'FAIL classification',
		);
	}, 20_000);

	test('the value inside backticks on a CRLF artifact passes the rule', () => {
		// The artifact uses CRLF line ends and the value is written in backticks:
		// both are spelling, not a different value.
		const repo = traceWith(
			'`VALID` - pending independent reproduction in 02-reproduction.md.',
			'x',
			true,
		);
		const result = phase1(repo);
		expect(
			result.out,
			'AC2-CONTRACT: the backticked value on a CRLF artifact was not counted',
		).toContain('OK classification');
		expect(
			result.out,
			'AC2-CONTRACT: the backticked value on a CRLF artifact was not counted',
		).not.toContain('FAIL classification');
	}, 20_000);

	test('a longer id on a CRLF artifact does not pass the rule', () => {
		// "INVALID" contains the state value as a substring, on a CRLF artifact.
		const repo = traceWith(
			'INVALID - this section records no classification value.',
			'x',
			true,
		);
		const result = phase1(repo);
		expect(
			result.out,
			'AC2-DEFECT: the longer id satisfied the rule on a CRLF artifact',
		).toContain('FAIL classification');
		expect(
			result.out,
			'AC2-DEFECT: the longer id satisfied the rule on a CRLF artifact',
		).not.toContain('OK classification');
	}, 20_000);
});
