import { existsSync, lstatSync, mkdirSync, readFileSync, readSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const maxBytes = 2 * 1024 * 1024;

function regular(file) {
	try {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.size > maxBytes) throw new Error(`invalid file: ${file}`);
		return true;
	} catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
}

function readTable() {
	const buffer = Buffer.alloc(maxBytes + 1);
	let size = 0;
	while (size < buffer.length) {
		const count = readSync(0, buffer, size, buffer.length - size, null);
		if (!count) break;
		size += count;
	}
	if (size > maxBytes) throw new Error('acceptance input exceeds 2 MiB');
	return buffer.subarray(0, size).toString('utf8');
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const runGit = (args, cwd) => spawnSync('git', args, {
	cwd,
	encoding: 'utf8',
	stdio: ['ignore', 'pipe', 'pipe'],
	timeout: 5000,
	maxBuffer: 64 * 1024,
});

// --- Frozen --expect premise-rejection gate (issue #4208 AC6) ---
// A DISCRIMINATING check's frozen --expect must match the target assertion's
// own diagnostic and must never be satisfiable by a premise failure of the
// same test. At freeze time, run the frozen test once and reject the check
// when the expect matches the real failure output, before any artifact is
// published. Bun stops at the first assertion failure, so a failing premise
// yields the premise failure as the captured output; the gate matches the
// expect against that real output rather than a hand-modelled subset.
function findRepoRoot(start) {
	let dir = resolve(start);
	for (let depth = 0; depth < 24; depth += 1) {
		try {
			lstatSync(join(dir, '.git'));
			return dir;
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function expectPatternIsPortable(pattern) {
	// Constructs whose meaning differs between JavaScript RegExp and grep -E are
	// rejected so the freeze gate and the replay matcher cannot disagree.
	return !/\[\[:|\(\?=|\(\?!|\(\?<[=!]/.test(pattern);
}

// Only files Bun itself would run as tests can be probed; shell drivers, data
// inputs and helper modules frozen with a check carry no Bun assertion to rank.
const BUN_TEST_FILE = /(\.|_)(test|spec)\.[cm]?[jt]sx?$/;

// Blank out comments, string, template-text and regex literal contents (newlines
// and length preserved) so bracket matching only sees real code.
function maskLiterals(source) {
	const out = source.split('');
	const blank = (from, to) => {
		for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
	};
	// Offset of the closing delimiter on the same line, or -1.
	const closing = (from, delimiter, isRegex) => {
		let inClass = false;
		for (let i = from; i < source.length && source[i] !== '\n'; i += 1) {
			if (source[i] === '\\') i += 1;
			else if (isRegex && source[i] === '[') inClass = true;
			else if (isRegex && source[i] === ']') inClass = false;
			else if (source[i] === delimiter && !inClass) return i;
		}
		return -1;
	};
	const template = (from) => {
		let text = from;
		for (let i = from; i < source.length; i += 1) {
			if (source[i] === '\\') i += 1;
			else if (source[i] === '`') {
				blank(text, i);
				return i;
			} else if (source[i] === '$' && source[i + 1] === '{') {
				blank(text, i);
				i = code(i + 2, true);
				text = i + 1;
			}
		}
		return source.length;
	};
	// Scans code; inside `${...}` returns the offset of the closing brace.
	const code = (from, inTemplate) => {
		let last = '';
		let braces = 0;
		for (let i = from; i < source.length; i += 1) {
			const c = source[i];
			if (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
				const line = source[i + 1] === '/';
				let end = source.indexOf(line ? '\n' : '*/', i + 2);
				end = end < 0 ? source.length : end + (line ? 0 : 2);
				blank(i, end);
				i = end - 1;
				continue;
			}
			if (c === '`') {
				i = template(i + 1);
				last = c;
				continue;
			}
			const regex = c === '/' &&
				(last === '' || '(,=:[!&|?{;+-*>~^%'.includes(last) || /\breturn\s*$/.test(source.slice(Math.max(0, i - 12), i)));
			if (c === "'" || c === '"' || regex) {
				const end = closing(i + 1, c, regex);
				if (end >= 0) {
					blank(i + 1, end);
					i = end;
					last = c;
					continue;
				}
			}
			if (c === '{') braces += 1;
			else if (c === '}') {
				if (inTemplate && braces === 0) return i;
				braces -= 1;
			}
			if (!/\s/.test(c)) last = c;
		}
		return source.length;
	};
	code(0, false);
	return out.join('');
}

// End offset (exclusive) of a call chain such as `expect(a).not.toBe(b)`.
function chainEnd(code, from) {
	let i = from;
	let end = from;
	while (i < code.length) {
		const rest = code.slice(i);
		const gap = /^\s*/.exec(rest)[0].length;
		const next = code[i + gap];
		if (next === '(' || next === '[') {
			let depth = 0;
			let j = i + gap;
			for (; j < code.length; j += 1) {
				if ('([{'.includes(code[j])) depth += 1;
				else if (')]}'.includes(code[j])) depth -= 1;
				if (depth === 0) break;
			}
			if (depth !== 0) return -1;
			i = j + 1;
			end = i;
			continue;
		}
		if (next === '`') {
			const close = code.indexOf('`', i + gap + 1);
			if (close < 0) return -1;
			i = close + 1;
			end = i;
			continue;
		}
		// Type arguments (`toBe<string>(...)`): a chain cut short here would leave
		// invalid code behind, so anything unrecognised fails closed.
		if (next === '<') {
			let depth = 0;
			let j = i + gap;
			for (; j < code.length; j += 1) {
				if (code[j] === '<') depth += 1;
				else if (code[j] === '>' && code[j - 1] !== '=') depth -= 1;
				if (depth === 0) break;
			}
			if (depth !== 0 || !/^\s*[(`]/.test(code.slice(j + 1))) return -1;
			i = j + 1;
			continue;
		}
		const member = /^\s*(\?\.|\.)\s*[A-Za-z_$][\w$]*/.exec(rest);
		if (!member) break;
		i += member[0].length;
		end = i;
	}
	return end;
}

function callSpans(code, pattern) {
	const spans = [];
	for (const match of code.matchAll(pattern)) {
		const start = match.index;
		if (spans.length && start < spans.at(-1)[1]) continue;
		const end = chainEnd(code, start + match[1].length);
		if (end < 0) return null;
		spans.push([start, end]);
	}
	return spans;
}

// Group assertions by enclosing test block. The last assertion of each block is
// that block's target; every earlier one, and every assertion outside a test
// block (helpers, hooks), is a premise.
function rankAssertions(source) {
	const code = maskLiterals(source);
	const assertions = callSpans(code, /(?<![\w$.])(expect(?!\s*\.\s*(?:assertions|hasAssertions)\b)|assert)\b(?=\s*[.(])/g);
	const blocks = [];
	for (const match of code.matchAll(/(?<![\w$.])(test|it)\b(?=\s*[.(])/g)) {
		const end = chainEnd(code, match.index + match[1].length);
		if (end >= 0) blocks.push([match.index, end]);
	}
	if (!assertions) return null;
	const targets = [];
	const groups = [];
	const inBlock = new Set();
	for (const [start, end] of blocks) {
		const own = assertions.filter((a) => a[0] > start && a[1] <= end);
		if (!own.length) continue;
		for (const a of own) inBlock.add(a);
		targets.push(own.at(-1));
		groups.push(own.slice(0, -1));
	}
	if (!targets.length) return null;
	groups.push(assertions.filter((a) => !inBlock.has(a)));
	return { targets, groups };
}

function withoutSpans(source, spans) {
	let result = source;
	for (const [start, end] of [...spans].sort((a, b) => b[0] - a[0])) {
		const newlines = result.slice(start, end).replace(/[^\n]/g, '');
		result = `${result.slice(0, start)}void 0${newlines}${result.slice(end)}`;
	}
	return result;
}

function expectSatisfiedBy(expectPattern, log) {
	// Match with the replay's own matcher (grep -E) so the freeze gate and the replay
	// cannot disagree about a pattern's semantics. Fail closed if grep is unavailable.
	const file = join(tmpdir(), `freeze-gate-probe-${randomUUID()}.log`);
	writeFileSync(file, log, { flag: 'wx' });
	try {
		const r = spawnSync('grep', ['-Eq', '--', expectPattern, file], { timeout: 10000, windowsHide: true });
		if (r.error) throw new Error(`grep unavailable for the freeze gate: ${r.error.message}`);
		return r.status === 0;
	} finally {
		try {
			unlinkSync(file);
		} catch {
			/* best effort */
		}
	}
}

// A signal cannot be handled while spawnSync blocks, so the gate records it,
// yields between probes, cleans up and then re-raises it. Outside the gate the
// default disposition applies.
const SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM'];
let interrupted = null;
const recordSignal = (signal) => {
	interrupted = signal;
};

async function assertNotInterrupted() {
	await new Promise((done) => setImmediate(done));
	if (interrupted) throw new Error(`interrupted by ${interrupted}; nothing was published`);
}

const spawnOptions = (cwd, timeout) => ({
	cwd,
	timeout,
	encoding: 'utf8',
	stdio: ['ignore', 'pipe', 'pipe'],
	maxBuffer: 4 * 1024 * 1024,
	windowsHide: true,
});

// The frozen blob is the test being frozen. `checkpoint` hashes files without
// writing objects, so an uncommitted test is read from the working tree only
// when its bytes still hash to the frozen blob.
function frozenSource(id, file, blob, repoRoot) {
	const stored = spawnSync('git', ['cat-file', 'blob', blob], { ...spawnOptions(repoRoot, 30000), encoding: 'buffer' });
	if (!stored.error && stored.status === 0) return stored.stdout;
	const current = spawnSync('git', ['hash-object', `--path=${file}`, join(repoRoot, file)], spawnOptions(repoRoot, 30000));
	if (current.error || current.status !== 0 || current.stdout.trim() !== blob) {
		throw new Error(
			`DISCRIMINATING check ${id}: cannot read the frozen bytes of ${file}; cannot establish the premise-rejection invariant`,
		);
	}
	return readFileSync(join(repoRoot, file));
}

async function assertDiscriminatingExpectNotPremiseSatisfiable(id, expectPattern, files, repoRoot, baseCommit, isCopied) {
	const testFiles = [...files].filter(([file]) => BUN_TEST_FILE.test(file));
	if (!testFiles.length) return;
	if (expectPattern === '-' || !expectPattern) {
		throw new Error(`DISCRIMINATING check ${id}: --expect must be a pattern, not "${expectPattern ?? ''}"`);
	}
	if (!repoRoot) {
		throw new Error(
			`DISCRIMINATING check ${id}: no repository root found; cannot establish the premise-rejection invariant`,
		);
	}
	if (!expectPatternIsPortable(expectPattern)) {
		throw new Error(
			`DISCRIMINATING check ${id}: frozen --expect uses a construct whose JavaScript and grep -E interpretations differ; anchor it on a portable pattern`,
		);
	}
	// Probe against BASE product code: after the fix lands a working-tree probe is
	// GREEN and would block any sanctioned post-fix AMEND.
	const probeRoot = join(tmpdir(), `freeze-gate-base-${randomUUID()}`);
	for (const signal of SIGNALS) process.on(signal, recordSignal);
	try {
		const add = spawnSync('git', ['worktree', 'add', '--detach', probeRoot, baseCommit], spawnOptions(repoRoot, 120000));
		if (add.error || add.status !== 0) {
			throw new Error(
				`DISCRIMINATING check ${id}: cannot create a base worktree at ${baseCommit}; cannot establish the premise-rejection invariant`,
			);
		}
		// Resolve dependencies the way the replay does; a failed link surfaces as
		// the load failure rejected below.
		const srcNm = join(repoRoot, 'node_modules');
		const dstNm = join(probeRoot, 'node_modules');
		if (existsSync(srcNm) && !existsSync(dstNm)) {
			try {
				symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
			} catch (error) {
				console.error(`generate-checkpoint-artifacts: could not link node_modules: ${error.message}`);
			}
		}
		// Every frozen file is read and verified, but placed only as the replay
		// places it: an undeclared path that exists at base keeps its base bytes.
		const sources = new Map();
		for (const [file, blob] of files) {
			if (!regular(join(repoRoot, file))) {
				throw new Error(
					`DISCRIMINATING check ${id}: test file ${file} is missing; cannot establish the premise-rejection invariant`,
				);
			}
			const bytes = frozenSource(id, file, blob, repoRoot);
			sources.set(file, bytes.toString('utf8'));
			if (!isCopied(file, blob)) continue;
			mkdirSync(dirname(join(probeRoot, file)), { recursive: true });
			rmSync(join(probeRoot, file), { force: true });
			writeFileSync(join(probeRoot, file), bytes, { flag: 'wx' });
		}
		for (const [file] of testFiles) {
			const testPath = join(repoRoot, file);
			const source = sources.get(file);
			// Each probe is an exclusively-created copy; its name is normalized back to
			// the frozen path so a filename-anchored oracle still matches.
			const runProbe = async (src) => {
				await assertNotInterrupted();
				const probePath = join(
					probeRoot,
					dirname(file),
					basename(file).replace(/\.[cm]?[jt]sx?$/, '') + '.freeze-probe-' + randomUUID() + '.test' + /\.[cm]?[jt]sx?$/.exec(file)[0],
				);
				mkdirSync(dirname(probePath), { recursive: true });
				writeFileSync(probePath, src, { flag: 'wx' });
				const run = spawnSync('bun', ['test', probePath], spawnOptions(probeRoot, 60000));
				if (run.error || run.signal) {
					throw new Error(
						`DISCRIMINATING check ${id}: cannot run the frozen test ${file} to establish the premise-rejection invariant: ${run.error?.message ?? run.signal}`,
					);
				}
				const relProbe = relative(probeRoot, probePath);
				const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
					.replaceAll(probePath, testPath)
					.replaceAll(relProbe, file)
					.replaceAll(relProbe.replaceAll('\\', '/'), file.replaceAll('\\', '/'))
					.replaceAll(relProbe.replaceAll('/', '\\'), file.replaceAll('/', '\\'));
				unlinkSync(probePath);
				return { run, output };
			};
			const full = await runProbe(source);
			// A probe that failed to LOAD is not a premise failure and would admit
			// any expect.
			if (full.run.status !== 0 && /Cannot find (package|module)|Cannot resolve module|SyntaxError: Export named/.test(full.output)) {
				const loadLine = full.output
					.split('\n')
					.find((l) => /Cannot find|Cannot resolve|Export named/.test(l))
					?.trim();
				throw new Error(
					`DISCRIMINATING check ${id}: the frozen test ${file} failed to load in the base environment; cannot establish the premise-rejection invariant${loadLine ? `: ${loadLine}` : ''}`,
				);
			}
			if (full.run.status === 0) {
				throw new Error(
					`DISCRIMINATING check ${id}: cannot establish the premise-rejection invariant; the frozen test produced no failure to compare`,
				);
			}
			const ranked = rankAssertions(source);
			if (!ranked) {
				throw new Error(
					`DISCRIMINATING check ${id}: no expect/assert call found inside a test() block of ${file} (or the file could not be parsed); cannot identify the target assertion`,
				);
			}
			// Remove every target, then the first k premises of each block, so a later
			// premise hidden behind an earlier failure is also compared.
			const depth = Math.max(...ranked.groups.map((group) => group.length));
			for (let k = 0; k <= depth; k += 1) {
				const removed = [...ranked.targets, ...ranked.groups.flatMap((group) => group.slice(0, k))];
				const probe = await runProbe(withoutSpans(source, removed));
				if (probe.run.status !== 0 && expectSatisfiedBy(expectPattern, probe.output)) {
					throw new Error(
						`DISCRIMINATING check ${id}: frozen --expect is satisfied by a premise failure; anchor it on the diagnostic of the target, the last expect/assert call written in the test() block`,
					);
				}
				const broken = /Unhandled error between tests|SyntaxError|ReferenceError/;
				if (probe.run.status !== 0 && broken.test(probe.output) && !broken.test(full.output)) {
					throw new Error(
						`DISCRIMINATING check ${id}: a premise probe of ${file} did not run; cannot establish the premise-rejection invariant`,
					);
				}
			}
		}
	} finally {
		// Remove the node_modules link first (the link itself, never its target),
		// then judge worktree cleanup by existence rather than by git's status.
		const dstNm = join(probeRoot, 'node_modules');
		try {
			const st = lstatSync(dstNm, { throwIfNoEntry: false });
			if (st?.isSymbolicLink()) (process.platform === 'win32' ? rmdirSync : unlinkSync)(dstNm);
		} catch (error) {
			console.error(`generate-checkpoint-artifacts: could not unlink ${dstNm}: ${error.message}`);
		}
		spawnSync('git', ['worktree', 'remove', '--force', probeRoot], spawnOptions(repoRoot, 60000));
		if (existsSync(probeRoot)) {
			try {
				rmSync(probeRoot, { recursive: true, force: true });
			} catch (error) {
				console.error(`generate-checkpoint-artifacts: could not remove ${probeRoot}: ${error.message}`);
			}
		}
		spawnSync('git', ['worktree', 'prune'], spawnOptions(repoRoot, 30000));
		await new Promise((done) => setImmediate(done));
		for (const signal of SIGNALS) process.removeListener(signal, recordSignal);
		if (interrupted) process.kill(process.pid, interrupted);
	}
	await assertNotInterrupted();
}

const [manifest, trace, slug, mode, original] = process.argv.slice(2);
const manifestHash = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const staged = new Map();
try {
	if (!/^[a-z0-9-]+$/.test(slug ?? '') || !['--publish', '--verify'].includes(mode)) {
		throw new Error('invalid checkpoint generation arguments');
	}
	if (!regular(manifest)) throw new Error('checkpoint manifest missing');
	const classes = new Map();
	const table = readTable().split(/\r?\n/).filter(Boolean);
	for (const line of table) {
		const fields = line.split('\t');
		const [, classification, id] = fields;
		if (classification === 'NON-EXECUTABLE') continue;
		if (fields.length !== 5 || !/^C[0-9]+$/.test(id ?? '') ||
			!['PRESERVING', 'DISCRIMINATING', 'NEW-SURFACE'].includes(classification) || classes.has(id)) {
			throw new Error(`invalid acceptance classification for ${id}`);
		}
		classes.set(id, { classification, argv: fields[3], expect: fields[4] });
	}
	const manifestBytes = readFileSync(manifest);
	const manifestLines = manifestBytes.toString('utf8').split(/\r?\n/);
	if (manifestLines.at(-1) === '') manifestLines.pop();
	const [header, ...rows] = manifestLines;
	const format = [2, 3].find((version) =>
		header === `# issue-tracer checkpoint manifest v${version} rows=${rows.length}`
	);
	if (!format) throw new Error('generated artifacts require a version 2 or 3 checkpoint manifest');
	const pairs = new Map();
	for (const [index, line] of rows.entries()) {
		const fields = line.split('\t');
		const [seq, kind, file, blob, , id, , , base] = fields;
		if (fields.length !== 10 || seq !== String(index + 1) || !file ||
			isAbsolute(file) || file.split(/[\\/]/).includes('..') ||
			!/^C[0-9]+$/.test(id) || ![blob, base].every((value) => /^[0-9a-f]{40}$/.test(value))) {
			throw new Error('invalid checkpoint row');
		}
		const key = JSON.stringify([file, id]);
		if (kind !== (pairs.has(key) ? 'AMEND' : 'CHECKPOINT')) throw new Error('invalid checkpoint history');
		pairs.set(key, fields);
	}
	const declarations = new Set();
	const declarationFile = join(trace, 'repro', 'checkpoint.copies');
	if (regular(declarationFile)) {
		const declarationStat = lstatSync(declarationFile);
		if (!declarationStat.isFile() || declarationStat.size > maxBytes) {
			throw new Error('checkpoint.copies is not a regular file under 2 MiB');
		}
		for (const [index, line] of readFileSync(declarationFile, 'utf8').split(/\r?\n/).entries()) {
			if (!line) continue;
			const fields = line.split('\t');
			if (fields.length !== 2 || !/^C[0-9]+$/.test(fields[0]) || !fields[1] || /[\r\n]/.test(fields[1])) {
				throw new Error(`invalid checkpoint.copies line ${index + 1}`);
			}
			if (fields[1].startsWith('-') || fields[1].includes('\\') || fields[1].split('/').includes('..')) {
				throw new Error(`unsafe checkpoint.copies path on line ${index + 1}`);
			}
			const key = JSON.stringify([fields[1], fields[0]]);
			if (!pairs.has(key)) throw new Error(`checkpoint.copies names a pair outside the manifest: ${fields[0]} ${fields[1]}`);
			if (declarations.has(key)) throw new Error(`duplicate checkpoint.copies pair: ${fields[0]} ${fields[1]}`);
			declarations.add(key);
		}
	}
	const checks = new Map();
	for (const [, , file, blob, , id, argv, expect, base] of pairs.values()) {
		if (!checks.has(id)) checks.set(id, { argv, expect, base, files: new Map() });
		const check = checks.get(id);
		if (check.argv !== argv || check.expect !== expect || check.base !== base) {
			throw new Error(`divergent checkpoint semantics for ${id}; amend its affected paths together`);
		}
		check.files.set(file, blob);
	}
	// The freeze gate is a freeze-time gate. Re-running it for a check the
	// published manifest already froze identically is redundant, and wrong once the
	// fix lands (a now-green DISCRIMINATING probe trips the fail-closed throw).
	// Gate only checks this --publish adds, changes, or places differently.
	const frozenChecks = new Map();
	const publishedManifest = join(trace, 'repro', 'checkpoint.manifest');
	try {
		for (const line of readFileSync(publishedManifest, 'utf8').split(/\r?\n/)) {
			if (!line.trim() || line.startsWith('#')) continue;
			const fields = line.split('\t');
			if (fields.length !== 10) continue;
			const [, , file, blob, , id, argv, expect, base] = fields;
			if (!frozenChecks.has(id)) frozenChecks.set(id, { files: new Map(), argv, expect, base });
			const frozenRow = frozenChecks.get(id);
			frozenRow.files.set(file, blob);
			frozenRow.argv = argv;
			frozenRow.expect = expect;
			frozenRow.base = base;
		}
	} catch (error) {
		// No published manifest yet: gate every check.
		if (error.code !== 'ENOENT') throw error;
	}
	const portable = format === 3;
	const runScript = portable ? 'bash -- "$script"' : 'bash "$script"';
	const driver = [
		'#!/usr/bin/env bash',
		'# GENERATED from checkpoint.manifest. Run from the repository root.',
		`# checkpoint-artifacts-format: ${format}`,
		'set -eu',
		'trace_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && git rev-parse --show-toplevel)"',
		'trace_prefix="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && git rev-parse --show-prefix)"',
	];
	if (portable) driver.push('repo_root="$trace_dir"');
	driver.push('trace_dir="${trace_dir}/${trace_prefix%/}"');
	if (portable) {
		// The manifest fixes the template; runner discovery happens only at replay time.
		driver.push(
			'cd -- "$repo_root"',
			'candidates=(.agents/skills/issue-tracer/scripts/repro-check.sh)',
			'if [ -n "${HOME:-}" ]; then',
			'  for skill_root in .claude .codex .agents .zcode; do',
			'    candidates+=("$HOME/$skill_root/skills/issue-tracer/scripts/repro-check.sh")',
			'  done',
			'fi',
			'candidates+=(.opencode/skills/issue-tracer/scripts/repro-check.sh)',
			'script=',
			'for candidate in "${candidates[@]}"; do',
			'  if [ -f "$candidate" ] && [ -r "$candidate" ]; then script="$candidate"; break; fi',
			'done',
			'if [ -z "$script" ]; then',
			'  echo "issue-tracer replay: no readable repro-check.sh found" >&2',
			'  exit 127',
			'fi',
		);
	} else {
		driver.push('script=.opencode/skills/issue-tracer/scripts/repro-check.sh');
	}
	driver.push(runScript + ' verify-generated --slug ' + quote(slug) + ' --trace-dir "$trace_dir"');
	const inventory = ['## Test inventory', '', '<!-- GENERATED from checkpoint.manifest -->', ''];
	const repoRoot = findRepoRoot(trace);
	const commits = new Set();
	const baseBlobs = new Map();
	// Blob id of a frozen path at the check's base, or null when it is absent
	// there. Any other git answer throws.
	const baseBlob = (id, file, base) => {
		const key = JSON.stringify([base, file]);
		if (baseBlobs.has(key)) return baseBlobs.get(key);
		if (!repoRoot) throw new Error(`no repository root found; cannot check the frozen paths of ${id} at base ${base}`);
		if (!commits.has(base)) {
			const commit = runGit(['cat-file', '-e', `${base}^{commit}`], repoRoot);
			if (commit.error || commit.status === null || commit.status !== 0 || commit.stderr) {
				throw new Error(`base ${base} does not resolve to a commit: ${commit.stderr || commit.error?.message || 'git failed'}`);
			}
			commits.add(base);
		}
		const exists = runGit(['cat-file', '-e', `${base}:${file}`], repoRoot);
		const absent = exists.status === 128 && /^fatal: path '.+' (?:does not exist in|exists on disk, but not in) '.+'\r?\n?$/.test(exists.stderr);
		if (exists.error || exists.status === null ||
			(exists.status !== 0 && !absent) ||
			(exists.status === 0 && exists.stderr) ||
			(absent && exists.stdout)) {
			throw new Error(`could not check ${file} at base ${base}: ${exists.stderr || exists.error?.message || 'git failed'}`);
		}
		let blob = null;
		if (!absent) {
			const object = runGit(['rev-parse', '--verify', `${base}:${file}`], repoRoot);
			if (object.error || object.status !== 0 || object.stderr || !/^[0-9a-f]{40}\r?\n?$/.test(object.stdout)) {
				throw new Error(`could not read ${file} at base ${base}: ${object.stderr || object.error?.message || 'git failed'}`);
			}
			blob = object.stdout.trim();
		}
		baseBlobs.set(key, blob);
		return blob;
	};
	// The one placement rule of the freeze gate and the generated replay: a frozen
	// path is copied onto the base tree when it is absent there or declared for
	// the check.
	const placement = (id, file, blob, base) => {
		const atBase = baseBlob(id, file, base);
		return {
			copy: atBase === null || declarations.has(JSON.stringify([file, id])),
			differs: atBase !== null && atBase !== blob,
		};
	};
	const replayFile = join(trace, 'repro', 'replay-base.sh');
	// The --frozen-copy part of this check's published replay line, or null when
	// there is no single such line to compare with.
	const publishedCopies = (flags, argv) => {
		if (!regular(replayFile)) return null;
		const start = ' run --trace-dir "$trace_dir" ' + flags.map(quote).join(' ');
		const end = ' -- bash -c ' + quote(argv);
		const lines = readFileSync(replayFile, 'utf8').split(/\r?\n/)
			.filter((line) => line.startsWith('bash ') && line.includes(start) && line.endsWith(end));
		return lines.length === 1 ? lines[0].slice(lines[0].indexOf(start) + start.length, -end.length) : null;
	};
	for (const [id, { files, argv, expect, base }] of checks) {
		const criterion = classes.get(id);
		if (criterion && (criterion.argv !== argv || criterion.expect !== expect)) {
			throw new Error(`checkpoint semantics differ from the acceptance table for ${id}`);
		}
		const classification = criterion?.classification ?? (table.length ? null : expect === '-' ? 'PRESERVING' : 'DISCRIMINATING');
		if (!classification) throw new Error(`missing acceptance classification for ${id}`);
		const flags = ['--base-only', '--slug', slug, '--base', base, '--id', id, '--class', classification, '--expect', expect];
		if (classification === 'DISCRIMINATING' && mode !== '--verify') {
			const frozen = frozenChecks.get(id);
			const unchanged = frozen !== undefined && frozen.argv === argv && frozen.expect === expect && frozen.base === base &&
				frozen.files.size === files.size && [...files].every(([file, blob]) => frozen.files.get(file) === blob);
			let gate = !unchanged;
			// An unchanged row is gated again when a declaration moved one of its
			// files between frozen and base bytes, or that cannot be ruled out.
			const differing = unchanged ? [...files].filter(([file, blob]) => placement(id, file, blob, base).differs) : [];
			if (differing.length) {
				const published = publishedCopies(flags, argv);
				gate = published === null || differing.some(([file, blob]) =>
					placement(id, file, blob, base).copy !== published.includes(` ${quote('--frozen-copy')} ${quote(file)} `));
			}
			if (gate) {
				await assertDiscriminatingExpectNotPremiseSatisfiable(id, expect, files, repoRoot, base,
					(file, blob) => placement(id, file, blob, base).copy);
			}
		}
		if (classification !== 'NEW-SURFACE') {
			for (const [file, blob] of files) {
				const { copy, differs } = placement(id, file, blob, base);
				if (copy) {
					flags.push('--frozen-copy', file, blob);
					continue;
				}
				// Refused only after the gate, so the gate's diagnostics come first.
				if (classification === 'DISCRIMINATING' && mode !== '--verify' && differs && BUN_TEST_FILE.test(file)) {
					throw new Error(
						`DISCRIMINATING check ${id}: ${file} differs from base ${base} and the replay would run the base bytes; declare it in repro/checkpoint.copies (check id ${id}, a tab, the path)`,
					);
				}
				driver.push(`# NOTE: ${file} exists at base ${base}; base bytes kept`);
			}
		}
		driver.push(runScript + ' run --trace-dir "$trace_dir" ' + flags.map(quote).join(' ') + ' -- bash -c ' + quote(argv));
		inventory.push(`- ${id} — ${argv}`);
		for (const [file, blob] of files) inventory.push(`  - ${file} (${blob})`);
	}
	const generated = new Map([[replayFile, driver.join('\n') + '\n']]);
	const plan = join(trace, '05-fix-plan.md');
	if (regular(plan)) {
		const content = readFileSync(plan, 'utf8');
		const heading = /^## Test inventory[ \t]*\r?$/gm;
		const matches = [...content.matchAll(heading)];
		if (matches.length > 1) throw new Error('duplicate test inventory headings');
		const start = matches[0]?.index ?? content.length;
		const next = matches.length ? content.indexOf('\n## ', start + 1) : -1;
		const prefix = content.slice(0, start).trimEnd();
		const suffix = next < 0 ? '' : content.slice(next + 1);
		generated.set(plan, [prefix, inventory.join('\n'), suffix.trimEnd()].filter(Boolean).join('\n\n') + '\n');
	}
	if (mode === '--verify') {
		for (const [file, content] of generated) {
			if (!regular(file) || readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== content.replaceAll('\r\n', '\n')) {
				throw new Error(`stale generated checkpoint artifact: ${file}`);
			}
		}
	} else {
		const target = join(trace, 'repro', 'checkpoint.manifest');
		for (const [file, content] of generated) {
			regular(file);
			if (Buffer.byteLength(content) > maxBytes) throw new Error('generated checkpoint artifact exceeds 2 MiB');
			const temp = `${file}.${randomUUID()}.tmp`;
			writeFileSync(temp, content, { flag: 'wx' });
			staged.set(file, temp);
		}
		const actual = regular(target) ? manifestHash(readFileSync(target)) : '';
		if (actual !== original) throw new Error('checkpoint manifest changed during generation');
		for (const [file, temp] of staged) renameSync(temp, file);
		// Publish authority last. A failure before this rename leaves the original
		// manifest available, so retry can regenerate the derived artifacts.
		renameSync(manifest, target);
	}
} catch (error) {
	console.error(`generate-checkpoint-artifacts: ${error.message}`);
	process.exitCode = 1;
} finally {
	for (const temp of staged.values()) {
		try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
	}
}
