#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GUARD_EXTRACTION_PROBE_SOURCE } from './guard-extraction-probe.mjs';
import { verifyPackageArchive } from './verified-package-artifact.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// Must stay in sync with BUNDLED_PROJECT_SKILLS in src/config/bundled-skills.ts.
// A drift test in tests/unit/scripts/package-smoke.test.ts asserts the two match.
const RETROSPECTIVE_SLUG = 'session-retrospective';
const RETROSPECTIVE_DIST = `dist/bundled-skills/${RETROSPECTIVE_SLUG}`;
export const RETROSPECTIVE_ASSETS = [
	'SKILL.md',
	'scripts/retrospective-extract.py',
	'scripts/retrospective_common.py',
	'scripts/retrospective_sources.py',
	'scripts/retrospective_codex.py',
];

export const REQUIRED_PROJECT_SKILL_SLUGS = [
	'brainstorm',
	'specify',
	'clarify-spec',
	'swarm-resume',
	'clarify',
	'discover',
	'consult',
	'pre-phase-briefing',
	'council',
	'deep-dive',
	'deep-research',
	'codebase-review-swarm',
	'swarm-implement',
	'design-docs',
	'swarm-pr-review',
	'swarm',
	'swarm-pr-feedback',
	'swarm-pr-subscribe',
	'swarm-ci-monitor',
	'issue-ingest',
	'swarm-plan',
	'critic-gate',
	'execute',
	'phase-wrap',
	'loop',
	'writing-tests',
	'running-tests',
	'engineering-conventions',
	'commit-pr',
	'worktree-retry-cleanup',
	'skill-edit-validation',
	'merge-queue-readiness',
	'gate-attribution',
	'ci-failure-batching',
	'test-file-split',
	'fork-pr-operations',
	'parallel-work-check',
	'ci-fix-monitor',
	'issue-tracer',
	'orchestrating-subagents',
	'durable-session-state',
	RETROSPECTIVE_SLUG,
];

export const REQUIRED_EVALUATION_FIXTURE_IDS = [
	'mutation-off-by-one',
	'null-substitution',
	'operator-swap',
	'guard-removal',
	'branch-swap',
	'side-effect-deletion',
	'curated-off-by-one',
	'missing-await',
	'swallowed-error',
	'injection-prone-string',
	'missing-auth-check',
	'boundary-error',
];

export const REQUIRED_HELDOUT_RETRIEVAL_FILES = [
	'tests/fixtures/memory-recall-heldout/manifest.json',
	...[
		'bash.sh',
		'c.c',
		'cpp.cpp',
		'csharp.cs',
		'css.css',
		'dart.dart',
		'go.go',
		'ini.ini',
		'java.java',
		'javascript.js',
		'kotlin.kt',
		'php.php',
		'powershell.ps1',
		'python.py',
		'regex.regex',
		'ruby.rb',
		'rust.rs',
		'swift.swift',
		'tsx.tsx',
		'typescript.ts',
	].map((name) => `tests/fixtures/memory-recall-heldout/sources/${name}`),
];

const REQUIRED_PACKAGE_FILES = [
	'dist/index.js',
	'dist/index.d.ts',
	'dist/cli/index.js',
	...RETROSPECTIVE_ASSETS.map((file) => `${RETROSPECTIVE_DIST}/${file}`),
	...REQUIRED_PROJECT_SKILL_SLUGS.filter((slug) => slug !== RETROSPECTIVE_SLUG).map(
		(slug) => `.opencode/skills/${slug}/SKILL.md`,
	),
	...REQUIRED_EVALUATION_FIXTURE_IDS.flatMap((id) => [
		`evaluation-fixtures/tier1/${id}/manifest.json`,
		`evaluation-fixtures/tier1/${id}/instruction.md`,
		`evaluation-fixtures/tier1/${id}/environment/baseline.ts`,
		`evaluation-fixtures/tier1/${id}/environment/defect.ts`,
		`evaluation-fixtures/tier1/${id}/environment/defect.test.ts`,
	]),
	...REQUIRED_HELDOUT_RETRIEVAL_FILES,
	'README.md',
	'LICENSE',
	'package.json',
	'opencode-swarm.schema.json',
];

const FORBIDDEN_PACKAGE_PREFIXES = [
	'.github/',
	'.swarm/',
	'src/',
	'tests/unit/',
	'tests/integration/',
	'tests/smoke/',
	'tests/security/',
	'tests/adversarial/',
	// #2539 review (mu-01): the repro-1873 Node harness bundle must never ship,
	// even if a future edit adds it to package.json#files by mistake.
	'dist-build-test/',
];

// Issue #2475: the native Windows sandbox runner ships in the npm tarball at
// binaries/win32-<arch>/swarm-sandbox-runner.exe — exactly the layout
// findRunnerBinary() in src/sandbox/win32/runner-client.ts discovers. The
// .gitkeep placeholders keep the directories present in dev checkouts; the
// release pipeline replaces them with the compiled binaries.
const SANDBOX_RUNNER_ARCHES = ['x64', 'arm64'];
const MIN_RUNNER_BINARY_BYTES = 500_000;

function sandboxBinaryPath(arch) {
	return `binaries/win32-${arch}/swarm-sandbox-runner.exe`;
}

function sandboxPlaceholderPath(arch) {
	return `binaries/win32-${arch}/.gitkeep`;
}

export function npmInvocation(args) {
	if (process.platform !== 'win32') {
		return { command: 'npm', args };
	}

	const nodeDir = path.dirname(process.execPath);
	const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
	return {
		command: process.execPath,
		args: [npmCli, ...args],
	};
}

function normalizePackagePath(filePath) {
	return String(filePath).replace(/\\/g, '/').replace(/^package\//, '');
}

function runCommand(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd ?? ROOT,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER_BYTES,
		windowsHide: true,
	});

	if (result.error) {
		throw new Error(
			`Command failed before exit: ${command} ${args.join(' ')}\n${result.error.message}`,
			{ cause: result.error },
		);
	}
	if (result.status !== 0) {
		const stdout = (result.stdout ?? '').trim();
		const stderr = (result.stderr ?? '').trim();
		throw new Error(
			[
				`Command failed: ${command} ${args.join(' ')}`,
				`exit code: ${result.status}`,
				stdout ? `stdout:\n${stdout}` : '',
				stderr ? `stderr:\n${stderr}` : '',
			]
				.filter(Boolean)
				.join('\n'),
		);
	}

	return {
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
	};
}

export async function listExpectedGrammarFiles(root = ROOT) {
	const grammarDir = path.join(root, 'src', 'lang', 'grammars');
	const files = await readdir(grammarDir);
	return files
		.filter((file) => file.endsWith('.wasm'))
		.sort()
		.map((file) => `dist/lang/grammars/${file}`);
}

