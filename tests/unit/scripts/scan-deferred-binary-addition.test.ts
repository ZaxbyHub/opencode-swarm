/**
 * AC15 (issue #4156): a tracked addition that git treats as binary and that
 * holds a deferred-work marker must be reported by `scan-deferred.sh`, which
 * must exit non-zero.
 *
 * The defect and parity cases are RED at base, GREEN after the fix. The
 * controls hold on the unfixed scanner and after the fix, except that the
 * untracked-file control needs the untracked scan, which the base commit of
 * the issue does not have.
 *
 * The real script is driven against throwaway git repositories. A hit is
 * looked for on stderr with NULs and spaces removed from both sides, so the
 * check does not depend on how a NUL byte is rendered in the report. The
 * marker is assembled from two halves so this file never carries a contiguous
 * marker token.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand, resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/scan-deferred.sh',
);

const MARK = 'TO' + 'DO';
const CLEAN_LINE = 'scan-deferred: clean';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

type Files = Record<string, string | Buffer>;

function git(cwd: string, ...args: string[]): string {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	if (p.exitCode !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${p.stderr.toString()}`);
	return p.stdout.toString();
}

function write(dir: string, files: Files): void {
	for (const [name, content] of Object.entries(files))
		fs.writeFileSync(path.join(dir, name), content);
}

/** A repository whose single base commit holds a README and `baseFiles`. */
function repo(baseFiles: Files = {}): string {
	const dir = canonicalMkdtemp('p4156-ac15-repo-');
	roots.push(dir);
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'ac15@example.invalid');
	git(dir, 'config', 'user.name', 'AC15');
	git(dir, 'config', 'core.autocrlf', 'false');
	write(dir, { 'README.md': 'base\n', ...baseFiles });
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	return dir;
}

function stage(dir: string, files: Files): void {
	write(dir, files);
	git(dir, 'add', '-A');
}

/** The staged `--numstat` row of one path: `-\t-\t<path>` means binary. */
function numstat(dir: string, file: string): string {
	return git(dir, 'diff', '--cached', '--numstat', '--', file).trim();
}

const squash = (text: string): string =>
	text.replaceAll('\0', '').replaceAll(' ', '');

function scan(dir: string): { code: number; out: string; err: string } {
	const p = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, 'main'),
		cwd: dir,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 15_000,
	});
	if (p.exitCode === null) throw new Error('the scan was killed');
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function outcome(dir: string, needle: string) {
	const result = scan(dir);
	return {
		code: result.code,
		reported: squash(result.err).includes(squash(needle)),
		clean: result.out.includes(CLEAN_LINE),
	};
}

const REPORTED = { code: 1, reported: true, clean: false };
const CLEAN = { code: 0, reported: false, clean: true };

function utf16(text: string, order: 'le' | 'be'): Buffer {
	const bytes = Buffer.from(`\uFEFF${text}`, 'utf16le');
	return order === 'le' ? bytes : bytes.swap16();
}

const VERSION_LE = Buffer.from(`CompanyName\0${MARK}\0`, 'utf16le');
const VERSION_BE = Buffer.from(VERSION_LE).swap16();
const VERSION_HIT = `CompanyName${MARK}`;
// UTF-32LE is each UTF-16LE unit followed by two NULs.
const HEX = Buffer.from(`\uFEFF// ${MARK}: wide32\n`, 'utf16le');
const WIDE32 = Buffer.from(
	HEX.toString('hex').replace(/.{4}/g, '$&0000'),
	'hex',
);
// A raw ASCII token that only the untracked file of one case holds.
const NEEDLE = 'zzneedle4156';

function run(cmd: string[], cwd?: string, env = process.env) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 15_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function toShellPath(native: string): string {
	if (process.platform !== 'win32') return native;
	const cygpath = '/usr/bin/cygpath -u "$1"';
	const p = run([resolveBash(), '-c', cygpath, 'bash', native]);
	if (p.code !== 0) throw new Error(`cygpath failed for ${native}`);
	return p.out.trim();
}

