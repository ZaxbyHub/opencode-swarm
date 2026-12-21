import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
// @ts-expect-error - .mjs script exports runtime helpers without declarations.
import {
	buildHomebrewStagedLayoutFromExtracted,
	HOMEBREW_SERVER_JS_SHIM,
	HOMEBREW_STAGED_LAYOUT_ENTRIES,
	REQUIRED_EVALUATION_FIXTURE_IDS,
	REQUIRED_HELDOUT_RETRIEVAL_FILES,
	REQUIRED_PROJECT_SKILL_SLUGS,
	RETROSPECTIVE_ASSETS,
	validatePackageFiles,
} from '../../../scripts/package-smoke.mjs';
import { BUNDLED_PROJECT_SKILLS } from '../../../src/config/bundled-skills.ts';
import { RETROSPECTIVE_EXTRACTOR_FILES } from '../../../src/config/retrospective-assets.ts';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const expectedGrammars = [
	'dist/lang/grammars/tree-sitter.wasm',
	'dist/lang/grammars/tree-sitter-typescript.wasm',
];

const requiredProjectSkillSlugs = [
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
	'session-retrospective',
];

const retrospectiveAssetPaths = [
	'SKILL.md',
	'scripts/retrospective-extract.py',
	'scripts/retrospective_common.py',
	'scripts/retrospective_sources.py',
	'scripts/retrospective_codex.py',
].map((name) => `dist/bundled-skills/session-retrospective/${name}`);

const expectedProjectSkillFiles = [
	...requiredProjectSkillSlugs
		.filter((slug) => slug !== 'session-retrospective')
		.map((slug) => `.opencode/skills/${slug}/SKILL.md`),
	'.opencode/skills/codebase-review-swarm/assets/jsonl-schemas.md',
	'.opencode/skills/codebase-review-swarm/assets/review-report-template.md',
	'.opencode/skills/codebase-review-swarm/references/review-protocol-v8.2.md',
];

const issueTracerScripts = [
	'trace-init.sh',
	'scan-deferred.sh',
	'trace-check.sh',
	'repro-check.sh',
	'generate-recurrence-table.sh',
	'record-round.sh',
].map((name) => `.opencode/skills/issue-tracer/scripts/${name}`);

const baseFiles = [
	'dist/index.js',
	'dist/index.d.ts',
	'dist/cli/index.js',
	...expectedProjectSkillFiles,
	...retrospectiveAssetPaths,
	'README.md',
	'LICENSE',
	'package.json',
	'opencode-swarm.schema.json',
	...expectedGrammars,
	// The dev-tree tarball ships the .gitkeep placeholders for the sandbox
	// runner binary directories (the release pipeline replaces them with the
	// compiled executables — issue #2475).
	'binaries/win32-x64/.gitkeep',
	'binaries/win32-arm64/.gitkeep',
	...REQUIRED_EVALUATION_FIXTURE_IDS.flatMap((id: string) => [
		`evaluation-fixtures/tier1/${id}/manifest.json`,
		`evaluation-fixtures/tier1/${id}/instruction.md`,
		`evaluation-fixtures/tier1/${id}/environment/baseline.ts`,
		`evaluation-fixtures/tier1/${id}/environment/defect.ts`,
		`evaluation-fixtures/tier1/${id}/environment/defect.test.ts`,
	]),
	...REQUIRED_HELDOUT_RETRIEVAL_FILES,
].map((path) => ({ path }));

describe('package-smoke skill-list sync', () => {
	// Regression: the package:smoke gate keeps its own slug allowlist. When a
	// new bundled skill was added to BUNDLED_PROJECT_SKILLS (and package.json
	// files) without updating this script, the packed tarball contained an
	// "unexpected bundled skill package file" and package-check failed in CI.
	// These assertions fail fast at unit time instead.
	test('REQUIRED_PROJECT_SKILL_SLUGS matches BUNDLED_PROJECT_SKILLS exactly', () => {
		expect([...REQUIRED_PROJECT_SKILL_SLUGS].sort()).toEqual(
			[...BUNDLED_PROJECT_SKILLS].sort(),
		);
	});

	test('test fixture slug list matches the script allowlist', () => {
		expect([...requiredProjectSkillSlugs].sort()).toEqual(
			[...REQUIRED_PROJECT_SKILL_SLUGS].sort(),
		);
	});

	test('the smoke inventory matches the generated retrospective inputs', () => {
		expect([...RETROSPECTIVE_ASSETS].sort()).toEqual(
			[
				'SKILL.md',
				...RETROSPECTIVE_EXTRACTOR_FILES.map((name) => `scripts/${name}`),
			].sort(),
		);
	});

	test('reports any missing generated retrospective asset', () => {
		for (const asset of retrospectiveAssetPaths) {
			const result = validatePackageFiles(
				baseFiles.filter(({ path }) => path !== asset),
				expectedGrammars,
				expectedProjectSkillFiles,
			);
			expect(result.errors).toContain(
				`missing required package file: ${asset}`,
			);
		}
	});

	test('includes the issue-tracer runtime scripts in the packed skill tree', async () => {
		const packed = await import('../../../scripts/package-smoke.mjs').then(
			(module) => module.listExpectedProjectSkillFiles(),
		);
		for (const script of issueTracerScripts) expect(packed).toContain(script);
	});
});