async function listPackageFilesRecursive(
	sourceDir,
	packageDir,
	relativeDir = '',
) {
	const currentSource = path.join(sourceDir, relativeDir);
	const entries = await readdir(currentSource, { withFileTypes: true });
	const files = [];

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;

		const relativeEntry = path.join(relativeDir, entry.name);
		const packagePath = path.posix.join(
			packageDir,
			...relativeEntry.split(path.sep),
		);
		if (entry.isDirectory()) {
			files.push(
				...(await listPackageFilesRecursive(
					sourceDir,
					packageDir,
					relativeEntry,
				)),
			);
			continue;
		}

		if (entry.isFile()) files.push(packagePath);
	}

	return files;
}

export async function listExpectedProjectSkillFiles(root = ROOT) {
	const skillsRoot = path.join(root, '.opencode', 'skills');
	const files = [];

	for (const slug of REQUIRED_PROJECT_SKILL_SLUGS) {
		if (slug === RETROSPECTIVE_SLUG) continue; // Its generated inventory is checked above.
		const skillDir = path.join(skillsRoot, slug);
		files.push(
			...(await listPackageFilesRecursive(
				skillDir,
				path.posix.join('.opencode/skills', slug),
			)),
		);
	}

	return files.sort();
}

// ---------------------------------------------------------------------------
// Homebrew tap staged-install layout (ensure-bundled-workflows-ready).
//
// The out-of-repo tap (salman-homebrew-tap, Formula/opencode-plugin-swarm.rb,
// tap PR #236) installs exactly `dist`, `package.json`, `node_modules`, a
// generated root-level `server.js` v2 shim, and `.opencode` (the static
// bundled workflow assets) into libexec. This simulation is the in-repo
// verification surface for the SHIPPED layout: the complete staged layout
// must yield a working bundled mode (specify materializes — matching the
// installed-Cellar reality the formula's own test pins), while the same
// layout with ONLY `.opencode` removed must trigger the typed readiness
// refusal (the gap-proof leg — the 2026-12-08 incident shape, still
// reachable from pre-fix installs). When the tap layout changes, this
// simulation and its probes must change with it.
// ---------------------------------------------------------------------------
export const HOMEBREW_STAGED_LAYOUT_ENTRIES = [
	'dist',
	'package.json',
	'node_modules',
	'server.js',
	'.opencode',
];

// Must match the shim the tap formula writes into buildpath before installing.
export const HOMEBREW_SERVER_JS_SHIM =
	'export { default } from "./dist/index.js";\nexport * from "./dist/index.js";\n';

/**
 * Recursive directory copy (copyFileSync per file). node:fs cpSync is NOT
 * used: its native fast path behaves inconsistently across Bun versions
 * (EISDIR on plain directory-to-missing-destination copies), and the smoke
 * script must behave identically under node and bun on all three CI
 * platforms.
 */
function copyDirectoryRecursive(sourceDir, destDir) {
	mkdirSync(destDir, { recursive: true });
	for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
		const sourcePath = path.join(sourceDir, entry.name);
		const destPath = path.join(destDir, entry.name);
		if (entry.isDirectory()) {
			copyDirectoryRecursive(sourcePath, destPath);
		} else if (entry.isFile()) {
			mkdirSync(path.dirname(destPath), { recursive: true });
			copyFileSync(sourcePath, destPath);
		}
		// Symlinks and other special entries are skipped: the staged layout
		// is a simulation of installed content, which never contains them.
	}
}

/**
 * Build the simulated tap libexec from an already-unpacked npm package
 * directory (the `package/` folder of an extracted tarball) and a
 * node_modules source directory (the same package.json's installed
 * dependency tree, so no second package-manager pass is needed). Copies the
 * five shipped entries: dist, package.json, node_modules, the server.js
 * shim, and .opencode (tap PR #236 — without it a staged install can only
 * materialize the generated retrospective skill, the 2026-12-08 incident).
 * Returns the staged libexec path.
 */
export function buildHomebrewStagedLayoutFromExtracted({
	packageDir,
	nodeModulesSource,
	stagedDir,
}) {
	const libexec = path.join(stagedDir, 'libexec');
	mkdirSync(libexec, { recursive: true });
	copyDirectoryRecursive(
		path.join(packageDir, 'dist'),
		path.join(libexec, 'dist'),
	);
	copyFileSync(
		path.join(packageDir, 'package.json'),
		path.join(libexec, 'package.json'),
	);
	copyDirectoryRecursive(nodeModulesSource, path.join(libexec, 'node_modules'));
	writeFileSync(path.join(libexec, 'server.js'), HOMEBREW_SERVER_JS_SHIM);
	copyDirectoryRecursive(
		path.join(packageDir, '.opencode'),
		path.join(libexec, '.opencode'),
	);
	return libexec;
}

/**
 * Simulate the tap's staged libexec from the packed tarball: extract the
 * tarball, keep only dist + package.json + .opencode, reuse the tarball
 * install's node_modules (identical package.json ⇒ identical dependency
 * tree), and add the tap's server.js shim. Returns the staged libexec path.
 */
export async function simulateHomebrewStagedLayout(tarball, installDir, stagedDir) {
	const extractDir = path.join(stagedDir, 'extract');
	mkdirSync(extractDir, { recursive: true });
	// GNU tar interprets the drive colon of an absolute Windows archive as a
	// remote host separator. Use a local archive name for both tar implementations.
	const archive = path.resolve(tarball);
	runCommand('tar', ['-xzf', `./${path.basename(archive)}`, '-C', path.resolve(extractDir)], {
		cwd: path.dirname(archive),
	});
	const libexec = buildHomebrewStagedLayoutFromExtracted({
		packageDir: path.join(extractDir, 'package'),
		nodeModulesSource: path.join(installDir, 'node_modules'),
		stagedDir,
	});
	// `npm install <tarball>` leaves the package itself inside its own
	// node_modules; the tap layout has no such self-entry.
	rmSync(path.join(libexec, 'node_modules', 'opencode-swarm'), {
		recursive: true,
		force: true,
	});
	return libexec;
}