// A stand-in `tr` outside the repository: `fail` always fails, `needle` fails
// on input holding NEEDLE, else the real `tr` runs. A file keeps the NULs.
function trStandIn(): string {
	const dir = canonicalMkdtemp('p4156-ac15-tr-');
	roots.push(dir);
	const script = [
		'#!/usr/bin/env bash',
		'[ "$SCAN_FIXTURE_TR" = fail ] && { cat >/dev/null; exit 1; }',
		'[ "$SCAN_FIXTURE_TR" = needle ] || exec /usr/bin/tr "$@"',
		'held="$(mktemp)" || exit 3',
		'cat > "$held"',
		`if LC_ALL=C grep -qaF ${NEEDLE} "$held"; then status=1`,
		'else /usr/bin/tr "$@" < "$held"; status=$?; fi',
		'rm -f "$held"; exit "$status"',
		'',
	].join('\n');
	fs.writeFileSync(path.join(dir, 'tr'), script, { mode: 0o755 });
	return dir;
}

function withStandIn(shim: string, mode: string, cwd: string, ...sh: string[]) {
	const launch = 'export PATH="$1:/usr/bin:/bin:$PATH"; shift; exec bash "$@"';
	return run(
		[resolveBash(), '-c', launch, 'bash', toShellPath(shim), ...sh],
		cwd,
		{ ...process.env, SCAN_FIXTURE_TR: mode },
	);
}

// Which `tr` the launcher finds, and what it does with `input`.
function probeStandIn(shim: string, mode: string, input: string) {
	const probe = path.join(shim, 'probe.sh');
	const body = `command -v tr\nprintf '${input}' | tr '\\000' _\n`;
	fs.writeFileSync(probe, body);
	const result = withStandIn(shim, mode, shim, toShellPath(probe));
	const [found, translated = ''] = result.out.split('\n');
	const standIn = found === `${toShellPath(shim)}/tr`;
	return { standIn, code: result.code, translated };
}

function failureOutcome(dir: string, shim: string, mode: string) {
	const result = withStandIn(shim, mode, dir, toShellPath(SCRIPT), 'main');
	return {
		code: result.code,
		diagnosed: /^scan-deferred: /m.test(result.err),
		clean: result.out.includes(CLEAN_LINE),
	};
}

const REFUSED = { code: 2, diagnosed: true, clean: false };

