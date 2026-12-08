#!/usr/bin/env node
/**
 * Issue #3648 host-level smoke harness — read-only field extraction outside
 * the source checkout (openspec change handle-read-only-awk-field-extraction).
 *
 * The incident: a read-only comparison extracted a literal-delimited field
 * from markdown table rows with an inline `awk` program; the #3648 inline-eval
 * policy denied it without telling the agent how to get the same data. The
 * fix keeps the denial fail-closed and appends the supported read-only route:
 * filter records with the existing `grep` / `read` host tools, then parse the
 * field from the returned records client-side (no write authority).
 *
 * This harness installs a FRESH build outside the clone and proves both legs
 * against the installed plugin's real `tool.execute.before` chain:
 *
 *   1. `npm pack` the built worktree (prepare lifecycle rebuilds dist).
 *   2. `npm install` the tarball into a throwaway directory under os.tmpdir()
 *      — outside the clone, the plan's "isolated environment".
 *   3. Live supported-route demonstration: `grep '^| ' plan-rows.md` (an
 *      admitted read) + client-side literal field parse → `alpha`.
 *   4. The guard-extraction-probe — byte-identical to the probe embedded in
 *      `scripts/package-smoke.mjs` (extracted from that script's array at
 *      run time, so the two can never drift): the supported route is
 *      ADMITTED for a scope-less write-capable role, the incident's inline
 *      awk extraction stays BLOCKED with the incident first sentence AND the
 *      actionable read-only alternative, and the input file + working tree
 *      are left unchanged.
 *
 * Pre-fix: step 4 FAILS — the installed denial lacks the actionable
 * read-only alternative sentence. Post-fix: it PASSES.
 *
 * Run from the repository root:  bun scripts/repro-3648-host-smoke.mjs
 * (or: node scripts/repro-3648-host-smoke.mjs — the probe runs under the
 * same runtime that launched this harness). Requires npm on PATH; developed
 * and verified on macOS, Linux expected to behave identically.
 */

import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'swawk-host-smoke-'));
const TIMEOUT = 600_000;
const BS = String.fromCharCode(92); // literal backslash

function run(command, args, opts = {}) {
	const r = spawnSync(command, args, {
		cwd: opts.cwd ?? ROOT,
		encoding: 'utf8',
		timeout: opts.timeout ?? TIMEOUT,
		maxBuffer: 10 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
	});
	console.log(
		`$ ${command} ${args.join(' ')}${opts.cwd ? `  (cwd: ${opts.cwd})` : ''}`,
	);
	if (r.error) throw new Error(`command failed: ${r.error.message}`);
	if (r.stdout) console.log(r.stdout.trimEnd());
	if (r.stderr) console.log(`[stderr] ${r.stderr.trimEnd()}`);
	if (r.status !== 0) throw new Error(`exit ${r.status}`);
	return r;
}

try {
	// Host identity record (task 2.1 evidence requirement).
	run(process.execPath, ['--version']);
	run('uname', ['-sm']);

	// 1. Pack the built worktree (prepare lifecycle rebuilds dist if stale).
	run('npm', ['pack', '--pack-destination', scratch]);
	const version = JSON.parse(
		readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
	).version;
	const tgz = path.join(scratch, `opencode-swarm-${version}.tgz`);
	if (!existsSync(tgz)) throw new Error('tarball not produced: ' + tgz);

	// 2. Fresh install outside the clone.
	const installDir = path.join(scratch, 'install');
	run('mkdir', ['-p', installDir]);
	writeFileSync(
		path.join(installDir, 'package.json'),
		'{"name":"swawk-host-smoke","version":"1.0.0","private":true}\n',
	);
	run('npm', ['install', '--no-audit', '--no-fund', tgz], { cwd: installDir });

	// 3. Probe project with the authorised fixture input.
	const projectDir = path.join(installDir, 'probe-project');
	run('mkdir', ['-p', projectDir]);
	writeFileSync(
		path.join(projectDir, 'plan-rows.md'),
		'| `alpha` | example |\nignored\n',
	);

	// 4. Supported-route extraction, live, with printed output: the record
	//    filter through grep (admitted shell read) + client-side literal
	//    field parse — the exact route the denial points to.
	const g = run('grep', ['^| ', 'plan-rows.md'], { cwd: projectDir });
	const records = g.stdout.split('\n').filter((l) => l.length > 0);
	const fields = records
		.filter((l) => l.startsWith('| '))
		.map((l) => l.split('`')[1]);
	console.log('SUPPORTED-ROUTE records (grep ^| ):', JSON.stringify(records));
	console.log(
		'CLIENT-SIDE literal field parse (split on backtick, field 2):',
		JSON.stringify(fields),
	);
	if (JSON.stringify(fields) !== '["alpha"]') {
		throw new Error(
			'supported route did not yield ["alpha"]: ' + JSON.stringify(fields),
		);
	}

	// 5. The identical guard-extraction-probe embedded in package-smoke.mjs
	//    (byte-identical probe source: extracted from the script's array, so
	//    the standalone record and the CI smoke exercise the same
	//    assertions — they cannot drift apart).
	const src = readFileSync(path.join(ROOT, 'scripts', 'package-smoke.mjs'), 'utf8');
	const at = src.indexOf("path.join(installDir, 'guard-extraction-probe.mjs')");
	if (at < 0) throw new Error('package-smoke.mjs no longer embeds the guard probe');
	const arrStart = src.indexOf('[', at);
	const arrEnd = src.indexOf(
		"].join('" + BS + "n'),",
		arrStart,
	);
	// biome-ignore lint/suspicious/noExplicitAny: probe array is a literal of strings
	const probeSrc = eval(src.slice(arrStart, arrEnd + 1)).join('\n'); // eslint-disable-line no-eval
	writeFileSync(path.join(installDir, 'guard-extraction-probe.mjs'), probeSrc);
	run(process.execPath, ['guard-extraction-probe.mjs'], { cwd: installDir });

	console.log('HOST-LEVEL SMOKE OK');
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
