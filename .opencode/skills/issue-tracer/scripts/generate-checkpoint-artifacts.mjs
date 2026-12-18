import { lstatSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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

// --- Frozen --expect premise-rejection gate (issue #4208 AC6) ---
// A DISCRIMINATING check's frozen --expect must match the target assertion's
// own diagnostic and must never be satisfiable by a premise failure of the
// same test. At freeze time, build a premise-only-failure probe from the
// frozen test source (the runner's `(fail) <title>` line plus every
// pre-target assertion's Expected payload — the target is the last assertion)
// and reject the check when the expect matches
// it, before any artifact is published.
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

function receivedValueFor(source, target) {
	const trimmed = target.trim();
	if (!/^[\w$]+$/.test(trimmed)) return null;
	const esc = trimmed.replace(/\$/g, '\\$');
	// Count every reference to the target that is NOT an assertion on it. Exactly one
	// such reference (the single binding) is trusted; anything more — a shadow, a function
	// parameter, a reassignment, a comment — fails closed. This is deliberately broader
	// than matching declaration syntax, so every binding form is covered.
	const totalRefs = [...source.matchAll(new RegExp(`\\b${esc}\\b`, 'g'))].length;
	const assertionRefs = [...source.matchAll(new RegExp(`expect\\(\\s*${esc}\\s*\\)`, 'g'))].length;
	if (totalRefs - assertionRefs !== 1) return null;
	// Resolve the single binding: a const with one complete quoted-literal initializer.
	// Backtick templates are excluded (interpolation).
	const re = new RegExp(
		`\\bconst\\s+${esc}\\s*=\\s*([\\x27\\x22])((?:\\\\.|(?!\\1).)*)\\1\\s*;`,
		'g',
	);
	const matches = [...source.matchAll(re)];
	if (matches.length !== 1) return null;
	return matches[0][2];
}

function expectPatternIsPortable(pattern) {
	// Constructs whose meaning differs between JavaScript RegExp and grep -E are
	// rejected so the freeze gate and the replay matcher cannot disagree.
	return !/\[\[:|\(\?=|\(\?!|\(\?<[=!]/.test(pattern);
}

function premiseOnlyProbe(source, testFile) {
	const lines = [];
	const titlePattern = /\b(?:test|it)(?:\.\w+)?\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g;
	for (const match of source.matchAll(titlePattern)) lines.push(`(fail) ${match[2]}`);
	// Capture every expect(<target>)[.not].<matcher>(<arg>) assertion in source order.
	// The target assertion is the last one; every earlier assertion is a potential
	// premise whose failure alone must not satisfy the frozen expect.
	const assertionPattern = /expect\(([\s\S]*?)\)\s*\.\s*(not\s*\.\s*)?(\w+)\s*\(([\s\S]*?)\)/g;
	const assertions = [...source.matchAll(assertionPattern)].map((m) => ({
		target: m[1],
		negated: m[2] !== undefined,
		matcher: m[3],
		arg: m[4].trim(),
		index: m.index,
	}));
	const premises = assertions.slice(0, -1);
	for (const { target, negated, matcher, arg, index } of premises) {
		// A negated assertion (.not) inverts the diagnostic, which this probe cannot
		// model, so fail closed rather than silently treating it as safe.
		if (negated) return { probe: lines.join('\n'), ambiguous: true };
		// Bun renders a failed assertion as "error: expect(received).<matcher>(expected)"
		// then "Expected: <value>" then "Received: <value>" then a stack-location line
		// "at <anonymous> (<file>:<line>:<col>)". Emit all four so a matcher-based oracle
		// (e.g. --expect 'toBe'), a Received-based oracle — including an equivalent regex
		// spelling such as Receiv[e]d:.* — an Expected-based oracle, and a stack-location
		// oracle (e.g. 'at <anonymous>' or the file:line:col) are all accounted for. The
		// Received value is the premise target's bound literal; if it cannot be resolved,
		// or the expected argument is not a representable literal, fail closed.
		const received = receivedValueFor(source, target);
		if (received === null) return { probe: lines.join('\n'), ambiguous: true };
		const before = source.slice(0, index);
		const line = before.split('\n').length;
		const col = index - before.lastIndexOf('\n');
		const stack = `at <anonymous> (${testFile}:${line}:${col})`;
		const str = arg.match(/^(['"`])((?:\\.|(?!\1).)*)\1$/);
		if (str) {
			lines.push(`error: expect(received).${matcher}(expected)`);
			lines.push(`Expected: "${str[2]}"`);
			lines.push(`Received: "${received}"`);
			lines.push(stack);
		} else if (/^(true|false|null|-?\d+(?:\.\d+)?)$/.test(arg)) {
			lines.push(`error: expect(received).${matcher}(expected)`);
			lines.push(`Expected: ${arg}`);
			lines.push(`Received: "${received}"`);
			lines.push(stack);
		} else {
			return { probe: lines.join('\n'), ambiguous: true };
		}
	}
	return { probe: lines.join('\n'), ambiguous: false };
}

function expectSatisfiedBy(expectPattern, log) {
	// Match with the replay's own matcher (grep -E) so the freeze gate and the replay
	// cannot disagree about a pattern's semantics. Fail closed if grep is unavailable.
	const file = join(tmpdir(), `freeze-gate-probe-${process.pid}-${Date.now()}.log`);
	writeFileSync(file, log, 'utf8');
	try {
		const r = spawnSync('grep', ['-Eq', '--', expectPattern, file], { timeout: 10000 });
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

function assertDiscriminatingExpectNotPremiseSatisfiable(id, expectPattern, files, repoRoot) {
	if (!repoRoot || expectPattern === '-' || !expectPattern) return;
	if (!expectPatternIsPortable(expectPattern)) {
		throw new Error(
			`DISCRIMINATING check ${id}: frozen --expect uses a construct whose JavaScript and grep -E interpretations differ; anchor it on a portable pattern`,
		);
	}
	for (const [file] of files) {
		let source;
		try {
			source = readFileSync(join(repoRoot, file), 'utf8');
		} catch (error) {
			if (error.code === 'ENOENT') {
				throw new Error(
					`DISCRIMINATING check ${id}: test file ${file} is missing; cannot establish the premise-rejection invariant`,
				);
			}
			throw error;
		}
		const { probe, ambiguous } = premiseOnlyProbe(source, file);
		if (ambiguous) {
			throw new Error(
				`DISCRIMINATING check ${id}: test file ${file} contains an assertion the premise probe cannot represent; anchor the frozen --expect on the target assertion's own diagnostic`,
			);
		}
		if (probe && expectSatisfiedBy(expectPattern, probe)) {
			throw new Error(
				`DISCRIMINATING check ${id}: frozen --expect is satisfied by a premise failure; anchor it on the target assertion's own diagnostic`,
			);
		}
	}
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
			!/^C[0-9]+$/.test(id) || ![blob, base].every((value) => /^[0-9a-f]{40}$/.test(value))) {
			throw new Error('invalid checkpoint row');
		}
		const key = JSON.stringify([file, id]);
		if (kind !== (pairs.has(key) ? 'AMEND' : 'CHECKPOINT')) throw new Error('invalid checkpoint history');
		pairs.set(key, fields);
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
	for (const [id, { files, argv, expect, base }] of checks) {
		const criterion = classes.get(id);
		if (criterion && (criterion.argv !== argv || criterion.expect !== expect)) {
			throw new Error(`checkpoint semantics differ from the acceptance table for ${id}`);
		}
		const classification = criterion?.classification ?? (table.length ? null : expect === '-' ? 'PRESERVING' : 'DISCRIMINATING');
		if (!classification) throw new Error(`missing acceptance classification for ${id}`);
		if (classification === 'DISCRIMINATING') {
			assertDiscriminatingExpectNotPremiseSatisfiable(id, expect, files, repoRoot);
		}
		const flags = ['--base-only', '--slug', slug, '--base', base, '--id', id, '--class', classification, '--expect', expect];
		for (const [file, blob] of files) flags.push('--frozen-copy', file, blob);
		driver.push(runScript + ' run --trace-dir "$trace_dir" ' + flags.map(quote).join(' ') + ' -- bash -c ' + quote(argv));
		inventory.push(`- ${id} — ${argv}`);
		for (const [file, blob] of files) inventory.push(`  - ${file} (${blob})`);
	}
	const generated = new Map([[join(trace, 'repro', 'replay-base.sh'), driver.join('\n') + '\n']]);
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