export function validatePackageFiles(
	files,
	expectedGrammarFiles,
	expectedProjectSkillFiles,
	options = {},
) {
	const paths = new Set(files.map((file) => normalizePackagePath(file.path ?? file)));
	const sizes = new Map(
		files.map((file) => [
			normalizePackagePath(file.path ?? file),
			typeof file === 'string' ? 0 : (file.size ?? 0),
		]),
	);
	const expectedSkillPaths = new Set(expectedProjectSkillFiles);
	const errors = [];
	const requireSandboxBinaries =
		options.requireSandboxBinaries ??
		process.env.SWARM_PACKAGE_SMOKE_REQUIRE_BINARIES === '1';

	for (const required of REQUIRED_PACKAGE_FILES) {
		if (!paths.has(required)) {
			errors.push(`missing required package file: ${required}`);
		}
	}

	// Sandbox runner binaries (issue #2475): the tarball must always carry the
	// binaries/win32-<arch>/ directories, and in the release path
	// (SWARM_PACKAGE_SMOKE_REQUIRE_BINARIES=1, set by release-and-publish.yml)
	// the compiled runner executables themselves must be present and
	// plausibly sized — a release without them silently drops the native
	// sandbox for every Windows user.
	for (const arch of SANDBOX_RUNNER_ARCHES) {
		const exe = sandboxBinaryPath(arch);
		const placeholder = sandboxPlaceholderPath(arch);
		const hasExe = paths.has(exe);
		if (requireSandboxBinaries) {
			if (!hasExe) {
				errors.push(
					`missing sandbox runner binary: ${exe} (required for release packages — the native Windows sandbox must ship)`,
				);
			} else if ((sizes.get(exe) ?? 0) < MIN_RUNNER_BINARY_BYTES) {
				errors.push(
					`sandbox runner binary is implausibly small (<${MIN_RUNNER_BINARY_BYTES} bytes): ${exe}`,
				);
			}
		} else if (!hasExe && !paths.has(placeholder)) {
			errors.push(
				`missing binaries/win32-${arch}/ package directory (expected swarm-sandbox-runner.exe or the .gitkeep placeholder)`,
			);
		}
	}

	for (const grammar of expectedGrammarFiles) {
		if (!paths.has(grammar)) {
			errors.push(`missing grammar asset: ${grammar}`);
		}
	}

	for (const skillFile of expectedProjectSkillFiles) {
		if (!paths.has(skillFile)) {
			errors.push(`missing bundled skill package file: ${skillFile}`);
		}
	}

	for (const packagePath of paths) {
		for (const prefix of FORBIDDEN_PACKAGE_PREFIXES) {
			if (packagePath.startsWith(prefix)) {
				errors.push(`unexpected source-only package file: ${packagePath}`);
			}
		}

		if (
			packagePath.startsWith('.opencode/skills/') &&
			!expectedSkillPaths.has(packagePath)
		) {
			errors.push(`unexpected bundled skill package file: ${packagePath}`);
		}
	}

	return {
		ok: errors.length === 0,
		errors,
		paths,
	};
}

