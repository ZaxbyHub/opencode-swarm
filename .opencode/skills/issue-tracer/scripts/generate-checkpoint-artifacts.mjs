import { existsSync, lstatSync, mkdirSync, readFileSync, readSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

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

function assertDiscriminatingExpectNotPremiseSatisfiable(id, expectPattern, files, repoRoot, baseCommit) {
	if (!repoRoot || expectPattern === '-' || !expectPattern) return;
	if (!expectPatternIsPortable(expectPattern)) {
		throw new Error(
			`DISCRIMINATING check ${id}: frozen --expect uses a construct whose JavaScript and grep -E interpretations differ; anchor it on a portable pattern`,
		);
	}
	// FC-6: establish the premise-rejection invariant against BASE product code. After
	// the fix lands, a working-tree probe is GREEN and the fail-closed throw would block
	// any sanctioned post-fix AMEND or new DISCRIMINATING checkpoint. Run the probe in a
	// detached base worktree so the product code it imports is the pre-fix code. Fall
	// back to the working tree only when the base object is unavailable (throwaway repo).
	let probeRoot = repoRoot;
	let baseWorktree = null;
	if (baseCommit && /^[0-9a-f]{40}$/.test(baseCommit)) {
		const wt = join(tmpdir(), `freeze-gate-base-${process.pid}-${Date.now()}-${randomUUID()}`);
		const add = spawnSync('git', ['worktree', 'add', '--detach', wt, baseCommit], {
			cwd: repoRoot,
			timeout: 120000,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 4 * 1024 * 1024,
		});
		if (!add.error && add.status === 0) {
			baseWorktree = wt;
			probeRoot = wt;
			// FC-1: link node_modules so the probe resolves dependencies the same way the
			// replay does. Without it the probe fails on module resolution and the gate goes
			// fail-open (a premise-satisfiable oracle is admitted). Best effort: the
			// load-failure check below rejects if the link could not be created.
			const srcNm = join(repoRoot, 'node_modules');
			const dstNm = join(wt, 'node_modules');
			if (existsSync(srcNm) && !existsSync(dstNm)) {
				try {
					symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
				} catch {
					/* best effort */
				}
			}
		}
	}
	try {
	for (const [file, blob] of files) {
		const testPath = join(repoRoot, file);
		if (!regular(testPath)) {
			throw new Error(
				`DISCRIMINATING check ${id}: test file ${file} is missing; cannot establish the premise-rejection invariant`,
			);
		}
		// FC-2: probe source is the FROZEN blob, not the base revision's copy. The frozen
		// blob is the test being frozen; the base revision's copy can differ, so a
		// legitimate DISCRIMINATING check whose test file already exists at base would
		// otherwise be probed against the wrong source and blocked. Fall back to the
		// working-tree copy when the blob object is unavailable (throwaway repository).
		let source = null;
		if (blob && /^[0-9a-f]{40}$/.test(blob)) {
			const g = spawnSync('git', ['cat-file', 'blob', blob], {
				cwd: repoRoot,
				timeout: 30000,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				maxBuffer: 4 * 1024 * 1024,
			});
			if (!g.error && g.status === 0) source = g.stdout;
		}
		if (source === null) source = readFileSync(testPath, 'utf8');
		const lines = source.split('\n');
		const expectIdxs = [];
		for (let i = 0; i < lines.length; i += 1) {
			if (lines[i].includes('expect(')) expectIdxs.push(i);
		}
		// Run one probe in an exclusively-created, collision-safe copy so the frozen input
		// is never rewritten and a pre-existing or concurrent file is never clobbered; only
		// the file this invocation created is removed. The captured diagnostic is normalized
		// back to the frozen path so a filename-anchored oracle is matched against the frozen
		// file's identity, not the probe's temporary name.
		const runProbe = (src) => {
			const probePath = join(
				probeRoot,
				dirname(file),
				basename(file).replace(/\.ts$/, '') + '.freeze-probe-' + randomUUID() + '.test.ts',
			);
			mkdirSync(dirname(probePath), { recursive: true });
			writeFileSync(probePath, src, { flag: 'wx' });
			try {
				const r = spawnSync('bun', ['test', probePath], {
					cwd: probeRoot,
					timeout: 60000,
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'pipe'],
					maxBuffer: 4 * 1024 * 1024,
				});
				const relProbe = relative(probeRoot, probePath);
				const relTest = relative(probeRoot, join(probeRoot, file));
				const output = `${r.stdout ?? ''}${r.stderr ?? ''}`
					.replaceAll(probePath, testPath)
					.replaceAll(relProbe, relTest)
					.replaceAll(relProbe.replaceAll('\\', '/'), relTest.replaceAll('\\', '/'))
					.replaceAll(relProbe.replaceAll('/', '\\'), relTest.replaceAll('/', '\\'));
				return { run: r, output };
			} finally {
				try {
					unlinkSync(probePath);
				} catch {
					/* best effort */
				}
			}
		};
		const full = runProbe(source);
		if (full.run.error) {
			throw new Error(
				`DISCRIMINATING check ${id}: cannot run the frozen test ${file} to establish the premise-rejection invariant: ${full.run.error.message}`,
			);
		}
		// FC-1: a probe that failed to LOAD (module resolution) is not a premise failure;
		// its output cannot match the expect, so without this the gate would admit the check.
		if (full.run.status !== 0 && /Cannot find (package|module)|Cannot resolve module/.test(full.output)) {
			const loadLine = full.output
				.split('\n')
				.find((l) => /Cannot find|Cannot resolve/.test(l))
				?.trim();
			throw new Error(
				`DISCRIMINATING check ${id}: the frozen test ${file} failed to load in the base environment; cannot establish the premise-rejection invariant${loadLine ? `: ${loadLine}` : ''}`,
			);
		}
		if (full.run.status === 0) {
			// The probe passed, so no premise failure is observable and the invariant cannot
			// be established. Fail closed rather than admit an unverified oracle.
			throw new Error(
				`DISCRIMINATING check ${id}: cannot establish the premise-rejection invariant; the frozen test produced no failure to compare`,
			);
		}
		// The probe failed. Enforce the invariant for EVERY premise, not just the first
		// reached failure: remove the target (last assertion) and the first k premises in
		// turn, re-run, and reject if any resulting failure satisfies the expect. This
		// unmasks a later premise hidden by an earlier failure.
		const targetIdx = expectIdxs[expectIdxs.length - 1];
		let premiseSatisfied = false;
		for (let k = -1; k < expectIdxs.length - 1; k += 1) {
			const removeSet = new Set(k >= 0 ? [...expectIdxs.slice(0, k + 1), targetIdx] : [targetIdx]);
			const modified = lines.filter((_, idx) => !removeSet.has(idx)).join('\n');
			const probe = runProbe(modified);
			if (probe.run.status !== 0 && expectSatisfiedBy(expectPattern, probe.output)) {
				premiseSatisfied = true;
				break;
			}
		}
		if (premiseSatisfied) {
			throw new Error(
				`DISCRIMINATING check ${id}: frozen --expect is satisfied by a premise failure; anchor it on the target assertion's own diagnostic`,
			);
		}
	}
	} finally {
		if (baseWorktree) {
			// FC-5: fail-safe cleanup. On Windows the node_modules junction survives
			// `git worktree remove --force` with exit 0 and leaves the directory on disk,
			// so remove the link first (non-recursive) and then judge cleanup by existence,
			// not by the git exit status. rmSync runs only after the link is gone.
			const dstNm = join(baseWorktree, 'node_modules');
			try {
				const st = lstatSync(dstNm, { throwIfNoEntry: false });
				if (st && st.isSymbolicLink()) rmdirSync(dstNm);
			} catch {
				/* best effort */
			}
			const rm = spawnSync('git', ['worktree', 'remove', '--force', baseWorktree], {
				cwd: repoRoot,
				timeout: 60000,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
			if (rm.error || rm.status !== 0 || existsSync(baseWorktree)) {
				try {
					rmSync(baseWorktree, { recursive: true, force: true });
				} catch {
					/* best effort */
				}
			}
			spawnSync('git', ['worktree', 'prune'], {
				cwd: repoRoot,
				timeout: 30000,
				stdio: ['ignore', 'pipe', 'pipe'],
			});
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
	// FC-6: the freeze gate is a freeze-time gate. Re-running it for a check the
	// published manifest already froze identically is redundant, and wrong once the
	// fix lands (a now-green DISCRIMINATING probe trips the fail-closed throw).
	// Gate only checks this --publish adds or changes.
	const frozenChecks = new Map();
	const publishedManifest = join(trace, 'repro', 'checkpoint.manifest');
	try {
		for (const line of readFileSync(publishedManifest, 'utf8').split(/\r?\n/)) {
			if (!line.trim() || line.startsWith('#')) continue;
			const fields = line.split('\t');
			if (fields.length !== 10) continue;
			const [, , file, blob, , id, , expect, base] = fields;
			if (!frozenChecks.has(id)) frozenChecks.set(id, { files: new Map(), expect, base });
			const frozenRow = frozenChecks.get(id);
			frozenRow.files.set(file, blob);
			frozenRow.expect = expect;
			frozenRow.base = base;
		}
	} catch {
		// Published manifest absent or unreadable: gate every check (freeze-time behavior).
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
		if (classification === 'DISCRIMINATING' && mode !== '--verify') {
			const frozen = frozenChecks.get(id);
			const unchanged = frozen !== undefined && frozen.expect === expect && frozen.base === base &&
				frozen.files.size === files.size && [...files].every(([file, blob]) => frozen.files.get(file) === blob);
			if (!unchanged) assertDiscriminatingExpectNotPremiseSatisfiable(id, expect, files, repoRoot, base);
		}
		const flags = ['--base-only', '--slug', slug, '--base', base, '--id', id, '--class', classification, '--expect', expect];
		if (classification !== 'NEW-SURFACE') {
			for (const [file, blob] of files) flags.push('--frozen-copy', file, blob);
		}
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