describe('scan-deferred.sh tracked binary additions (AC15)', () => {
	test('a staged file with a NUL byte on the marker line is reported', () => {
		const dir = repo();
		stage(dir, {
			'nul-line.ts': Buffer.from(`const a = "\0"; // ${MARK}: nul-line\n`),
		});
		expect(numstat(dir, 'nul-line.ts'), 'fixture: not binary to git').toBe(
			'-\t-\tnul-line.ts',
		);

		expect(
			outcome(dir, `${MARK}: nul-line`),
			'AC15-DEFECT: marker beside a NUL byte was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('a staged NUL-delimited marker is reported', () => {
		const dir = repo();
		stage(dir, {
			'nul-delimited.bin': Buffer.from(`abcq\0${MARK}\0zdefq\n`),
		});
		expect(
			numstat(dir, 'nul-delimited.bin'),
			'fixture: not binary to git',
		).toBe('-\t-\tnul-delimited.bin');

		expect(
			outcome(dir, `abcq${MARK}zdefq`),
			'AC15-DEFECT: NUL-delimited marker was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('a staged UTF-16LE file with a marker is reported', () => {
		const dir = repo();
		stage(dir, {
			'wide-le.ts': utf16(`const a = 1;\n// ${MARK}: wide-le\n`, 'le'),
		});
		expect(numstat(dir, 'wide-le.ts'), 'fixture: not binary to git').toBe(
			'-\t-\twide-le.ts',
		);

		expect(
			outcome(dir, `${MARK}: wide-le`),
			'AC15-DEFECT: UTF-16LE marker was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('a staged UTF-16BE file with a marker is reported', () => {
		const dir = repo();
		stage(dir, {
			'wide-be.ts': utf16(`const a = 1;\n// ${MARK}: wide-be\n`, 'be'),
		});
		expect(numstat(dir, 'wide-be.ts'), 'fixture: not binary to git').toBe(
			'-\t-\twide-be.ts',
		);

		expect(
			outcome(dir, `${MARK}: wide-be`),
			'AC15-DEFECT: UTF-16BE marker was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('a marker in a text file with the -diff attribute is reported', () => {
		const dir = repo({
			'.gitattributes': 'nodiff.ts -diff\n',
			'nodiff.ts': 'const a = 1;\n',
		});
		stage(dir, { 'nodiff.ts': `const a = 1;\n// ${MARK}: no-diff-attr\n` });
		expect(
			git(dir, 'check-attr', 'diff', '--', 'nodiff.ts').trim(),
			'fixture: the -diff attribute is not in force',
		).toBe('nodiff.ts: diff: unset');
		expect(numstat(dir, 'nodiff.ts'), 'fixture: not binary to git').toBe(
			'-\t-\tnodiff.ts',
		);

		expect(
			outcome(dir, `${MARK}: no-diff-attr`),
			'AC15-DEFECT: -diff attribute hid the marker',
		).toEqual(REPORTED);
	}, 30_000);

	test('a textconv driver does not hide a marker in a binary file', () => {
		const dir = repo({ '.gitattributes': '*.blob diff=opaque\n' });
		// The shell function swallows the path git appends to the command.
		git(dir, 'config', 'diff.opaque.textconv', 'f() { echo converted; }; f');
		stage(dir, {
			'data.blob': Buffer.from(`head\0\n// ${MARK}: textconv-hidden\n`),
		});
		expect(numstat(dir, 'data.blob'), 'fixture: not binary to git').toBe(
			'-\t-\tdata.blob',
		);
		const converted = git(dir, 'diff', 'main', '--', 'data.blob');
		expect(converted, 'fixture: textconv did not run').toContain('+converted');
		expect(converted, 'fixture: textconv kept the marker').not.toContain(
			'textconv-hidden',
		);

		expect(
			outcome(dir, `${MARK}: textconv-hidden`),
			'AC15-DEFECT: textconv output hid the marker',
		).toEqual(REPORTED);
	}, 30_000);

	test('an untracked UTF-16LE file with a marker is reported', () => {
		const dir = repo();
		write(dir, {
			'wide-new.ts': utf16(`const a = 1;\n// ${MARK}: wide-new\n`, 'le'),
		});
		expect(
			git(dir, 'ls-files', '--others', '--exclude-standard').trim(),
			'fixture: the file is not untracked',
		).toBe('wide-new.ts');

		expect(
			outcome(dir, `${MARK}: wide-new`),
			'AC15-PARITY: untracked UTF-16LE marker was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('control: a binary file without a marker stays clean', () => {
		const dir = repo();
		// 4 KiB of NULs and high bytes only: no ASCII letter in either view.
		const bytes = Buffer.alloc(4096);
		for (let i = 0; i < bytes.length; i += 1)
			bytes[i] = i % 3 === 0 ? 0 : 0x80 + (i % 128);
		stage(dir, { 'image.bin': bytes });
		expect(numstat(dir, 'image.bin'), 'fixture: not binary to git').toBe(
			'-\t-\timage.bin',
		);

		expect(
			outcome(dir, MARK),
			'AC15-CONTROL: a marker-free binary failed the gate',
		).toEqual(CLEAN);
	}, 30_000);

	test('control: a UTF-16 file without a marker stays clean', () => {
		const dir = repo();
		stage(dir, {
			'wide-ok.ts': utf16('const a = 1;\nconst b = 2;\n', 'le'),
		});
		expect(numstat(dir, 'wide-ok.ts'), 'fixture: not binary to git').toBe(
			'-\t-\twide-ok.ts',
		);

		expect(
			outcome(dir, MARK),
			'AC15-CONTROL: a marker-free UTF-16 file failed the gate',
		).toEqual(CLEAN);
	}, 30_000);

	test('control: a marker only in removed binary content stays clean', () => {
		const dir = repo({
			'old.bin': Buffer.from(`head\0\n// ${MARK}: removed-one\ntail\n`),
		});
		stage(dir, { 'old.bin': Buffer.from('head\0\nreplacement\ntail\n') });
		expect(numstat(dir, 'old.bin'), 'fixture: not binary to git').toBe(
			'-\t-\told.bin',
		);
		expect(
			git(dir, 'show', 'main:old.bin'),
			'fixture: the base commit holds no marker',
		).toContain(`${MARK}: removed-one`);

		expect(
			outcome(dir, `${MARK}: removed-one`),
			'AC15-CONTROL: removed content failed the gate',
		).toEqual(CLEAN);
	}, 30_000);

	test('control: a staged text marker is reported exactly once', () => {
		const dir = repo();
		stage(dir, { 'plain.ts': `// ${MARK}: plain-once\n` });
		expect(numstat(dir, 'plain.ts'), 'fixture: not a text file to git').toBe(
			'1\t0\tplain.ts',
		);

		const result = scan(dir);
		const hitLines = result.err
			.split('\n')
			.filter((line) => squash(line).includes(squash(`${MARK}: plain-once`)));

		expect(
			{
				code: result.code,
				hitLines: hitLines.length,
				clean: result.out.includes(CLEAN_LINE),
			},
			'AC15-CONTROL: a plain marker was not reported exactly once',
		).toEqual({ code: 1, hitLines: 1, clean: false });
	}, 30_000);

	for (const [title, file, bytes, needle] of [
		['a UTF-16LE version resource', 'le.res', VERSION_LE, VERSION_HIT],
		['a UTF-16BE version resource', 'be.res', VERSION_BE, VERSION_HIT],
		['a staged UTF-32LE marker', 'wide32.ts', WIDE32, `${MARK}: wide32`],
	] as const) {
		test(`${title} is reported`, () => {
			const dir = repo();
			stage(dir, { [file]: bytes });
			expect(numstat(dir, file), 'fixture: not binary to git').toBe(
				`-\t-\t${file}`,
			);

			expect(
				outcome(dir, needle),
				`AC15-DEFECT: the marker was missed in ${title}`,
			).toEqual(REPORTED);
		}, 30_000);
	}

	test('control: an untracked NUL-delimited marker is reported', () => {
		const dir = repo();
		write(dir, { 'loose.bin': Buffer.from(`abcq\0${MARK}\0zdefq\n`) });
		expect(
			git(dir, 'ls-files', '--others', '--exclude-standard').trim(),
			'fixture: the file is not untracked',
		).toBe('loose.bin');

		expect(
			outcome(dir, `abcq${MARK}zdefq`),
			'AC15-CONTROL: an untracked NUL-delimited marker was missed',
		).toEqual(REPORTED);
	}, 30_000);

	test('control: a tr stand-in that does not fail changes nothing', () => {
		const dir = repo();
		const shim = trStandIn();
		stage(dir, { 'plain.ts': `// ${MARK}: through-stand-in\n` });
		expect(
			probeStandIn(shim, 'needle', 'a\\000b'),
			'fixture: the stand-in is not the tr in use',
		).toEqual({ standIn: true, code: 0, translated: 'a_b' });

		const plain = scan(dir);
		const at = toShellPath(SCRIPT);
		const shimmed = withStandIn(shim, 'needle', dir, at, 'main');

		expect(
			{ code: shimmed.code, out: shimmed.out, err: shimmed.err },
			'AC15-CONTROL: the transparent tr stand-in changed the scan',
		).toEqual({ code: 1, out: plain.out, err: plain.err });
	}, 30_000);

	test('a failing translation of the tracked diff is not clean', () => {
		const dir = repo();
		const shim = trStandIn();
		stage(dir, {
			'wide-tr.ts': utf16(`const a = 1;\n// ${MARK}: wide-tr\n`, 'le'),
		});
		expect(numstat(dir, 'wide-tr.ts'), 'fixture: not binary to git').toBe(
			'-\t-\twide-tr.ts',
		);
		expect(
			probeStandIn(shim, 'fail', 'ab'),
			'fixture: the armed stand-in did not fail',
		).toEqual({ standIn: true, code: 1, translated: '' });

		expect(
			failureOutcome(dir, shim, 'fail'),
			'AC15-DEFECT: a failed translation of the diff was not refused',
		).toEqual(REFUSED);
	}, 30_000);

	test('a failing translation of an untracked file is not clean', () => {
		const dir = repo();
		const shim = trStandIn();
		stage(dir, { 'ordinary.ts': 'const a = 1;\n' });
		write(dir, {
			'wide-loose.ts': Buffer.concat([
				Buffer.from(`${NEEDLE}\n`),
				utf16(`// ${MARK}: wide-loose\n`, 'le'),
			]),
		});
		expect(
			git(dir, 'ls-files', '--others', '--exclude-standard').trim(),
			'fixture: the file is not the only untracked one',
		).toBe('wide-loose.ts');
		expect(
			git(dir, 'diff', '--cached', '--text', 'main'),
			'fixture: the tracked diff holds the needle',
		).not.toContain(NEEDLE);
		expect(
			probeStandIn(shim, 'needle', NEEDLE),
			'fixture: the armed stand-in did not fail on the needle',
		).toEqual({ standIn: true, code: 1, translated: '' });

		expect(
			failureOutcome(dir, shim, 'needle'),
			'AC15-DEFECT: a failed translation of an untracked file was not refused',
		).toEqual(REFUSED);
	}, 30_000);
});
