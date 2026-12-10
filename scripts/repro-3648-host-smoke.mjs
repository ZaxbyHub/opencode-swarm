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
 *   3. Illustration of the supported route's data shape: the record filter
 *      (`| ` prefix) and a client-side literal field parse over the fixture,
 *      done here in Node (the host `grep`/`read` tools are not driven by this
 *      harness; this step documents the shape, it does not prove the gate).
 *   4. The guard-extraction-probe — single-sourced in
 *      `scripts/guard-extraction-probe.mjs`, which both this harness and
 *      `scripts/package-smoke.mjs` import, so the two entry points exercise
 *      byte-identical probe source (there is no second copy to drift): the
 *      supported route is ADMITTED for a scope-less write-capable role, the
 *      incident's inline awk extraction stays BLOCKED with the incident
 *      first sentence AND the actionable read-only alternative, and the
 *      input file + working tree are left unchanged.
 *
 * Pre-fix: step 4 FAILS — the installed denial lacks the actionable
 * read-only alternative sentence. Post-fix: it PASSES.
 *
 * Run from the repository root:  node scripts/repro-3648-host-smoke.mjs (use node, not bun: npm is resolved next to process.execPath)
 * (or: node scripts/repro-3648-host-smoke.mjs — the probe runs under the
 * same runtime that launched this harness). Portable across POSIX and
 * Windows: npm is resolved as an array-form argv (bundled npm-cli.js, then
 * $npm_execpath — the scripts/repro-2910-v2-host.mjs precedent) and no
 * POSIX-only binaries (uname/mkdir/grep) are spawned.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GUARD_EXTRACTION_PROBE_SOURCE } from './guard-extraction-probe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(path.join(tmpdir(), 'swawk-host-smoke-'));
const TIMEOUT = 600_000;

/**
 * Resolve an array-form-spawnable npm argv (same idiom as
 * scripts/repro-2910-v2-host.mjs resolveNpmArgv): the npm CLI JS bundled with
 * the running Node, then $npm_execpath; a bare `npm` only off win32.
 */
function resolveNpmArgv() {
	const candidates = [
		path.join(
			path.dirname(process.execPath),
			'node_modules',
			'npm',
			'bin',
			'npm-cli.js',
		),
	];
	const execPath = process.env.npm_execpath;
	if (execPath && /\.(m?js|cjs)$/.test(execPath)) candidates.push(execPath);
	for (const cliJs of candidates) {
		if (existsSync(cliJs)) return [process.execPath, cliJs];
	}
	if (process.platform === 'win32') return [process.execPath, candidates[0]];
	return ['npm'];
}

const NPM = resolveNpmArgv();

function npm(args, opts = {}) {
	return run(NPM[0], [...NPM.slice(1), ...args], opts);
}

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
	console.log(`host: ${platform()} ${release()} ${arch()}`);

	// 1. Pack the built worktree (prepare lifecycle rebuilds dist if stale).
	npm(['pack', '--pack-destination', scratch]);
	const version = JSON.parse(
		readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
	).version;
	const tgz = path.join(scratch, `opencode-swarm-${version}.tgz`);
	if (!existsSync(tgz)) throw new Error('tarball not produced: ' + tgz);

	// 2. Fresh install outside the clone.
	const installDir = path.join(scratch, 'install');
	mkdirSync(installDir, { recursive: true });
	writeFileSync(
		path.join(installDir, 'package.json'),
		'{"name":"swawk-host-smoke","version":"1.0.0","private":true}\n',
	);
	npm(['install', '--no-audit', '--no-fund', tgz], { cwd: installDir });

	// 3. Probe project with the authorised fixture input.
	const projectDir = path.join(installDir, 'probe-project');
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(
		path.join(projectDir, 'plan-rows.md'),
		'| `alpha` | example |\nignored\n',
	);

	// 4. Shape of the supported route, done in Node: record filter (`| `
	//    prefix, what `grep '^| '` returns) + client-side literal field parse.
	const records = readFileSync(path.join(projectDir, 'plan-rows.md'), 'utf8')
		.split('\n')
		.filter((l) => l.startsWith('| '));
	const fields = records
		.map((l) => l.split('`')[1]);
	console.log('SUPPORTED-ROUTE records (prefix `| `):', JSON.stringify(records));
	console.log(
		'CLIENT-SIDE literal field parse (split on backtick, field 2):',
		JSON.stringify(fields),
	);
	if (JSON.stringify(fields) !== '["alpha"]') {
		throw new Error(
			'fixture parse did not yield ["alpha"]: ' + JSON.stringify(fields),
		);
	}

	// 5. The identical guard-extraction-probe that package-smoke.mjs writes
	//    into a fresh install. Both entry points import the same probe source
	//    from scripts/guard-extraction-probe.mjs, so the standalone record and
	//    the CI smoke exercise byte-identical assertions — they cannot drift
	//    apart (no second copy to drift, no run-time string extraction).
	writeFileSync(
		path.join(installDir, 'guard-extraction-probe.mjs'),
		GUARD_EXTRACTION_PROBE_SOURCE,
	);
	run(process.execPath, ['guard-extraction-probe.mjs'], { cwd: installDir });

	console.log('HOST-LEVEL SMOKE OK');
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