function parsePackOutput(stdout) {
	// `npm pack --json` may run the `prepare` lifecycle first, which builds and prints
	// progress to stdout when lifecycle scripts are enabled, so the JSON payload can be
	// preceded by build noise. The payload is a single JSON array and the build output
	// contains no brackets, so slice from the first '[' to the last ']' to isolate it —
	// robust whether or not prepare emits noise.
	const start = stdout.indexOf('[');
	const end = stdout.lastIndexOf(']');
	const jsonText = start >= 0 && end > start ? stdout.slice(start, end + 1) : stdout;
	let parsed;
	try {
		parsed = JSON.parse(jsonText);
	} catch (error) {
		throw new Error(
			`Failed to parse npm pack --json output: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	if (!Array.isArray(parsed) || parsed.length !== 1) {
		throw new Error('npm pack --json did not return exactly one package entry');
	}
	return parsed[0];
}

async function main() {
	const packDir = mkdtempSync(path.join(tmpdir(), 'opencode-swarm-pack-'));
	const installDir = mkdtempSync(path.join(tmpdir(), 'opencode-swarm-install-'));

	try {
		const pack = npmInvocation([
			'pack',
			'--json',
			'--pack-destination',
			packDir,
		]);
		const packResult = runCommand(pack.command, pack.args);
		const packEntry = parsePackOutput(packResult.stdout);
		const expectedGrammarFiles = await listExpectedGrammarFiles(ROOT);
		const expectedProjectSkillFiles = await listExpectedProjectSkillFiles(ROOT);
		const validation = validatePackageFiles(
			packEntry.files ?? [],
			expectedGrammarFiles,
			expectedProjectSkillFiles,
		);

		if (!validation.ok) {
			throw new Error(
				`Package file validation failed:\n${validation.errors.join('\n')}`,
			);
		}

		const expectedArchive = 'opencode-swarm-' + packEntry.version + '.tgz';
		if (packEntry.name !== 'opencode-swarm' || packEntry.filename !== expectedArchive || path.basename(expectedArchive) !== expectedArchive) {
			throw new Error('npm pack returned an unexpected artifact identity');
		}
		const tarball = path.resolve(packDir, packEntry.filename);
		const verifiedDir = process.env.SWARM_PACKAGE_SMOKE_VERIFIED_DIR;
		const artifact = {
			schemaVersion: 1,
			name: packEntry.name,
			version: packEntry.version,
			tag: 'latest',
			filename: packEntry.filename,
			integrity: packEntry.integrity,
		};
		if (verifiedDir) {
			if (!path.isAbsolute(verifiedDir) || process.env.SWARM_PACKAGE_SMOKE_RELEASE_TAG !== 'v' + artifact.version) {
				throw new Error('The verified artifact directory or expected release tag is invalid');
			}
			await verifyPackageArchive({ ...artifact, path: tarball });
		}
		writeFileSync(
			path.join(installDir, 'package.json'),
			JSON.stringify({ type: 'module', private: true }, null, 2),
		);

		const install = npmInvocation([
			'install',
			'--ignore-scripts',
			'--no-audit',
			'--no-fund',
			tarball,
		]);
		runCommand(install.command, install.args, { cwd: installDir });
	if (process.env.SWARM_PACKAGE_SMOKE_PROBE_WIN_X64 === '1') {
		if (process.platform !== 'win32' || process.arch !== 'x64') {
			throw new Error('The packed x64 runner probe requires native Windows x64');
		}
		const executable = 'binaries/win32-x64/swarm-sandbox-runner.exe';
		const packageRoot = path.join(installDir, 'node_modules', 'opencode-swarm');
		const distDir = path.dirname(path.join(packageRoot, 'dist', 'index.js'));
		const candidate = path.resolve(distDir, '..', executable);
		const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
		const expected = hash(path.join(ROOT, executable));
		if (!(packEntry.files ?? []).some((entry) => entry.path === executable) ||
			!existsSync(path.join(distDir, 'index.js')) || hash(candidate) !== expected) {
			throw new Error('The npm tarball did not ship the exact staged Windows runner and bundle');
		}
		const probe = JSON.parse(runCommand(candidate, ['--probe'], { cwd: packageRoot }).stdout);
		if (probe.protocol_schema_version !== 1 || probe.arch !== 'x86_64' ||
			typeof probe.runner_version !== 'string' || probe.runner_version.length === 0) {
			throw new Error('The shipped Windows runner did not satisfy the probe contract');
		}
		console.log(JSON.stringify({ packedRunner: executable, sha256: expected, probe }));
	}

		// Exercise the installed tarball's real plugin-init path, not the source
		// checkout. The package must materialize plugin-owned skills under the
		// collision-safe private runtime root while leaving a repository-owned
		// skill with the same slug byte-for-byte unchanged.
		writeFileSync(
			path.join(installDir, 'materialization-probe.mjs'),
			[
				"import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
				"import path from 'node:path';",
				"import plugin, { loadTier1EvaluationTasks } from 'opencode-swarm';",
				"const projectDir = path.join(process.cwd(), 'probe-project');",
				"const nativePlan = path.join(projectDir, '.opencode', 'skills', 'swarm-plan', 'SKILL.md');",
				"const bundledRoot = path.join(projectDir, '.swarm', 'bundled-skills');",
				"const privatePlan = path.join(bundledRoot, 'swarm-plan', 'SKILL.md');",
				"const privateAsset = path.join(bundledRoot, 'codebase-review-swarm', 'assets', 'jsonl-schemas.md');",
				"const privateParallelWork = path.join(bundledRoot, 'parallel-work-check', 'SKILL.md');",
				"const privateCiFix = path.join(bundledRoot, 'ci-fix-monitor', 'SKILL.md');",
				// Installed-layout pin (ensure-bundled-workflows-ready): EVERY
				// bundled workflow must be readable in the private runtime
				// tree after plugin init, not just a sample of them.
				`const staticSlugs = ${JSON.stringify(REQUIRED_PROJECT_SKILL_SLUGS.filter((slug) => slug !== RETROSPECTIVE_SLUG))};`,
				"const inventoryReady = () => staticSlugs.every((slug) => existsSync(path.join(bundledRoot, slug, 'SKILL.md'))) && retrospectiveReady();",
				"const packageRoot = path.join(process.cwd(), 'node_modules', 'opencode-swarm');",
				"const packagedPlan = path.join(packageRoot, '.opencode', 'skills', 'swarm-plan', 'SKILL.md');",
				`const retrospectiveSrc = path.join(packageRoot, ${JSON.stringify(RETROSPECTIVE_DIST)});`,
				`const retrospectiveDest = path.join(projectDir, '.swarm', 'bundled-skills', ${JSON.stringify(RETROSPECTIVE_SLUG)});`,
				`const retrospectiveFiles = ${JSON.stringify(RETROSPECTIVE_ASSETS)};`,
				"const retrospectiveReady = () => retrospectiveFiles.every((file) => existsSync(path.join(retrospectiveDest, file)));",
				"const heldoutManifest = path.join(packageRoot, 'tests', 'fixtures', 'memory-recall-heldout', 'manifest.json');",
				"const evaluationTasks = await loadTier1EvaluationTasks(packageRoot);",
				"if (evaluationTasks.length !== 12) throw new Error('packed Tier-1 evaluation fixtures did not resolve');",
				"const heldout = JSON.parse(readFileSync(heldoutManifest, 'utf8'));",
				"if (heldout.split !== 'heldout' || heldout.cases?.length !== 20) throw new Error('packed held-out retrieval corpus did not resolve');",
				"const sentinel = '---\\nname: swarm-plan\\naudience: ragappv3\\ndescription: repository-owned sentinel\\n---\\n';",
				"mkdirSync(path.dirname(nativePlan), { recursive: true });",
				"writeFileSync(nativePlan, sentinel);",
				"const ctx = {",
				"  directory: projectDir,",
				"  project: { id: 'package-smoke', root: projectDir },",
				"  worktree: { directory: projectDir },",
				"  client: { app: {}, config: { get: async () => ({}) } },",
				"  experimental_workspace: { register() {} },",
				"  get serverUrl() { return new URL('http://localhost:4096'); },",
				"  $: undefined,",
				"};",
				"await plugin.server(ctx, {});",
				"const deadline = Date.now() + 10_000;",
				"while (!inventoryReady() && Date.now() < deadline) {",
				"  await new Promise((resolve) => setTimeout(resolve, 25));",
				"}",
				"const missingSlugs = staticSlugs.filter((slug) => !existsSync(path.join(bundledRoot, slug, 'SKILL.md')));",
				"if (missingSlugs.length !== 0) throw new Error('installed package did not materialize the complete bundled workflow inventory: ' + missingSlugs.join(', '));",
				"if (readFileSync(nativePlan, 'utf8') !== sentinel) throw new Error('repository-owned native skill was overwritten');",
				"if (!existsSync(privatePlan)) throw new Error('private bundled plan skill was not materialized');",
				"if (!readFileSync(privatePlan).equals(readFileSync(packagedPlan))) throw new Error('private bundled plan differs from packed source');",
				"if (!existsSync(privateAsset)) throw new Error('nested bundled skill asset was not materialized');",
				"if (!existsSync(privateParallelWork)) throw new Error('parallel-work-check dependency was not materialized');",
				"if (!existsSync(privateCiFix)) throw new Error('ci-fix-monitor dependency was not materialized');",
				"for (const file of retrospectiveFiles) {",
				"  if (!readFileSync(path.join(retrospectiveDest, file)).equals(readFileSync(path.join(retrospectiveSrc, file)))) {",
				"    throw new Error('materialized retrospective asset differs from packed source: ' + file);",
				"  }",
				"}",
				"console.log('installed package private skill materialization OK');",
				"process.exit(0);",
			].join('\n'),
		);
		runCommand(process.execPath, ['materialization-probe.mjs'], {
			cwd: installDir,
		});

		// Installed mode-entry leg (ensure-bundled-workflows-ready task 2.2):
		// exercise the REAL packaged entry points — the standalone CLI
		// `run specify` in an isolated project outside the clone (including
		// re-entry after only the runtime material is removed), the v1 host
		// manifest (server() within the repro-704 400 ms startup budget, with
		// the architect prompt's DISCOVER/PLAN workflow references compared
		// against the actual file state), and the v2 host registration
		// (setup()) within the same budget.
		writeFileSync(
			path.join(installDir, 'mode-entry-probe.mjs'),
			[
				"import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';",
				"import { homedir, tmpdir } from 'node:os';",
				"import path from 'node:path';",
				"import { spawnSync } from 'node:child_process';",
				"import { pathToFileURL } from 'node:url';",
				"// Isolated HOME (repro-704 pattern): the probe must exercise",
				"// repository defaults, not the invoking user's global OpenCode",
				"// config, which can start persistent workers/watchers and turn",
				"// a successful init assertion into a hung harness.",
				"const originalHome = process.env.HOME;",
				"const originalUserProfile = process.env.USERPROFILE;",
				"const originalXdg = process.env.XDG_CONFIG_HOME;",
				"const isolatedHome = mkdtempSync(path.join(tmpdir(), 'opencode-swarm-mode-entry-home-'));",
				"mkdirSync(path.join(isolatedHome, '.config'), { recursive: true });",
				"process.env.HOME = isolatedHome;",
				"process.env.USERPROFILE = isolatedHome;",
				"process.env.XDG_CONFIG_HOME = path.join(isolatedHome, '.config');",
				"process.once('exit', () => {",
				"\tif (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;",
				"\tif (originalUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalUserProfile;",
				"\tif (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = originalXdg;",
				"\trmSync(isolatedHome, { recursive: true, force: true });",
				"});",
				"const cwd = process.cwd();",
				"const installedPkg = path.join(cwd, 'node_modules', 'opencode-swarm');",
				"const cli = path.join(installedPkg, 'dist', 'cli', 'index.js');",
				"if (!existsSync(cli)) throw new Error('installed CLI not found at ' + cli);",
				"const projectDir = path.join(cwd, 'mode-entry-project');",
				"mkdirSync(projectDir, { recursive: true });",
				"const destSpecify = path.join(projectDir, '.swarm', 'bundled-skills', 'specify', 'SKILL.md');",
				"const sourceSpecify = path.join(installedPkg, '.opencode', 'skills', 'specify', 'SKILL.md');",
				"// The CLI bundle targets Bun (shebang #!/usr/bin/env bun), so it",
				"// must be launched with bun — the smoke process itself runs on Node.",
				"const runCli = (args) => spawnSync('bun', [cli, 'run'].concat(args), {",
				"\tcwd: projectDir,",
				"\tencoding: 'utf8',",
				"\ttimeout: 60_000,",
				"\tmaxBuffer: 10 * 1024 * 1024,",
				"});",
				"// Leg 1: standalone `run specify` from the installed package.",
				"const first = runCli(['specify', 'Bundled workflow readiness']);",
				"if (first.status !== 0) throw new Error('installed run specify exited ' + first.status + ': ' + ((first.stderr || '') + (first.stdout || '')));",
				"if (!first.stdout.includes('[MODE: SPECIFY] Bundled workflow readiness')) throw new Error('run specify did not emit the MODE signal: ' + first.stdout);",
				"if (!existsSync(destSpecify)) throw new Error('installed run specify did not materialize specify/SKILL.md');",
				"if (!readFileSync(destSpecify).equals(readFileSync(sourceSpecify))) throw new Error('materialized specify SKILL.md differs from the installed package source');",
				"// Leg 2: re-entry after removing ONLY the specify runtime material",
				"// (the workflow must be restored without trusting stale state).",
				"rmSync(path.dirname(destSpecify), { recursive: true, force: true });",
				"if (existsSync(destSpecify)) throw new Error('fixture deletion did not remove specify');",
				"const second = runCli(['specify', 'Bundled workflow readiness']);",
				"if (second.status !== 0) throw new Error('run specify after removal exited ' + second.status + ': ' + ((second.stderr || '') + (second.stdout || '')));",
				"if (!second.stdout.includes('[MODE: SPECIFY] Bundled workflow readiness')) throw new Error('run specify after removal did not emit the MODE signal: ' + second.stdout);",
				"if (!existsSync(destSpecify)) throw new Error('run specify after removal did not restore specify/SKILL.md');",
				"if (!readFileSync(destSpecify).equals(readFileSync(sourceSpecify))) throw new Error('restored specify SKILL.md differs from the installed package source');",
				"// Leg 3: v1 host manifest within the repro-704 startup budget; the",
				"// architect prompt's mode-transition workflow references (DISCOVER,",
				"// PLAN, and the rest) must all be readable on disk afterwards.",
				"const timingProject = path.join(cwd, 'mode-entry-timing-project');",
				"mkdirSync(timingProject, { recursive: true });",
				"const mod = await import(pathToFileURL(path.join(installedPkg, 'dist', 'index.js')).href);",
				"const plugin = mod.default;",
				"if (!plugin || typeof plugin.server !== 'function') throw new Error('installed layout: bad v1 plugin shape');",
				"const ctx = {",
				"\tdirectory: timingProject,",
				"\tproject: { id: 'mode-entry-smoke', root: timingProject },",
				"\tworktree: { directory: timingProject },",
				"\tclient: { app: {}, config: { get: async () => ({}) } },",
				"\texperimental_workspace: { register() {} },",
				"\tget serverUrl() { return new URL('http://localhost:4096'); },",
				"\t$: undefined,",
				"};",
				"const STARTUP_DEADLINE_MS = 400; // repro-704 T1 deadline",
				"const start = Date.now();",
				"const manifest = await plugin.server(ctx, {});",
				"const elapsedMs = Date.now() - start;",
				"if (elapsedMs > STARTUP_DEADLINE_MS) throw new Error('installed v1 server() resolved in ' + elapsedMs + 'ms > ' + STARTUP_DEADLINE_MS + 'ms startup budget');",
				"const architectEntry = Object.values(manifest.agent ?? {}).find((a) => typeof (a && a.prompt) === 'string' && a.prompt.includes('MODE: DISCOVER'));",
				"if (!architectEntry) throw new Error('installed v1 manifest: no architect agent carrying the MODE: DISCOVER transition');",
				"const references = [...new Set((architectEntry.prompt.match(/file:\\.swarm\\/bundled-skills\\/[a-z0-9-]+\\/SKILL\\.md/g) ?? []).map((ref) => ref.slice('file:.swarm/bundled-skills/'.length, -'/SKILL.md'.length)))];",
				"if (!references.includes('discover') || !references.includes('swarm-plan')) throw new Error('architect prompt lost its DISCOVER/PLAN workflow references: ' + references.join(', '));",
				"const bundledRoot = path.join(timingProject, '.swarm', 'bundled-skills');",
				"const deadline = Date.now() + 10_000;",
				"while (Date.now() < deadline && !references.every((slug) => existsSync(path.join(bundledRoot, slug, 'SKILL.md')))) {",
				"\tawait new Promise((resolve) => setTimeout(resolve, 25));",
				"}",
				"const missing = references.filter((slug) => !existsSync(path.join(bundledRoot, slug, 'SKILL.md')));",
				"if (missing.length !== 0) throw new Error('installed layout: architect prompt references workflows missing from disk: ' + missing.join(', '));",
				"// Leg 4: v2 host registration within the same budget.",
				"const v2Project = path.join(cwd, 'mode-entry-v2-project');",
				"mkdirSync(v2Project, { recursive: true });",
				"const v2Start = Date.now();",
				"const dispose = await plugin.setup({ location: { directory: v2Project }, app: { version: '2.0.0' } });",
				"const v2ElapsedMs = Date.now() - v2Start;",
				"if (v2ElapsedMs > STARTUP_DEADLINE_MS) throw new Error('installed v2 setup() resolved in ' + v2ElapsedMs + 'ms > ' + STARTUP_DEADLINE_MS + 'ms startup budget');",
				"try { if (typeof dispose === 'function') await dispose(); } catch (err) { console.log('v2 dispose failed (non-fatal): ' + ((err && err.message) || err)); }",
				"console.log('installed mode entry OK: specify signal + restore; v1 manifest ' + elapsedMs + 'ms; ' + references.length + ' referenced workflows all on disk; v2 setup ' + v2ElapsedMs + 'ms');",
				"process.exit(0);",
			].join('\n'),
		);
		runCommand(process.execPath, ['mode-entry-probe.mjs'], {
			cwd: installDir,
		});

		// Homebrew staged-layout leg (ensure-bundled-workflows-ready):
		// simulate the SHIPPED tap libexec layout (dist, package.json,
		// node_modules, server.js, .opencode — tap PR #236) from the packed
		// tarball. The complete staged layout must yield a working bundled
		// mode (specify materializes — matching the installed-Cellar reality
		// the formula's test pins). This is the in-repo mirror of the tap
		// formula (a separate repo); when the tap layout changes, this
		// simulation and its probes must change with it.
		const stagedDir = mkdtempSync(path.join(tmpdir(), 'opencode-swarm-staged-'));
		try {
			const stagedRoot = await simulateHomebrewStagedLayout(
				tarball,
				installDir,
				stagedDir,
			);
			const stagedTopLevel = (
				await readdir(stagedRoot, { withFileTypes: true })
			)
				.map((entry) => entry.name)
				.sort();
			if (
				JSON.stringify(stagedTopLevel) !==
				JSON.stringify([...HOMEBREW_STAGED_LAYOUT_ENTRIES].sort())
			) {
				throw new Error(
					`staged layout simulation produced ${stagedTopLevel.join(', ')}; expected exactly ${HOMEBREW_STAGED_LAYOUT_ENTRIES.join(', ')}`,
				);
			}
			// The shipped tap layout installs .opencode/ — the formula's own
			// test pins libexec/".opencode/skills/specify/SKILL.md", so the
			// simulation must ship it (byte-for-byte from the packed tarball).
			const stagedSpecify = path.join(
				stagedRoot,
				'.opencode',
				'skills',
				'specify',
				'SKILL.md',
			);
			if (!existsSync(stagedSpecify)) {
				throw new Error(
					'simulated Homebrew staged layout does not ship .opencode/skills/specify/SKILL.md (shipped layout: tap PR #236)',
				);
			}

			writeFileSync(
				path.join(stagedDir, 'staged-layout-probe.mjs'),
				[
					"import { existsSync, mkdirSync, readFileSync } from 'node:fs';",
					"import path from 'node:path';",
					"import { pathToFileURL } from 'node:url';",
					"const staged = path.resolve(process.cwd(), 'libexec');",
					"const projectDir = path.resolve(process.cwd(), 'staged-project');",
					// A real user project always exists; a missing directory makes
					// the project-root decision fail closed (no state writes).
					"mkdirSync(projectDir, { recursive: true });",
					"const mod = await import(pathToFileURL(path.join(staged, 'dist', 'index.js')).href);",
					"const plugin = mod.default;",
					"if (!plugin || typeof plugin.server !== 'function') throw new Error('staged layout: bad plugin shape');",
					"const ctx = {",
					"  directory: projectDir,",
					"  project: { id: 'staged-smoke', root: projectDir },",
					"  worktree: { directory: projectDir },",
					"  client: { app: {}, config: { get: async () => ({}) } },",
					"  experimental_workspace: { register() {} },",
					"  get serverUrl() { return new URL('http://localhost:4096'); },",
					"  $: undefined,",
					"};",
					"await plugin.server(ctx, {});",
					"const bundledRoot = path.join(projectDir, '.swarm', 'bundled-skills');",
					`const retrospectiveDest = path.join(bundledRoot, ${JSON.stringify(RETROSPECTIVE_SLUG)});`,
					`const retrospectiveFiles = ${JSON.stringify(RETROSPECTIVE_ASSETS)};`,
					"const generatedReady = () => retrospectiveFiles.every((file) => existsSync(path.join(retrospectiveDest, file)));",
					"const deadline = Date.now() + 10_000;",
					"while (!generatedReady() && Date.now() < deadline) {",
					"  await new Promise((resolve) => setTimeout(resolve, 25));",
					"}",
					"if (!generatedReady()) throw new Error('staged layout: generated retrospective skill did not materialize from dist');",
					// The shipped-layout assertion: the COMPLETE staged layout
					// (tap PR #236 ships .opencode/) yields a working bundled
					// mode — specify materializes from the staged .opencode
					// source, matching the installed-Cellar reality the
					// formula's test pins (libexec/.opencode/skills/specify/
					// SKILL.md).
					"const specifyDest = path.join(bundledRoot, 'specify', 'SKILL.md');",
					"const specifyDeadline = Date.now() + 10_000;",
					"while (!existsSync(specifyDest) && Date.now() < specifyDeadline) {",
					"  await new Promise((resolve) => setTimeout(resolve, 25));",
					"}",
					"if (!existsSync(specifyDest)) throw new Error('shipped staged layout did not materialize specify (working bundled mode)');",
					"const specifySrc = path.join(staged, '.opencode', 'skills', 'specify', 'SKILL.md');",
					"if (!readFileSync(specifyDest).equals(readFileSync(specifySrc))) throw new Error('staged specify SKILL.md differs from the staged .opencode source');",
					`const retrospectiveSrc = path.join(staged, ${JSON.stringify(RETROSPECTIVE_DIST)});`,
					"for (const file of retrospectiveFiles) {",
					"  if (!readFileSync(path.join(retrospectiveDest, file)).equals(readFileSync(path.join(retrospectiveSrc, file)))) {",
					"    throw new Error('staged layout: materialized retrospective asset differs from staged dist source: ' + file);",
					"  }",
					"}",
					"console.log('homebrew staged layout probe OK: shipped layout pins a working bundled mode (specify materialized from staged .opencode)');",
				].join('\n'),
			);
			runCommand(process.execPath, ['staged-layout-probe.mjs'], {
				cwd: stagedDir,
			});

			// Gap-proof leg: the SAME shipped staged layout with ONLY
			// .opencode removed (the 2026-12-08 incident shape — still
			// reachable from pre-fix tap installs). The mode command below
			// must refuse with a typed, actionable error.
			rmSync(path.join(stagedRoot, '.opencode'), {
				recursive: true,
				force: true,
			});
			if (existsSync(path.join(stagedRoot, '.opencode'))) {
				throw new Error(
					'gap-proof setup: could not remove .opencode from the staged layout',
				);
			}

			// Staged mode-entry leg (ensure-bundled-workflows-ready task 2.2):
			// the same packaged entry points from an INCOMPLETE source — the
			// shipped staged layout with ONLY .opencode removed (the real
			// gap). The mode command must refuse with a typed, actionable
			// error (exit 1, no unusable [MODE: ...] signal, no destination
			// writes), unrelated commands stay available, and host
			// registration (v1 server() / v2 setup()) stays fail-open within
			// the repro-704 startup budget.
			writeFileSync(
				path.join(stagedDir, 'staged-mode-entry-probe.mjs'),
				[
					"import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';",
					"import { tmpdir } from 'node:os';",
					"import path from 'node:path';",
					"import { spawnSync } from 'node:child_process';",
					"import { pathToFileURL } from 'node:url';",
					"// Isolated HOME (repro-704 pattern) — see the installed",
					"// mode-entry probe for the rationale.",
					"const originalHome = process.env.HOME;",
					"const originalUserProfile = process.env.USERPROFILE;",
					"const originalXdg = process.env.XDG_CONFIG_HOME;",
					"const isolatedHome = mkdtempSync(path.join(tmpdir(), 'opencode-swarm-staged-mode-home-'));",
					"mkdirSync(path.join(isolatedHome, '.config'), { recursive: true });",
					"process.env.HOME = isolatedHome;",
					"process.env.USERPROFILE = isolatedHome;",
					"process.env.XDG_CONFIG_HOME = path.join(isolatedHome, '.config');",
					"process.once('exit', () => {",
					"\tif (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;",
					"\tif (originalUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalUserProfile;",
					"\tif (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = originalXdg;",
					"\trmSync(isolatedHome, { recursive: true, force: true });",
					"});",
					"const cwd = process.cwd();",
					"const staged = path.join(cwd, 'libexec');",
					"const cli = path.join(staged, 'dist', 'cli', 'index.js');",
					"if (!existsSync(cli)) throw new Error('staged CLI not found at ' + cli);",
					"const projectDir = path.join(cwd, 'staged-mode-project');",
					"mkdirSync(projectDir, { recursive: true });",
					"// The CLI bundle targets Bun (shebang #!/usr/bin/env bun), so it",
					"// must be launched with bun — the smoke process itself runs on Node.",
					"const runCli = (args) => spawnSync('bun', [cli, 'run'].concat(args), {",
					"\tcwd: projectDir,",
					"\tencoding: 'utf8',",
					"\ttimeout: 60_000,",
					"\tmaxBuffer: 10 * 1024 * 1024,",
					"});",
					"// Leg 1: the incomplete install refuses the mode with a typed,",
					"// actionable error — no unusable [MODE: ...] signal, and no",
					"// destination writes for a workflow it cannot supply.",
					"const refused = runCli(['specify', 'Bundled workflow readiness']);",
					"if (refused.status !== 1) throw new Error('staged run specify should exit 1, exited ' + refused.status + ': ' + ((refused.stderr || '') + (refused.stdout || '')));",
					"if (refused.stdout.includes('[MODE: SPECIFY]')) throw new Error('staged run specify emitted an unusable MODE signal: ' + refused.stdout);",
					"if (!refused.stdout.includes('specify')) throw new Error('staged refusal does not name the workflow: ' + refused.stdout);",
					"if (!/recovery/i.test(refused.stdout)) throw new Error('staged refusal lacks a recovery direction: ' + refused.stdout);",
					"if (existsSync(path.join(projectDir, '.swarm', 'bundled-skills', 'specify'))) throw new Error('staged refusal still wrote a specify workflow');",
					"// Leg 2: unrelated (non-bundled-mode) commands remain available.",
					"const unrelated = runCli(['analyze']);",
					"if (unrelated.status !== 0) throw new Error('staged run analyze should exit 0, exited ' + unrelated.status + ': ' + ((unrelated.stderr || '') + (unrelated.stdout || '')));",
					"if (!unrelated.stdout.startsWith('[MODE: ANALYZE]')) throw new Error('unrelated command output changed: ' + unrelated.stdout);",
					"// Legs 3/4: host registration stays fail-open and bounded from",
					"// an incomplete source (v1 server() and v2 setup(), both",
					"// within the repro-704 400 ms startup budget).",
					"const timingProject = path.join(cwd, 'staged-timing-project');",
					"mkdirSync(timingProject, { recursive: true });",
					"const mod = await import(pathToFileURL(path.join(staged, 'dist', 'index.js')).href);",
					"const plugin = mod.default;",
					"if (!plugin || typeof plugin.server !== 'function') throw new Error('staged layout: bad v1 plugin shape');",
					"const ctx = {",
					"\tdirectory: timingProject,",
					"\tproject: { id: 'staged-mode-smoke', root: timingProject },",
					"\tworktree: { directory: timingProject },",
					"\tclient: { app: {}, config: { get: async () => ({}) } },",
					"\texperimental_workspace: { register() {} },",
					"\tget serverUrl() { return new URL('http://localhost:4096'); },",
					"\t$: undefined,",
					"};",
					"const STARTUP_DEADLINE_MS = 400; // repro-704 T1 deadline",
					"const v1Start = Date.now();",
					"await plugin.server(ctx, {});",
					"const v1ElapsedMs = Date.now() - v1Start;",
					"if (v1ElapsedMs > STARTUP_DEADLINE_MS) throw new Error('staged v1 server() resolved in ' + v1ElapsedMs + 'ms > ' + STARTUP_DEADLINE_MS + 'ms startup budget');",
					"const v2Project = path.join(cwd, 'staged-timing-v2-project');",
					"mkdirSync(v2Project, { recursive: true });",
					"const v2Start = Date.now();",
					"const dispose = await plugin.setup({ location: { directory: v2Project }, app: { version: '2.0.0' } });",
					"const v2ElapsedMs = Date.now() - v2Start;",
					"if (v2ElapsedMs > STARTUP_DEADLINE_MS) throw new Error('staged v2 setup() resolved in ' + v2ElapsedMs + 'ms > ' + STARTUP_DEADLINE_MS + 'ms startup budget');",
					"try { if (typeof dispose === 'function') await dispose(); } catch (err) { console.log('v2 dispose failed (non-fatal): ' + ((err && err.message) || err)); }",
					"console.log('staged mode entry OK: specify refused (exit 1, actionable); analyze available; v1 ' + v1ElapsedMs + 'ms, v2 ' + v2ElapsedMs + 'ms within budget');",
					"process.exit(0);",
				].join('\n'),
			);
			runCommand(process.execPath, ['staged-mode-entry-probe.mjs'], {
				cwd: stagedDir,
			});
		} finally {
			rmSync(stagedDir, { recursive: true, force: true });
		}

		// Exercise the installed guard's handling of the incident from the
		// handle-read-only-awk-field-extraction change, outside the source
		// checkout: the originally denied inline awk extraction must stay
		// BLOCKED with the incident first sentence AND the actionable
		// read-only alternative, while the supported read-only route (a
		// plain read command over the authorised input) is admitted — with
		// the input and the disposable working tree left unchanged.
		// Single source of truth for the probe (see scripts/guard-extraction-probe.mjs):
		// this CI smoke and the standalone host harness write the identical probe
		// source, so the two entry points cannot drift apart.
		writeFileSync(
			path.join(installDir, 'guard-extraction-probe.mjs'),
			GUARD_EXTRACTION_PROBE_SOURCE,
		);
		runCommand(process.execPath, ['guard-extraction-probe.mjs'], {
			cwd: installDir,
		});

		// Execute the supported package-level evaluation API from the extracted
		// tarball. This is a real disposable-git-worktree run and verifies that the
		// immutable promotion decision is persisted, not merely exported by name.
		writeFileSync(
			path.join(installDir, 'evaluation-api-probe.mjs'),
			[
				"import { execFileSync } from 'node:child_process';",
				"import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
				"import path from 'node:path';",
				"import { evaluationV1 } from 'opencode-swarm';",
				"const root = path.join(process.cwd(), 'evaluation-api-project');",
				"mkdirSync(path.join(root, 'fixture'), { recursive: true });",
				"writeFileSync(path.join(root, 'fixture', 'subject.ts'), 'export const value = 1;\\n');",
				"writeFileSync(path.join(root, 'instruction.md'), 'Return a verdict.\\n');",
				"writeFileSync(path.join(root, 'baseline.md'), 'baseline\\n');",
				"writeFileSync(path.join(root, 'candidate.md'), 'candidate\\n');",
				"execFileSync('git', ['init'], { cwd: root, timeout: 30_000, stdio: ['ignore', 'ignore', 'ignore'] });",
				"execFileSync('git', ['add', '.'], { cwd: root, timeout: 30_000, stdio: ['ignore', 'ignore', 'ignore'] });",
				"execFileSync('git', ['-c', 'user.name=Package Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-m', 'fixture'], { cwd: root, timeout: 30_000, stdio: ['ignore', 'ignore', 'ignore'] });",
				"const taskDraft = { v: 1, id: 'package-smoke-task', source: 'curated', split: 'validation', category: 'correctness', protected: true, instructionPath: 'instruction.md', environment: { kind: 'fixture', path: 'fixture' }, scorer: { kind: 'builtin', argv: ['builtin'], timeoutMs: 1000, scoreRange: [0, 1] }, provenance: { origin: 'package-smoke', license: 'MIT' } };",
				"const baselineDraft = { v: 1, id: 'baseline', kind: 'baseline', payloadPath: 'baseline.md', model: 'configured' };",
				"const candidateDraft = { v: 1, id: 'candidate', kind: 'skill', payloadPath: 'candidate.md', model: 'configured' };",
				"const task = { ...taskDraft, contentHash: await evaluationV1.hashTaskInput(root, taskDraft) };",
				"const baseline = { ...baselineDraft, contentHash: await evaluationV1.hashCandidateInput(root, baselineDraft) };",
				"const candidate = { ...candidateDraft, contentHash: await evaluationV1.hashCandidateInput(root, candidateDraft) };",
				"import { channel } from 'node:diagnostics_channel';",
				"const children = channel('child_process');",
				"const gitExits = [];",
				"const executorReached = new Set();",
				"const observe = ({ process: child }) => child.once('close', (code) => {",
				"  const args = child.spawnargs;",
				"  if (args?.[1] !== '-C' || gitExits.length >= 32) return;",
				"  const op = args[3] === 'worktree' ? args[4] : args[3];",
				"  if (['rev-parse', 'status', 'add', 'remove', 'prune', 'list'].includes(op)) gitExits.push([op, code]);",
				"});",
				"children.subscribe(observe);",
				"const result = await evaluationV1.evaluateCandidate({ projectRoot: root, tasks: [task], baseline, candidate, split: 'validation', seed: 'package-smoke', models: ['configured'], budgets: { maxTasks: 1, maxRepetitions: 1, maxConcurrency: 2, maxTaskTimeMs: 10_000, maxRetries: 0, maxOutputBytes: 1024 }, executor: async ({ candidate }) => { executorReached.add(candidate.id); return { status: 'completed', text: '{\\\"v\\\":1,\\\"caught\\\":true}', durationMs: 1, cost: { source: 'reported', usd: 0 } }; } });",
				"children.unsubscribe(observe);",
				"const replay = await evaluationV1.evaluateCandidate({ projectRoot: root, tasks: [task], baseline, candidate, split: 'validation', seed: 'package-smoke', models: ['configured'], budgets: { maxTasks: 1, maxRepetitions: 1, maxConcurrency: 2, maxTaskTimeMs: 10_000, maxRetries: 0, maxOutputBytes: 1024 }, executor: async () => ({ status: 'completed', text: '{\\\"v\\\":1,\\\"caught\\\":true}', durationMs: 1, cost: { source: 'reported', usd: 0 } }) });",
				"if (result.run.status !== 'complete') {",
				"  const members = ['baseline', 'candidate'].map(id => {",
				"    const row = result.run.results.find(item => item.candidateId === id);",
				"    const failureCode = /^[a-f0-9]{32}$/.test(row?.failureCode) ? row.failureCode : undefined;",
				"    return { id, executorReached: executorReached.has(id), outcome: row?.outcome, durationMs: row?.durationMs, failureCode };",
				"  });",
				"  throw new Error(`package evaluation run did not complete: ${JSON.stringify({ status: result.run.status, rootLength: root.length, members, gitExits })}`);",
				"}",
				"if (!result.decision.decisionId) throw new Error('package evaluation decision missing');",
				"if (replay.decision.decidedAt !== result.decision.decidedAt) throw new Error('package evaluation replay was not idempotent');",
				"const decisionPath = path.join(root, '.swarm', 'evolution', 'decisions', `${result.decision.decisionId}.json`);",
				"if (!existsSync(decisionPath)) throw new Error('package evaluation decision was not persisted');",
				"console.log('installed package evaluation API OK');",
			].join('\n'),
		);
		runCommand(process.execPath, ['evaluation-api-probe.mjs'], {
			cwd: installDir,
		});

		runCommand(process.execPath, [
			'--input-type=module',
			'--eval',
			[
				"const mod = await import('opencode-swarm');",
				"if (!mod.default || mod.default.id !== 'opencode-swarm') throw new Error('bad plugin id');",
				"if (typeof mod.default.server !== 'function') throw new Error('missing server function');",
				"console.log('installed package import OK');",
			].join(' '),
		], { cwd: installDir });

		runCommand(process.execPath, [
			'--input-type=module',
			'--eval',
			[
				"try {",
				"  await import('opencode-swarm/cli');",
				"  throw new Error('CLI subpath should not be exported');",
				"} catch (error) {",
				"  if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;",
				"}",
				"console.log('installed package cli subpath not exported OK');",
			].join(' '),
		], { cwd: installDir });

		runCommand('bun', [
			path.join(
				installDir,
				'node_modules',
				'opencode-swarm',
				'dist',
				'cli',
				'index.js',
			),
			'--help',
		], { cwd: installDir });

		if (verifiedDir) {
			const retained = path.join(verifiedDir, artifact.filename);
			copyFileSync(tarball, retained, constants.COPYFILE_EXCL);
			await verifyPackageArchive({ ...artifact, path: retained });
			writeFileSync(path.join(verifiedDir, 'artifact.json'), JSON.stringify(artifact, null, 2) + '\n', { flag: 'wx' });
		}

		console.log(
			`package smoke OK: ${packEntry.filename} (${packEntry.files.length} files)`,
		);
	} finally {
		rmSync(packDir, { recursive: true, force: true });
		rmSync(installDir, { recursive: true, force: true });
	}
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (currentFile === invokedFile) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