describe('package-smoke homebrew staged layout simulation (ensure-bundled-workflows-ready)', () => {
	test('builds exactly the tap libexec layout: dist, package.json, node_modules, server.js, .opencode', () => {
		const dir = canonicalMkdtemp('package-smoke-staged-');
		try {
			// Fake unpacked npm package: the tarball's `package/` folder.
			const packageDir = path.join(dir, 'pkg');
			fs.mkdirSync(path.join(packageDir, 'dist'), { recursive: true });
			fs.writeFileSync(
				path.join(packageDir, 'dist', 'index.js'),
				'export default {};\n',
			);
			fs.writeFileSync(path.join(packageDir, 'package.json'), '{}\n');
			// The unpacked tarball carries the static workflow assets — the
			// shipped tap layout (tap PR #236) installs them into libexec.
			fs.mkdirSync(path.join(packageDir, '.opencode', 'skills', 'specify'), {
				recursive: true,
			});
			fs.writeFileSync(
				path.join(packageDir, '.opencode', 'skills', 'specify', 'SKILL.md'),
				'# specify\n',
			);
			const nodeModulesSource = path.join(dir, 'nm');
			fs.mkdirSync(path.join(nodeModulesSource, 'dep'), { recursive: true });
			fs.writeFileSync(path.join(nodeModulesSource, 'dep', 'index.js'), '');

			const libexec = buildHomebrewStagedLayoutFromExtracted({
				packageDir,
				nodeModulesSource,
				stagedDir: path.join(dir, 'staged'),
			});

			expect(fs.readdirSync(libexec).sort()).toEqual(
				[...HOMEBREW_STAGED_LAYOUT_ENTRIES].sort(),
			);
			// The shipped tap layout installs .opencode/ — the formula's own
			// test pins libexec/".opencode/skills/specify/SKILL.md", so the
			// simulation must carry it byte-for-byte.
			expect(
				fs.readFileSync(
					path.join(libexec, '.opencode', 'skills', 'specify', 'SKILL.md'),
					'utf8',
				),
			).toBe('# specify\n');
			expect(fs.existsSync(path.join(libexec, 'dist', 'index.js'))).toBe(true);
			expect(
				fs.existsSync(path.join(libexec, 'node_modules', 'dep', 'index.js')),
			).toBe(true);
			expect(fs.readFileSync(path.join(libexec, 'server.js'), 'utf8')).toBe(
				HOMEBREW_SERVER_JS_SHIM,
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('staged layout entry list matches the tap formula install set', () => {
		// Formula/opencode-plugin-swarm.rb (tap PR #236): `libexec.install
		// "dist", "package.json", "node_modules", "server.js", ".opencode"`.
		// If the tap layout ever changes, this pin and the staged probe in
		// package:smoke must change with it.
		expect([...HOMEBREW_STAGED_LAYOUT_ENTRIES].sort()).toEqual([
			'.opencode',
			'dist',
			'node_modules',
			'package.json',
			'server.js',
		]);
	});
});

describe('package-smoke generated evaluation probe subprocess safety', () => {
	test('regression P2: every generated Git call is bounded and fully non-interactive', () => {
		// Previous code generated three execFileSync calls with inherited timeout
		// behavior. The outer probe timeout could not guarantee bounded Git children.
		const script = fs.readFileSync(
			path.join(process.cwd(), 'scripts', 'package-smoke.mjs'),
			'utf8',
		);
		const start = script.indexOf(
			"path.join(installDir, 'evaluation-api-probe.mjs')",
		);
		const end = script.indexOf(
			"runCommand(process.execPath, ['evaluation-api-probe.mjs']",
			start,
		);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(start);
		const gitCalls = script
			.slice(start, end)
			.split(/\r?\n/)
			.filter((line) => line.includes("execFileSync('git'"));

		expect(gitCalls).toHaveLength(3);
		for (const call of gitCalls) {
			expect(call).toContain('timeout: 30_000');
			expect(call).toContain("stdio: ['ignore', 'ignore', 'ignore']");
		}
		expect(script.slice(start, end)).toContain('maxTaskTimeMs: 10_000');
		expect(script.slice(start, end)).not.toContain('maxTaskTimeMs: 1000');
	});
});

describe('package-smoke validatePackageFiles', () => {
	test('package export map preserves the root plugin boundary without exporting the Bun-targeted CLI', () => {
		const pkg = JSON.parse(
			fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8'),
		) as {
			exports: Record<string, unknown>;
		};
		expect(pkg.exports['.']).toEqual({
			types: './dist/index.d.ts',
			default: './dist/index.js',
		});
		expect(pkg.exports['./cli']).toBeUndefined();
		expect(pkg.exports['./package.json']).toBe('./package.json');
	});

	test('accepts a package with runtime files, declarations, and grammar assets', () => {
		const result = validatePackageFiles(
			baseFiles,
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(true);
		expect(result.errors).toEqual([]);
	});

	test('rejects a package missing the public type declaration entrypoint', () => {
		const result = validatePackageFiles(
			baseFiles.filter((file) => file.path !== 'dist/index.d.ts'),
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'missing required package file: dist/index.d.ts',
		);
	});

	test('rejects a package missing a bundled architect mode skill', () => {
		const result = validatePackageFiles(
			baseFiles.filter(
				(file) => file.path !== '.opencode/skills/design-docs/SKILL.md',
			),
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'missing required package file: .opencode/skills/design-docs/SKILL.md',
		);
		expect(result.errors).toContain(
			'missing bundled skill package file: .opencode/skills/design-docs/SKILL.md',
		);
	});

	test('rejects a package missing a grammar asset copied from source', () => {
		const result = validatePackageFiles(
			baseFiles.filter(
				(file) =>
					file.path !== 'dist/lang/grammars/tree-sitter-typescript.wasm',
			),
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'missing grammar asset: dist/lang/grammars/tree-sitter-typescript.wasm',
		);
	});

	test('rejects source-only files that should not ship in the npm package', () => {
		const result = validatePackageFiles(
			[...baseFiles, { path: 'src/agents/architect.ts' }],
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'unexpected source-only package file: src/agents/architect.ts',
		);
	});

	test('normalizes npm tar paths that include a package/ prefix', () => {
		const prefixed = baseFiles.map((file) => ({
			path: `package/${file.path}`,
		}));
		const result = validatePackageFiles(
			prefixed,
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(true);
		expect(result.paths.has('dist/index.js')).toBe(true);
	});

	test('regression F-003/F-004: rejects non-bundled skill files in the tarball', () => {
		const result = validatePackageFiles(
			[
				...baseFiles,
				{ path: '.opencode/skills/generated/codebase-review-swarm/SKILL.md' },
			],
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'unexpected bundled skill package file: .opencode/skills/generated/codebase-review-swarm/SKILL.md',
		);
	});

	test('regression F-003/F-004: rejects unallowlisted files inside bundled skill directories', () => {
		const result = validatePackageFiles(
			[
				...baseFiles,
				{ path: '.opencode/skills/design-docs/generated/debug.json' },
			],
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'unexpected bundled skill package file: .opencode/skills/design-docs/generated/debug.json',
		);
	});
});

describe('package-smoke sandbox runner binary contract (#2475)', () => {
	const filesWithoutBinaries = baseFiles.filter(
		(f) => !f.path.startsWith('binaries/'),
	);

	const withBinaries = [
		...filesWithoutBinaries,
		{ path: 'binaries/win32-x64/swarm-sandbox-runner.exe', size: 1_200_000 },
		{ path: 'binaries/win32-arm64/swarm-sandbox-runner.exe', size: 1_100_000 },
	];

	test('default (PR) mode: .gitkeep placeholders satisfy the directory contract', () => {
		const result = validatePackageFiles(
			baseFiles,
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(true);
	});

	test('default (PR) mode: missing binaries directory for either arch fails', () => {
		const result = validatePackageFiles(
			filesWithoutBinaries,
			expectedGrammars,
			expectedProjectSkillFiles,
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'missing binaries/win32-x64/ package directory (expected swarm-sandbox-runner.exe or the .gitkeep placeholder)',
		);
		expect(result.errors).toContain(
			'missing binaries/win32-arm64/ package directory (expected swarm-sandbox-runner.exe or the .gitkeep placeholder)',
		);
	});

	test('require mode: real binaries pass', () => {
		const result = validatePackageFiles(
			withBinaries,
			expectedGrammars,
			expectedProjectSkillFiles,
			{ requireSandboxBinaries: true },
		);

		expect(result.ok).toBe(true);
	});

	test('require mode (release path): placeholders alone fail — a release must ship the runners', () => {
		const result = validatePackageFiles(
			baseFiles,
			expectedGrammars,
			expectedProjectSkillFiles,
			{ requireSandboxBinaries: true },
		);

		expect(result.ok).toBe(false);
		expect(result.errors).toContain(
			'missing sandbox runner binary: binaries/win32-x64/swarm-sandbox-runner.exe (required for release packages — the native Windows sandbox must ship)',
		);
		expect(result.errors).toContain(
			'missing sandbox runner binary: binaries/win32-arm64/swarm-sandbox-runner.exe (required for release packages — the native Windows sandbox must ship)',
		);
	});

	test('require mode: an implausibly small runner exe fails', () => {
		const result = validatePackageFiles(
			[
				...filesWithoutBinaries,
				{ path: 'binaries/win32-x64/swarm-sandbox-runner.exe', size: 42 },
				{
					path: 'binaries/win32-arm64/swarm-sandbox-runner.exe',
					size: 1_100_000,
				},
			],
			expectedGrammars,
			expectedProjectSkillFiles,
			{ requireSandboxBinaries: true },
		);

		expect(result.ok).toBe(false);
		expect(
			result.errors.some((e: string) => e.includes('implausibly small')),
		).toBe(true);
	});
});
