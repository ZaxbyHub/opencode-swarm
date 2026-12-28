/**
 * AC11 (issue #4156) — `scan-deferred.sh` that runs with forced colour output
 * (`color.ui always`) and a staged deferred-work marker must report the
 * marker and exit non-zero.
 *
 * RED at base, GREEN after the fix.
 *
 * The real script is driven against throwaway git repositories. The marker
 * literal is assembled from two halves so this file's own added lines never
 * carry a contiguous marker token (the scanner scans its maintainer's diffs
 * too).
 *
 * The fixture self-check proves the forced colour really is in effect (the
 * diff output carries ANSI colour), so a RED is the scanner's defect and not
 * a fixture that failed to turn colour on.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/scan-deferred.sh',
);

// Assembled from halves: this file must not carry a contiguous marker token.
const MARK = 'TO' + 'DO';
const MARKER_LINE = `// ${MARK}: not implemented`;
const ESC = String.fromCharCode(0x1b);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function gitRaw(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function git(cwd: string, ...args: string[]): string {
	const result = gitRaw(cwd, ...args);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.trim();
}

/** A repository with one base commit and a staged file holding the marker. */
function repoWithStagedMarker(): string {
	const dir = canonicalMkdtemp('p4156-ac11-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac11@example.invalid');
	git(dir, 'config', 'user.name', 'AC11');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	fs.writeFileSync(path.join(dir, 'new-module.ts'), `${MARKER_LINE}\n`);
	git(dir, 'add', '-A');
	return dir;
}

function scan(dir: string): {
	code: number;
	out: string;
	err: string;
	all: string;
} {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'main'),
		cwd: dir,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	const out = p.stdout.toString();
	const err = p.stderr.toString();
	return { code: p.exitCode, out, err, all: `${out}\n${err}` };
}

describe('scan-deferred.sh forced colour output (AC11)', () => {
	test('control: a staged marker is reported', () => {
		const dir = repoWithStagedMarker();
		const result = scan(dir);
		expect(result.code, 'control: a staged marker was not reported').not.toBe(
			0,
		);
		expect(result.all, 'control: a staged marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
		expect(result.out, 'control: the scan reported clean').not.toContain(
			'clean',
		);
	}, 20_000);

	test('a staged marker is reported under forced colour', () => {
		const dir = repoWithStagedMarker();
		git(dir, 'config', 'color.ui', 'always');
		// Fixture self-check: the diff really is coloured, so the added line no
		// longer starts with the '+' the scanner's pattern anchors on.
		const diff = gitRaw(dir, 'diff', 'main');
		expect(diff.code, 'fixture: the diff did not run').toBe(0);
		expect(diff.out, 'fixture: the diff carried no colour').toContain(
			`${ESC}[`,
		);
		const result = scan(dir);
		expect(result.code, 'AC11-DEFECT: the marker was not reported').not.toBe(0);
		expect(result.all, 'AC11-DEFECT: the marker was not reported').toContain(
			`${MARK}: not implemented`,
		);
		expect(result.out, 'AC11-DEFECT: the scan reported clean').not.toContain(
			'clean',
		);
	}, 20_000);
});
