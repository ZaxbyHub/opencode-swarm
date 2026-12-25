import * as fs from 'node:fs';
import * as path from 'node:path';
import type { tool } from '@opencode-ai/plugin';
import { z } from 'zod';
import { resolveLocalNodeTool } from '../build/command-resolution';
import { isCommandAvailable } from '../build/discovery';
import type { NativeTestTarget, TestScope } from '../lang/backend';
import {
	buildMavenTestCommand,
	resolveMavenWrapperCommand,
} from '../lang/backends/java';
import {
	buildGradleTestCommand,
	buildNativeTargetCommand,
	buildPhpVendorCommand,
} from '../lang/default-backend';
import {
	analyzeImpact,
	getImpactCacheStatus,
	type ImpactCacheStatus,
	loadImpactMap,
	loadImpactMapWithStatus,
} from '../test-impact/analyzer.js';
import { MAX_SAFE_TEST_FILES as SHARED_MAX_SAFE_TEST_FILES } from '../test-impact/constants';
import { classifyAndCluster } from '../test-impact/failure-classifier.js';
import {
	detectFlakyTests,
	type FlakyTestEntry,
} from '../test-impact/flaky-detector.js';
import {
	batchAppendTestRuns,
	getAllHistory,
	type TestRunRecord,
} from '../test-impact/history-store.js';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import { bunSpawn } from '../utils/bun-compat';
import {
	containsControlChars,
	containsPathTraversal,
} from '../utils/path-security';
import { isWindowsCommandInterpreterLaunch } from '../utils/windows-batch';
import { createSwarmTool } from './create-tool';
import { resolveWorkingDirectory } from './resolve-working-directory';

// ============ Constants ============
export const MAX_OUTPUT_BYTES = 512_000; // 512KB max output
export const MAX_COMMAND_LENGTH = 500;
export const DEFAULT_TIMEOUT_MS = 60_000; // 60 seconds default
export const MAX_TIMEOUT_MS = 300_000; // 5 minutes max
export const MAX_SAFE_TEST_FILES = SHARED_MAX_SAFE_TEST_FILES; // Maximum resolved test files allowed in interactive session
// Legacy export retained for consumers; graph/impact now bind the resolved test set.
export const MAX_SAFE_SOURCE_FILES = 1;
export const MAX_RAW_FILE_ENTRIES = 512;
export const MAX_FILE_PATH_LENGTH = 4096;
export const MAX_GRAPH_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_MAVEN_MODULE_PROBE_ENTRIES = 100; // one-level nested module scan cap

const DEFAULT_LOAD_IMPACT_MAP = loadImpactMap;

/**
 * Estimate the fan-out (number of unique test files) for given source files
 * by reading the cached impact map without spawning a subprocess.
 * This is a pre-resolution check to prevent session blocking.
 *
 * Completes in <100ms by design — reads only the cached JSON and performs
 * in-memory Set collection.
 */
export async function estimateFanOut(
	sourceFiles: string[],
	cwd: string,
): Promise<{
	estimatedCount: number;
	status: 'advisory' | 'unavailable';
}> {
	try {
		const impactMap = await _internals.loadImpactMap(cwd, {
			skipRebuild: true,
		});
		const uniqueTestFiles = new Set<string>();

		for (const sourceFile of sourceFiles) {
			// Resolve to absolute path matching how the impact map keys are stored
			const resolvedPath = path.resolve(cwd, sourceFile);
			// Impact map keys use forward-slash normalization
			const normalizedPath = resolvedPath.replace(/\\/g, '/');
			const testFiles = impactMap[normalizedPath];
			if (testFiles) {
				for (const testFile of testFiles) {
					const normalized = testFile.replace(/\\/g, '/');
					uniqueTestFiles.add(
						process.platform === 'win32'
							? normalized.toLowerCase()
							: normalized,
					);
				}
			}
		}

		return { estimatedCount: uniqueTestFiles.size, status: 'advisory' };
	} catch {
		// Impact map unavailable or corrupted — fail gracefully
		return { estimatedCount: 0, status: 'unavailable' };
	}
}

// Supported test frameworks
export const SUPPORTED_FRAMEWORKS = [
	'bun',
	'vitest',
	'jest',
	'mocha',
	'pytest',
	'cargo',
	'pester',
	'go-test',
	'maven',
	'gradle',
	'dotnet-test',
	'ctest',
	'swift-test',
	'dart-test',
	'rspec',
	'minitest',
	'pest',
	'phpunit',
	'php-artisan',
] as const;

export type TestFramework = (typeof SUPPORTED_FRAMEWORKS)[number] | 'none';

// ============ Input Types ============
export interface TestRunnerArgs {
	scope?: TestScope;
	files?: string[];
	targets?: string[];
	native_target?: NativeTestTarget;
	coverage?: boolean;
	timeout_ms?: number;
	bail?: boolean;
}

// ============ Response Types ============
export type RegressionOutcome =
	| 'pass' // tests ran and all passed
	| 'skip' // no test files resolved — nothing to run
	| 'no_impacted_tests' // discovery resolved zero tests for the requested sources
	| 'regression' // tests ran and one or more failed
	| 'scope_exceeded' // resolved file count exceeded MAX_SAFE_TEST_FILES
	| 'error'; // unrecoverable tool error

/** Binding cap decision reported on every discovery-scope response. */
export interface CapDecision {
	decision: 'within_cap' | 'cap_exceeded';
	resolved_test_count: number;
	limit: number;
}

export interface TestTotals {
	passed: number;
	failed: number;
	skipped: number;
	total: number;
}

export interface ParsedTestCaseResult {
	testFile: string;
	testName: string;
	result: 'pass' | 'fail' | 'skip';
	durationMs: number;
	errorMessage?: string;
	stackPrefix?: string;
}

const AGGREGATE_TEST_NAME = '(aggregate)';
const VITEST_JSON_OUTPUT_RELATIVE_PATH = '.swarm/cache/test-runner-vitest.json';

export interface TestSuccessResult {
	success: true;
	framework: TestFramework;
	scope: TestScope;
	command: string[];
	timeout_ms: number;
	duration_ms: number;
	totals: TestTotals;
	coveragePercent?: number;
	rawOutput?: string;
	testCases?: ParsedTestCaseResult[];
	message?: string;
	outcome?: RegressionOutcome;
	resolution?: TestResolution;
	resolved_test_files?: string[];
	cap_decision?: CapDecision;
	fallback_reason?: string;
}

export interface TestErrorResult {
	success: false;
	framework: TestFramework;
	scope: TestScope;
	command?: string[];
	timeout_ms?: number;
	duration_ms?: number;
	totals?: TestTotals;
	coveragePercent?: number;
	error: string;
	rawOutput?: string;
	testCases?: ParsedTestCaseResult[];
	message?: string;
	outcome?: RegressionOutcome;
	attempted_scope?: 'graph';
	resolution?: TestResolution;
	resolved_test_files?: string[];
	cap_decision?: CapDecision;
	fallback_reason?: string;
}

export type TestResult = TestSuccessResult | TestErrorResult;

export interface TestResolution {
	requestedScope: TestScope;
	effectiveScope: TestScope;
	sourceFiles: string[];
	/**
	 * Normalized test files. Execute decisions are always capped at `cap`;
	 * scope-exceeded decisions may retain one `cap + 1` sentinel for evidence.
	 */
	resolvedFiles: string[];
	cap: number;
	decision: 'execute' | 'scope_exceeded' | 'skip';
	/** Structured fan-out estimate; the scalar fields below are compatibility aliases. */
	estimate: { count: number; status: 'advisory' | 'unavailable' | 'not_run' };
	/** Backward-compatible aliases for consumers that predate the structured estimate. */
	estimateCount: number;
	estimateStatus: 'advisory' | 'unavailable' | 'not_run';
	cacheStatus?: ImpactCacheStatus;
	fallbackReason: string | null;
	evaluable: boolean;
}

function normalizeSelectionFiles(
	files: string[],
	workingDir: string,
): string[] {
	const seen = new Set<string>();
	const normalized: string[] = [];
	for (const file of files) {
		const absolute = path.resolve(workingDir, file);
		const relative = path.relative(workingDir, absolute);
		const output = (path.isAbsolute(relative) ? absolute : relative).replace(
			/\\/g,
			'/',
		);
		const key = process.platform === 'win32' ? output.toLowerCase() : output;
		if (!seen.has(key)) {
			seen.add(key);
			normalized.push(output);
		}
	}
	return normalized;
}

function makeResolution(
	requestedScope: TestScope,
	effectiveScope: TestScope,
	sourceFiles: string[],
	resolvedFiles: string[],
	decision: TestResolution['decision'],
	workingDir: string,
	options?: {
		estimate?: {
			estimatedCount: number;
			status: 'advisory' | 'unavailable' | 'not_run';
		};
		cacheStatus?: ImpactCacheStatus;
		fallbackReason?: string | null;
	},
): TestResolution {
	const estimateCount = options?.estimate?.estimatedCount ?? 0;
	const estimateStatus = options?.estimate?.status ?? 'not_run';
	const fallbackReason =
		options?.fallbackReason ??
		(options?.cacheStatus?.startsWith('rebuilt_')
			? `impact cache rebuild completed (${options.cacheStatus}) before resolution`
			: null);
	return {
		requestedScope,
		effectiveScope,
		sourceFiles: normalizeSelectionFiles(sourceFiles, workingDir).slice(
			0,
			MAX_SAFE_TEST_FILES + 1,
		),
		// Keep one overflow sentinel for bounded diagnostics; execute decisions are
		// guaranteed to have at most `cap` files by the pre-run guard.
		resolvedFiles: normalizeSelectionFiles(resolvedFiles, workingDir).slice(
			0,
			MAX_SAFE_TEST_FILES + 1,
		),
		cap: MAX_SAFE_TEST_FILES,
		decision,
		estimate: { count: estimateCount, status: estimateStatus },
		// Preserve the original scalar fields for older callers while exposing the
		// structured estimate to newer consumers.
		estimateCount: estimateCount,
		estimateStatus,
		...(options?.cacheStatus && { cacheStatus: options.cacheStatus }),
		fallbackReason,
		evaluable: decision === 'execute',
	};
}

function resolutionFields(
	resolution: TestResolution,
): Pick<
	TestSuccessResult,
	'resolved_test_files' | 'cap_decision' | 'fallback_reason'
> {
	return {
		resolved_test_files: resolution.resolvedFiles,
		cap_decision: {
			decision:
				resolution.decision === 'scope_exceeded'
					? 'cap_exceeded'
					: 'within_cap',
			resolved_test_count: resolution.resolvedFiles.length,
			limit: resolution.cap,
		},
		...(resolution.fallbackReason
			? { fallback_reason: resolution.fallbackReason }
			: {}),
	};
}

function cacheStatusAfterRebuild(
	before: ImpactCacheStatus,
	after: ImpactCacheStatus,
): ImpactCacheStatus {
	const normalize = (status: ImpactCacheStatus): ImpactCacheStatus =>
		status.endsWith('_unverified')
			? (status.slice(0, -'_unverified'.length) as ImpactCacheStatus)
			: status;
	const beforeState = normalize(before);
	const afterState = normalize(after);
	if (afterState === 'fresh') {
		if (
			beforeState === 'missing' ||
			beforeState === 'corrupt' ||
			beforeState === 'legacy' ||
			beforeState === 'stale'
		)
			return `rebuilt_${beforeState}` as ImpactCacheStatus;
	}
	// A mocked/legacy loader can return a map without materializing the cache.
	// Preserve that observable status while avoiding another full verification scan.
	return afterState === beforeState ? afterState : after;
}

async function loadImpactMapForImpactScope(
	workingDir: string,
): Promise<{ map: Record<string, string[]>; status: ImpactCacheStatus }> {
	// Existing tests and extensions may replace the legacy seam. Keep that seam
	// working, but production uses the status-aware single-inspection path below.
	if (_internals.loadImpactMap !== DEFAULT_LOAD_IMPACT_MAP) {
		const before = getImpactCacheStatus(workingDir, { verify: false }).status;
		const map = await _internals.loadImpactMap(workingDir);
		const after = getImpactCacheStatus(workingDir, { verify: false }).status;
		return { map, status: cacheStatusAfterRebuild(before, after) };
	}
	return _internals.loadImpactMapWithStatus(workingDir);
}

/**
 * Normalize raw cache statuses defensively for advisory evidence. The
 * production `verify: false` path emits unverified statuses, while DI and
 * legacy seams may still provide raw statuses that need the same treatment.
 */
function cacheStatusForAdvisory(status: ImpactCacheStatus): ImpactCacheStatus {
	if (status === 'missing') return 'missing_unverified';
	if (status === 'corrupt') return 'corrupt_unverified';
	if (status === 'legacy') return 'legacy_unverified';
	return status;
}

// ============ Validation ============

function isAbsolutePath(str: string): boolean {
	// Unix absolute path
	if (str.startsWith('/')) return true;

	// Windows drive letter (C:\, D:/, etc.)
	if (/^[a-zA-Z]:[/\\]/.test(str)) return true;

	// Windows UNC path
	if (/^\\\\/.test(str)) return true;

	// Windows device path (\\.\)
	if (/^\\\\\.\\/.test(str)) return true;

	return false;
}

// PowerShell metacharacters that could enable command injection
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security validation pattern
const POWERSHELL_METACHARACTERS = /[|;&`$(){}[\]<>"'#*?\x00-\x1f]/;

function containsPowerShellMetacharacters(str: string): boolean {
	return POWERSHELL_METACHARACTERS.test(str);
}

// Shell metacharacters that enable command injection via subprocess argv.
// Intentionally more permissive than POWERSHELL_METACHARACTERS: allows regex
// chars (*, ?, |, [], .) that frameworks use as native test-name filters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security validation pattern
const SHELL_METACHARACTERS = /[;&`$(){}<>"'\x00-\x1f]/;

function containsShellMetacharacters(str: string): boolean {
	return SHELL_METACHARACTERS.test(str);
}

function validateArgs(args: unknown): args is TestRunnerArgs {
	if (typeof args !== 'object' || args === null) return false;
	const obj = args as Record<string, unknown>;

	// Validate scope
	if (obj.scope !== undefined) {
		if (
			obj.scope !== 'all' &&
			obj.scope !== 'convention' &&
			obj.scope !== 'graph' &&
			obj.scope !== 'impact' &&
			obj.scope !== 'target'
		) {
			return false;
		}
	}

	if (obj.native_target !== undefined) {
		if (typeof obj.native_target !== 'object' || obj.native_target === null)
			return false;
		const target = obj.native_target as Record<string, unknown>;
		if (target.framework !== 'go-test' && target.framework !== 'ctest')
			return false;
		if (typeof target.name !== 'string' || typeof target.path !== 'string')
			return false;
		if (target.name.length === 0 || target.name.length > 256) return false;
		if (target.path.length === 0 || target.path.length > 1024) return false;
		if (containsControlChars(target.name) || containsControlChars(target.path))
			return false;
		if (
			target.framework === 'go-test' &&
			target.name.split('/').some((p) => !p)
		)
			return false;
		if (isAbsolutePath(target.path) || containsPathTraversal(target.path))
			return false;
	}
	if (obj.scope === 'target') {
		if (obj.native_target === undefined) return false;
		if (Array.isArray(obj.files) && obj.files.length > 0) return false;
		if (obj.coverage === true || obj.bail === true) return false;
	} else if (obj.native_target !== undefined) {
		return false;
	}

	// Validate files
	if (obj.files !== undefined) {
		if (!Array.isArray(obj.files)) return false;
		if (obj.files.length > MAX_RAW_FILE_ENTRIES) return false;
		for (const f of obj.files) {
			if (typeof f !== 'string') return false;
			if (f.length === 0 || f.length > MAX_FILE_PATH_LENGTH) return false;
			// Reject absolute paths
			if (isAbsolutePath(f)) return false;
			// Check for path traversal attempts (including encoded)
			if (containsPathTraversal(f)) return false;
			// Check for control characters (including LF/CR)
			if (containsControlChars(f)) return false;
			// Check for PowerShell metacharacters that could enable injection
			if (containsPowerShellMetacharacters(f)) return false;
		}
	}

	// Validate targets
	if (obj.targets !== undefined) {
		if (!Array.isArray(obj.targets)) return false;
		for (const t of obj.targets) {
			if (typeof t !== 'string') return false;
			if (t.length === 0) return false;
			if (isAbsolutePath(t)) return false;
			if (containsPathTraversal(t)) return false;
			if (containsControlChars(t)) return false;
			if (containsShellMetacharacters(t)) return false;
		}
	}

	// Validate coverage
	if (obj.coverage !== undefined) {
		if (typeof obj.coverage !== 'boolean') return false;
	}

	// Validate bail
	if (obj.bail !== undefined) {
		if (typeof obj.bail !== 'boolean') return false;
	}

	// Validate timeout
	if (obj.timeout_ms !== undefined) {
		if (typeof obj.timeout_ms !== 'number') return false;
		if (obj.timeout_ms < 0 || obj.timeout_ms > MAX_TIMEOUT_MS) return false;
	}

	return true;
}

function validateNativeTargetInput(
	target: NativeTestTarget,
): string | undefined {
	if (target.framework !== 'go-test' && target.framework !== 'ctest') {
		return 'Native target framework must be "go-test" or "ctest"';
	}
	if (
		typeof target.name !== 'string' ||
		target.name.length === 0 ||
		target.name.length > 256
	) {
		return 'Native target name must be a non-empty string up to 256 characters';
	}
	if (
		typeof target.path !== 'string' ||
		target.path.length === 0 ||
		target.path.length > 1024
	) {
		return 'Native target path must be a non-empty string up to 1024 characters';
	}
	if (containsControlChars(target.name) || containsControlChars(target.path)) {
		return 'Native target values must not contain control characters';
	}
	if (
		target.framework === 'go-test' &&
		target.name.split('/').some((p) => !p)
	) {
		return 'Go native target name must not contain empty slash-separated segments';
	}
	if (isAbsolutePath(target.path)) {
		return 'Native target path must be workspace-relative, not absolute';
	}
	if (containsPathTraversal(target.path)) {
		return 'Native target path escapes project root';
	}
	return undefined;
}

function resolveNativeTarget(
	target: NativeTestTarget,
	workingDir: string,
):
	| {
			success: true;
			target: NativeTestTarget;
			executionDirectory: string;
			historyPath: string;
	  }
	| { success: false; error: string } {
	let rootReal: string;
	let targetReal: string;
	try {
		rootReal = fs.realpathSync(workingDir);
		targetReal = fs.realpathSync(path.resolve(rootReal, target.path));
		if (!fs.statSync(targetReal).isDirectory()) {
			return {
				success: false,
				error: 'Native target path must be a directory',
			};
		}
	} catch {
		return { success: false, error: 'Native target path does not exist' };
	}
	const relative = path.relative(rootReal, targetReal);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		return { success: false, error: 'Native target path escapes project root' };
	}
	if (
		!_internals.isCommandAvailable(
			target.framework === 'go-test' ? 'go' : 'ctest',
		)
	) {
		return {
			success: false,
			error: `Native target framework "${target.framework}" is unavailable`,
		};
	}
	let executionDirectory = rootReal;
	let commandRelative = relative;
	if (target.framework === 'go-test') {
		const hasRootWorkspace = fs.existsSync(path.join(rootReal, 'go.work'));
		let moduleRoot: string | undefined;
		for (let current = targetReal; ; current = path.dirname(current)) {
			if (fs.existsSync(path.join(current, 'go.mod'))) {
				moduleRoot = current;
				break;
			}
			if (current === rootReal) break;
			const parent = path.dirname(current);
			if (
				parent === current ||
				path.relative(rootReal, parent).startsWith('..')
			)
				break;
		}
		if (!hasRootWorkspace && !moduleRoot) {
			return {
				success: false,
				error:
					'Go native target requires an enclosing go.mod or go.work at the project root',
			};
		}
		if (!hasRootWorkspace && moduleRoot) {
			executionDirectory = moduleRoot;
			commandRelative = path.relative(moduleRoot, targetReal);
		}
	} else if (!fs.existsSync(path.join(targetReal, 'CMakeCache.txt'))) {
		return {
			success: false,
			error:
				'CTest native target requires CMakeCache.txt in the target directory',
		};
	}
	return {
		success: true,
		target: {
			...target,
			path:
				commandRelative.length === 0
					? '.'
					: commandRelative.replace(/\\/g, '/'),
		},
		executionDirectory,
		historyPath: relative.length === 0 ? '.' : relative.replace(/\\/g, '/'),
	};
}

// ============ Framework Detection ============
function hasPackageJsonDependency(
	deps: Record<string, string>,
	...patterns: string[]
): boolean {
	for (const pattern of patterns) {
		if (deps[pattern]) return true;
	}
	return false;
}

function hasDevDependency(
	devDeps: Record<string, string> | undefined,
	...patterns: string[]
): boolean {
	if (!devDeps) return false;
	return hasPackageJsonDependency(devDeps, ...patterns);
}

// ============ Additional Test Framework Detectors ============

/** Detect Go test runner (go test ./...) */
function detectGoTest(cwd: string): boolean {
	// check: go.mod exists AND go binary on PATH
	return (
		_internals.existsSync(path.join(cwd, 'go.mod')) &&
		_internals.isCommandAvailable('go')
	);
}

/** Detect Java/Maven test runner (mvn test) */
function detectJavaMaven(cwd: string): boolean {
	// check: pom.xml exists AND mvn binary on PATH
	return (
		_internals.existsSync(path.join(cwd, 'pom.xml')) &&
		_internals.isCommandAvailable('mvn')
	);
}

/** Detect Java/Gradle or Kotlin/Gradle test runner (gradlew test) */
function detectGradle(cwd: string): boolean {
	// check: build.gradle or build.gradle.kts exists AND (gradlew script OR gradle binary)
	const hasBuildFile =
		_internals.existsSync(path.join(cwd, 'build.gradle')) ||
		_internals.existsSync(path.join(cwd, 'build.gradle.kts'));
	const hasGradlew =
		_internals.existsSync(path.join(cwd, 'gradlew')) ||
		_internals.existsSync(path.join(cwd, 'gradlew.bat'));
	return (
		hasBuildFile && (hasGradlew || _internals.isCommandAvailable('gradle'))
	);
}

/** Detect C#/.NET test runner (dotnet test) */
function detectDotnetTest(cwd: string): boolean {
	// check: any .csproj file exists AND dotnet binary on PATH
	try {
		const files = _internals.readdirSync(cwd);
		const hasCsproj = files.some((f) => f.endsWith('.csproj'));
		return hasCsproj && _internals.isCommandAvailable('dotnet');
	} catch {
		return false;
	}
}

/** Detect C/C++ CTest runner */
function detectCTest(cwd: string): boolean {
	// ctest works from build directory; accept both source and build directories
	const hasSource = _internals.existsSync(path.join(cwd, 'CMakeLists.txt'));
	const hasBuildCache =
		_internals.existsSync(path.join(cwd, 'CMakeCache.txt')) ||
		_internals.existsSync(path.join(cwd, 'build', 'CMakeCache.txt'));
	return (hasSource || hasBuildCache) && _internals.isCommandAvailable('ctest');
}

/** Detect Swift test runner (swift test) */
function detectSwiftTest(cwd: string): boolean {
	// check: Package.swift exists AND swift binary on PATH
	return (
		_internals.existsSync(path.join(cwd, 'Package.swift')) &&
		_internals.isCommandAvailable('swift')
	);
}

/** Detect Dart/Flutter test runner (dart test or flutter test) */
function detectDartTest(cwd: string): boolean {
	// check: pubspec.yaml exists AND (dart or flutter binary on PATH)
	return (
		_internals.existsSync(path.join(cwd, 'pubspec.yaml')) &&
		(_internals.isCommandAvailable('dart') ||
			_internals.isCommandAvailable('flutter'))
	);
}

/** Detect Ruby/RSpec test runner */
function detectRSpec(cwd: string): boolean {
	// Require .rspec file OR (Gemfile + spec/ dir) for Ruby specificity
	const hasRSpecFile = _internals.existsSync(path.join(cwd, '.rspec'));
	const hasGemfile = _internals.existsSync(path.join(cwd, 'Gemfile'));
	const hasSpecDir = _internals.existsSync(path.join(cwd, 'spec'));
	const hasRSpec = hasRSpecFile || (hasGemfile && hasSpecDir);
	return (
		hasRSpec &&
		(_internals.isCommandAvailable('bundle') ||
			_internals.isCommandAvailable('rspec'))
	);
}

/** Detect Ruby/Minitest test runner */
function detectMinitest(cwd: string): boolean {
	// Require test/ dir + Ruby-specific markers (Gemfile or Rakefile)
	return (
		_internals.existsSync(path.join(cwd, 'test')) &&
		(_internals.existsSync(path.join(cwd, 'Gemfile')) ||
			_internals.existsSync(path.join(cwd, 'Rakefile'))) &&
		_internals.isCommandAvailable('ruby')
	);
}

/**
 * Phase 3 dispatch path: detect the test framework via the
 * `LanguageBackend` registry from `src/lang/dispatch.ts`. Currently
 * opt-in via `SWARM_LANG_BACKEND=dispatch`; default remains the legacy
 * `detectTestFramework` switch below. A future Phase 3b will flip the
 * default and the env var becomes `SWARM_LANG_BACKEND=legacy` for
 * one-release rollback.
 *
 * Maps `TestFrameworkSelection.name` (which mirrors the names in each
 * profile's `test.frameworks[*].name`) back to the legacy `TestFramework`
 * union string this function exists to produce. Names not in the
 * union (e.g. PHP's "Pest"/"PHPUnit") collapse to `'none'`, preserving
 * pre-Phase-3 behavior for languages whose tests the legacy path
 * couldn't detect either.
 */
export const DISPATCH_FRAMEWORK_MAP: Record<string, TestFramework> = {
	// Identity mappings — profile framework names unified with the union
	// (DD-C026). The remaining non-identity entries are genuine aliases where
	// several profile names collapse to one union framework.
	bun: 'bun',
	vitest: 'vitest',
	jest: 'jest',
	mocha: 'mocha',
	pytest: 'pytest',
	cargo: 'cargo',
	pester: 'pester',
	'go-test': 'go-test',
	maven: 'maven',
	gradle: 'gradle',
	'dotnet-test': 'dotnet-test',
	ctest: 'ctest',
	'swift-test': 'swift-test',
	'dart-test': 'dart-test',
	rspec: 'rspec',
	minitest: 'minitest',
	pest: 'pest',
	phpunit: 'phpunit',
	'php-artisan': 'php-artisan',
	// Genuine aliases (many profile names → one union framework).
	'bun:test': 'bun',
	'xcodebuild-test': 'swift-test',
	'flutter test': 'dart-test',
	'dart test': 'dart-test',
	Pest: 'pest',
	PHPUnit: 'phpunit',
};

export async function detectTestFrameworkViaDispatch(
	cwd: string,
): Promise<TestFramework> {
	try {
		// Lazy-load dispatch to keep the legacy code path import-graph small.
		const { pickBackend } = await import('../lang/dispatch');
		const backend = await pickBackend(cwd);
		if (!backend?.selectTestFramework) return 'none';
		const sel = await backend.selectTestFramework(cwd);
		if (!sel) return 'none';
		return DISPATCH_FRAMEWORK_MAP[sel.name] ?? 'none';
	} catch {
		// Defensive: dispatch failures must never break the test runner. Fall
		// through to 'none' so the caller surfaces "no test framework
		// detected" with the existing message.
		return 'none';
	}
}

/**
 * Build a test command via the LanguageBackend dispatch path. Reverse-maps
 * the union TestFramework string back to the profile name and asks the
 * matching backend to produce a command. Falls back to the legacy switch
 * (via `defaultBuildTestCommand` import) when no backend is registered or
 * the backend has no `buildTestCommand` hook.
 *
 * Returns null on framework=`none` or when dispatch fails — callers (the
 * test-runner) then surface "no test command available".
 */
export async function buildTestCommandViaDispatch(
	framework: TestFramework,
	scope: TestScope,
	files: string[],
	coverage: boolean,
	baseDir: string,
	bail: boolean,
	targets?: string[],
	nativeTarget?: NativeTestTarget,
): Promise<string[] | null> {
	if (framework === 'none') return null;
	try {
		const { pickBackend } = await import('../lang/dispatch');
		const backend = await pickBackend(baseDir);
		if (backend?.buildTestCommand) {
			const cmd = backend.buildTestCommand(framework, files, baseDir, {
				scope,
				coverage,
				bail,
				targets,
				nativeTarget,
			});
			if (cmd) return cmd;
		}
		// No backend or hook → fall back to the registry-driven default with
		// a synthesized profile lookup. Importing the default directly avoids
		// the legacy-switch ping-pong: backend.buildTestCommand IS the legacy
		// switch logic when the dispatch returns the default backend.
		return null;
	} catch {
		return null;
	}
}

/**
 * Parse test output via the LanguageBackend dispatch path. Calls
 * `backend.parseTestOutput` for the directory's resolved backend and
 * returns the legacy-shaped `{ totals, coveragePercent? }` for the
 * test-runner. Returns null when dispatch fails.
 */
export async function parseTestOutputViaDispatch(
	framework: TestFramework,
	output: string,
	baseDir: string,
): Promise<{ totals: TestTotals; coveragePercent?: number } | null> {
	if (framework === 'none') return null;
	try {
		const { pickBackend } = await import('../lang/dispatch');
		const backend = await pickBackend(baseDir);
		if (!backend?.parseTestOutput) return null;
		const summary = backend.parseTestOutput(framework, output, '', 0);
		const passed = summary.passed ?? 0;
		const failed = summary.failed ?? 0;
		const skipped = summary.skipped ?? 0;
		const total = summary.total ?? passed + failed + skipped;
		const result: { totals: TestTotals; coveragePercent?: number } = {
			totals: { passed, failed, skipped, total },
		};
		if (summary.coveragePercent !== undefined) {
			result.coveragePercent = summary.coveragePercent;
		}
		return result;
	} catch {
		return null;
	}
}

/**
 * True when a `path.relative(root, x)` result points outside `root`. Matches
 * only a real `..` path SEGMENT, so an in-root entry whose name merely starts
 * with `..` (e.g. `..foo/`) is not misclassified as an escape.
 */
function relativeEscapesRoot(relative: string): boolean {
	return (
		relative === '..' ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	);
}

/** Marker files that identify a Maven module directory. */
const MAVEN_BUILD_FILES: string[] = ['pom.xml'];
/** Marker files that identify a Gradle module directory (Groovy + Kotlin DSL). */
const GRADLE_BUILD_FILES: string[] = ['build.gradle', 'build.gradle.kts'];

/**
 * Resolve the nearest Maven module directory under `root`.
 *
 * When `files` is provided, each file is resolved against `root`, paths
 * outside `root` are dropped, and the directory containing each remaining file
 * is walked upward toward `root` until a `pom.xml` is found. The first match
 * wins (files are tried in the given order; later files are consulted only
 * when an earlier one resolves to no module).
 *
 * When `files` is absent/empty, the immediate entries of `root` are probed one
 * level deep for a `pom.xml`: hidden entries (any name starting with `.`) and
 * `node_modules` are skipped, the remaining entries are sorted by name and at
 * most {@link MAX_MAVEN_MODULE_PROBE_ENTRIES} of them are inspected.
 *
 * Containment is checked on canonical paths: a candidate module directory is
 * accepted only when its realpath stays inside the realpath of `root`, so a
 * symlink or junction that leads outside the project is skipped (the walk /
 * probe continues with the next candidate). If `root` itself cannot be
 * realpath'd, no module is resolved (fail closed). The returned path is the
 * LEXICAL module path under `root`.
 *
 * Known limitations:
 * - Multi-module reactor: nearest `pom.xml` wins. A child module that depends
 *   on sibling reactor modules may require the aggregator pom (out of scope).
 * - `scope:'target'` native execution remains rooted at the project root; this
 *   resolver does not change native target handling.
 */
export function resolveMavenModuleDir(
	root: string,
	files?: string[],
): string | null {
	return resolveModuleDirByMarkers(root, files, MAVEN_BUILD_FILES);
}

/**
 * Shared walk-up / one-level-probe resolver behind the Maven and Gradle
 * module resolvers (issue #3072): identical containment, fail-closed, and
 * bounded-probe rules — only the marker files differ. See
 * {@link resolveMavenModuleDir} for the full contract.
 */
function resolveModuleDirByMarkers(
	root: string,
	files: string[] | undefined,
	markerNames: string[],
): string | null {
	const hasMarker = (dir: string): boolean =>
		markerNames.some((marker) => _internals.existsSync(path.join(dir, marker)));
	const resolvedRoot = path.resolve(root);

	// Canonical root, computed once on first use; null = root not resolvable.
	let rootReal: string | null | undefined;
	const isContainedModuleDir = (dir: string): boolean => {
		if (rootReal === undefined) {
			try {
				rootReal = _internals.realpathSync(resolvedRoot);
			} catch {
				rootReal = null;
			}
		}
		if (rootReal === null) return false;
		let dirReal: string;
		try {
			dirReal = _internals.realpathSync(dir);
		} catch {
			return false;
		}
		return !relativeEscapesRoot(path.relative(rootReal, dirReal));
	};

	if (files && files.length > 0) {
		for (const file of files) {
			const resolvedFile = path.resolve(resolvedRoot, file);
			const relativeToRoot = path.relative(resolvedRoot, resolvedFile);
			if (relativeEscapesRoot(relativeToRoot)) {
				continue;
			}

			let current = path.dirname(resolvedFile);
			while (true) {
				if (hasMarker(current) && isContainedModuleDir(current)) {
					return current;
				}
				if (current === resolvedRoot) break;
				const parent = path.dirname(current);
				if (parent === current) break;
				if (relativeEscapesRoot(path.relative(resolvedRoot, parent))) {
					break;
				}
				current = parent;
			}
		}
		return null;
	}

	// File-less probe: one level deep, bounded, sorted for deterministic ties.
	let entries: string[];
	try {
		entries = _internals.readdirSync(resolvedRoot);
	} catch {
		return null;
	}

	entries.sort((a, b) => a.localeCompare(b));
	let inspected = 0;
	for (const entry of entries) {
		// Hidden entries (.git, .idea, .github, ...) and node_modules are never
		// build modules; skip them BEFORE the cap so they cannot exhaust it.
		if (entry.startsWith('.') || entry === 'node_modules') continue;
		if (inspected >= MAX_MAVEN_MODULE_PROBE_ENTRIES) break;
		inspected++;
		const candidate = path.join(resolvedRoot, entry);
		if (hasMarker(candidate) && isContainedModuleDir(candidate)) {
			return candidate;
		}
	}
	return null;
}

/**
 * Nested module directory for `root`, or null when `root` itself holds any of
 * `markerNames`. A root-level build manifest keeps precedence: detection and
 * execution both stay at the project root, so the nested fallback must never
 * apply there.
 */
function resolveNestedModuleDir(
	root: string,
	files: string[] | undefined,
	markerNames: string[],
): string | null {
	if (
		markerNames.some((marker) => _internals.existsSync(path.join(root, marker)))
	) {
		return null;
	}
	return resolveModuleDirByMarkers(root, files, markerNames);
}

/**
 * Nested Maven module directory for `root` ({@link MAVEN_BUILD_FILES}).
 * Shared by `detectTestFramework`'s nested Maven fallback and the
 * test_runner cwd override so the two cannot diverge.
 */
function resolveNestedMavenModuleDir(
	root: string,
	files?: string[],
): string | null {
	return resolveNestedModuleDir(root, files, MAVEN_BUILD_FILES);
}

/**
 * Nested Gradle module directory for `root` ({@link GRADLE_BUILD_FILES}) —
 * the Gradle dual of resolveNestedMavenModuleDir (issue #3072). Shared by
 * detectTestFramework's nested Gradle fallback and the test_runner cwd
 * override so the two cannot diverge.
 */
function resolveNestedGradleModuleDir(
	root: string,
	files?: string[],
): string | null {
	return resolveNestedModuleDir(root, files, GRADLE_BUILD_FILES);
}

export async function detectTestFramework(
	cwd: string,
	files?: string[],
): Promise<TestFramework> {
	const baseDir = cwd;
	// Check for package.json to detect JS/TS frameworks
	try {
		const packageJsonPath = path.join(baseDir, 'package.json');
		if (_internals.existsSync(packageJsonPath)) {
			const content = _internals.readFileSync(packageJsonPath, 'utf-8');
			const pkg = JSON.parse(content) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
				scripts?: Record<string, string>;
			};

			const _deps = pkg.dependencies || {};
			const devDeps = pkg.devDependencies || {};
			const scripts = pkg.scripts || {};

			// Check scripts first (most reliable)
			if (scripts.test?.includes('vitest')) return 'vitest';
			if (scripts.test?.includes('jest')) return 'jest';
			if (scripts.test?.includes('mocha')) return 'mocha';
			if (scripts.test?.includes('bun test')) return 'bun';

			// Check dependencies
			if (hasDevDependency(devDeps, 'vitest', '@vitest/ui')) return 'vitest';
			if (hasDevDependency(devDeps, 'jest', '@types/jest')) return 'jest';
			if (hasDevDependency(devDeps, 'mocha', '@types/mocha')) return 'mocha';

			// Check for bun.lockb or bun.lock
			if (
				_internals.existsSync(path.join(baseDir, 'bun.lockb')) ||
				_internals.existsSync(path.join(baseDir, 'bun.lock'))
			) {
				// Check if bun test is in scripts
				if (scripts.test?.includes('bun')) return 'bun';
			}
		}
	} catch {
		// Ignore errors, continue to other checks
	}

	// Check for Python test frameworks (pytest)
	try {
		const pyprojectTomlPath = path.join(baseDir, 'pyproject.toml');
		const setupCfgPath = path.join(baseDir, 'setup.cfg');
		const requirementsTxtPath = path.join(baseDir, 'requirements.txt');

		if (_internals.existsSync(pyprojectTomlPath)) {
			const content = _internals.readFileSync(pyprojectTomlPath, 'utf-8');
			if (content.includes('[tool.pytest')) return 'pytest';
			if (content.includes('pytest')) return 'pytest';
		}

		if (_internals.existsSync(setupCfgPath)) {
			const content = _internals.readFileSync(setupCfgPath, 'utf-8');
			if (content.includes('[pytest]')) return 'pytest';
		}

		if (_internals.existsSync(requirementsTxtPath)) {
			const content = _internals.readFileSync(requirementsTxtPath, 'utf-8');
			if (content.includes('pytest')) return 'pytest';
		}
	} catch {
		// Ignore errors
	}

	// Check for Cargo/Rust (Cargo.toml)
	try {
		const cargoTomlPath = path.join(baseDir, 'Cargo.toml');
		if (_internals.existsSync(cargoTomlPath)) {
			const content = _internals.readFileSync(cargoTomlPath, 'utf-8');
			if (content.includes('[dev-dependencies]')) {
				// Check for common test dependencies
				if (
					content.includes('tokio') ||
					content.includes('mockall') ||
					content.includes('pretty_assertions')
				) {
					return 'cargo';
				}
			}
		}
	} catch {
		// Ignore errors
	}

	// Check for PowerShell/Pester (pester.ps1, pester.config.ps1)
	try {
		const pesterConfigPath = path.join(baseDir, 'pester.config.ps1');
		const pesterConfigJsonPath = path.join(baseDir, 'pester.config.ps1.json');
		const pesterPs1Path = path.join(baseDir, 'tests.ps1');

		if (
			_internals.existsSync(pesterConfigPath) ||
			_internals.existsSync(pesterConfigJsonPath) ||
			_internals.existsSync(pesterPs1Path)
		) {
			return 'pester';
		}
	} catch {
		// Ignore errors
	}

	// Profile-driven detection for additional languages (soft warning on missing binary)
	const phpFramework = detectPhpTest(baseDir);
	if (phpFramework) return phpFramework;
	if (detectGoTest(baseDir)) return 'go-test';
	if (detectJavaMaven(baseDir)) return 'maven';
	if (detectGradle(baseDir)) return 'gradle';
	if (detectDotnetTest(baseDir)) return 'dotnet-test';
	if (detectCTest(baseDir)) return 'ctest';
	if (detectSwiftTest(baseDir)) return 'swift-test';
	if (detectDartTest(baseDir)) return 'dart-test';
	if (detectRSpec(baseDir)) return 'rspec';
	if (detectMinitest(baseDir)) return 'minitest';

	// Last-resort nested Maven fallback: only after every root-level detector
	// has returned no match, and never when the root itself has a pom.xml (the
	// root keeps precedence; execution would stay at the root, where only a
	// root-level `mvn` could run). This covers projects where the Maven module
	// lives in a nested directory (e.g. backend/pom.xml or
	// services/backend/pom.xml) and `mvn` is on PATH or a RUNNABLE wrapper
	// exists in that module directory — the same wrapper predicate the command
	// builder uses, so detection never accepts a wrapper that would not launch.
	const mavenModuleDir = resolveNestedMavenModuleDir(baseDir, files);
	if (
		mavenModuleDir &&
		(_internals.isCommandAvailable('mvn') ||
			resolveMavenWrapperCommand(mavenModuleDir, ['test']) !== null)
	) {
		return 'maven';
	}

	// Last-resort nested Gradle fallback (#3072): same shape as the Maven
	// fallback above — only after every root-level detector has failed and
	// never when the root itself has a Gradle build file (root keeps
	// precedence). Accepts a nested module (e.g. backend/build.gradle) when a
	// launcher exists there: `gradle` on PATH or a gradlew/gradlew.bat file,
	// the same predicate detectGradle uses at the root and the same one
	// buildGradleTestCommand launches from the module cwd.
	const gradleModuleDir = resolveNestedGradleModuleDir(baseDir, files);
	if (
		gradleModuleDir &&
		(_internals.isCommandAvailable('gradle') ||
			_internals.existsSync(path.join(gradleModuleDir, 'gradlew')) ||
			_internals.existsSync(path.join(gradleModuleDir, 'gradlew.bat')))
	) {
		return 'gradle';
	}

	return 'none';
}

function detectPhpTest(cwd: string): TestFramework | null {
	if (
		_internals.existsSync(path.join(cwd, 'artisan')) &&
		_internals.existsSync(path.join(cwd, 'composer.json'))
	) {
		return 'php-artisan';
	}
	if (_internals.existsSync(path.join(cwd, 'Pest.php'))) return 'pest';
	if (
		_internals.existsSync(path.join(cwd, 'phpunit.xml')) ||
		_internals.existsSync(path.join(cwd, 'phpunit.xml.dist'))
	) {
		return 'phpunit';
	}
	return null;
}

// ============ Test File Mapping (Convention Scope) ============
const _TEST_PATTERNS = [
	// Common test file patterns
	{ test: '.spec.', source: '.' },
	{ test: '.test.', source: '.' },
	{ test: '/__tests__/', source: '/' },
	{ test: '/tests/', source: '/' },
	{ test: '/test/', source: '/' },
	// Language-specific patterns
	{ test: '_test.go', source: '.go' }, // Go test files
];

// Compound test extensions that need special handling
const COMPOUND_TEST_EXTENSIONS = [
	'.test.ts',
	'.test.tsx',
	'.test.js',
	'.test.jsx',
	'.tests.ps1',
	'.spec.ts',
	'.spec.tsx',
	'.spec.js',
	'.spec.jsx',
	'.test.ps1',
	'.spec.ps1',
];

const TEST_DIRECTORY_NAMES = ['__tests__', 'tests', 'test', 'spec'] as const;

function isTestDirectoryPath(normalizedPath: string): boolean {
	return normalizedPath
		.split('/')
		.some((segment) =>
			TEST_DIRECTORY_NAMES.includes(
				segment as (typeof TEST_DIRECTORY_NAMES)[number],
			),
		);
}

function resolveWorkspacePath(file: string, workingDir: string): string {
	return path.isAbsolute(file)
		? path.resolve(file)
		: path.resolve(workingDir, file);
}

function toWorkspaceOutputPath(
	absolutePath: string,
	workingDir: string,
	preferRelative: boolean,
): string {
	if (!preferRelative) return absolutePath;
	return path.relative(workingDir, absolutePath);
}

function dedupePush(target: string[], value: string): void {
	if (!target.includes(value)) {
		target.push(value);
	}
}

function buildLanguageSpecificTestNames(
	nameWithoutExt: string,
	ext: string,
): string[] {
	switch (ext) {
		case '.go':
			return [`${nameWithoutExt}_test.go`];
		case '.py':
			return [`test_${nameWithoutExt}.py`, `${nameWithoutExt}_test.py`];
		case '.rb':
			return [`${nameWithoutExt}_spec.rb`];
		case '.java':
			return [
				`${nameWithoutExt}Test.java`,
				`${nameWithoutExt}Tests.java`,
				`Test${nameWithoutExt}.java`,
				`${nameWithoutExt}IT.java`,
			];
		case '.cs':
			return [`${nameWithoutExt}Test.cs`, `${nameWithoutExt}Tests.cs`];
		case '.kt':
			return [
				`${nameWithoutExt}Test.kt`,
				`${nameWithoutExt}Tests.kt`,
				`Test${nameWithoutExt}.kt`,
			];
		case '.php':
			return [
				`${nameWithoutExt}Test.php`,
				`${nameWithoutExt}Tests.php`,
				`Test${nameWithoutExt}.php`,
			];
		case '.ps1':
			return [`${nameWithoutExt}.Tests.ps1`, `${nameWithoutExt}.tests.ps1`];
		default:
			return [];
	}
}

/**
 * Index of `segment` in `normalizedPath` when it starts at index 0 or right
 * after a `/` (a whole-path-segment match), else -1. Substring hits inside a
 * segment (e.g. `xsrc/main/java`) do not match.
 */
function findPathSegmentIndex(normalizedPath: string, segment: string): number {
	for (
		let index = normalizedPath.indexOf(segment);
		index !== -1;
		index = normalizedPath.indexOf(segment, index + 1)
	) {
		if (index === 0 || normalizedPath[index - 1] === '/') return index;
	}
	return -1;
}

function getRepoLevelCandidateDirectories(
	workingDir: string,
	relativePath: string,
	ext: string,
): string[] {
	const relativeDir = path.dirname(relativePath);
	const nestedRelativeDir = relativeDir === '.' ? '' : relativeDir;
	const directories = TEST_DIRECTORY_NAMES.flatMap((dirName) => {
		const rootDir = path.join(workingDir, dirName);
		return nestedRelativeDir
			? [rootDir, path.join(rootDir, nestedRelativeDir)]
			: [rootDir];
	});

	const normalizedRelativePath = relativePath.replace(/\\/g, '/');
	// Issue #3072 R2: match the `src/main/{java,kotlin}/` segment anywhere on
	// a path boundary, not only at the repo root, so a nested-module source
	// (`backend/src/main/java/...`) maps to its module's sibling test tree
	// (`backend/src/test/java/...`). A root-relative path matches at index 0
	// and behaves exactly as before.
	if (ext === '.java') {
		const index = findPathSegmentIndex(
			normalizedRelativePath,
			'src/main/java/',
		);
		if (index !== -1) {
			directories.push(
				path.join(
					workingDir,
					normalizedRelativePath.slice(0, index),
					'src/test/java',
					path.dirname(
						normalizedRelativePath.slice(index + 'src/main/java/'.length),
					),
				),
			);
		}
	}
	if (ext === '.kt' || ext === '.java') {
		const index = findPathSegmentIndex(
			normalizedRelativePath,
			'src/main/kotlin/',
		);
		if (index !== -1) {
			directories.push(
				path.join(
					workingDir,
					normalizedRelativePath.slice(0, index),
					'src/test/kotlin',
					path.dirname(
						normalizedRelativePath.slice(index + 'src/main/kotlin/'.length),
					),
				),
			);
		}
	}

	return [...new Set(directories)];
}

function hasCompoundTestExtension(filename: string): boolean {
	const lower = filename.toLowerCase();
	return COMPOUND_TEST_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Returns true when `basename` matches a language-specific test file naming
 * convention that is NOT captured by the compound-extension or dot-separated
 * `.test.`/`.spec.` checks above.
 *
 * Covered patterns (all lower-cased for comparison):
 *   Go   : <name>_test.go          (per `go test` convention)
 *   Python: test_<name>.py          (pytest discovery default)
 *           <name>_test.py          (pytest alternative)
 *   Ruby : <name>_spec.rb           (RSpec convention)
 *   Java : Test<Name>.java          (JUnit 4/5 prefix)
 *          <Name>Test.java          (JUnit 4/5 suffix)
 *          <Name>Tests.java         (JUnit 4/5 plural suffix)
 *          <Name>IT.java            (Maven Failsafe integration-test suffix)
 *   C#   : <Name>Test.cs            (xUnit/NUnit/MSTest suffix)
 *          <Name>Tests.cs           (xUnit/NUnit/MSTest plural suffix)
 *   Rust : test files are recognized by test-directory placement
 *           (for example, tests/<anything>.rs via /tests/ path detection)
 *   Kotlin: <Name>Test.kt / <Name>Tests.kt / Test<Name>.kt
 *
 * Exported for unit tests; production code uses it only through
 * getTestFilesFromConvention.
 */
export function isLanguageSpecificTestFile(basename: string): boolean {
	const lower = basename.toLowerCase();
	// Go
	if (lower.endsWith('_test.go')) return true;
	// Python
	if (
		lower.endsWith('.py') &&
		(lower.startsWith('test_') || lower.endsWith('_test.py'))
	)
		return true;
	// Ruby
	if (lower.endsWith('_spec.rb')) return true;
	// Java — convention: *Test.java, *Tests.java, Test*.java, *IT.java
	if (
		lower.endsWith('.java') &&
		(/^Test[A-Z]/.test(basename) ||
			basename.endsWith('Test.java') ||
			basename.endsWith('Tests.java') ||
			lower.endsWith('it.java'))
	)
		return true;
	// C#
	if (
		lower.endsWith('.cs') &&
		(lower.endsWith('test.cs') || lower.endsWith('tests.cs'))
	)
		return true;
	// Kotlin
	if (
		lower.endsWith('.kt') &&
		(/^Test[A-Z]/.test(basename) ||
			lower.endsWith('test.kt') ||
			lower.endsWith('tests.kt'))
	)
		return true;
	// PHP
	if (
		lower.endsWith('.php') &&
		(/^Test[A-Z]/.test(basename) ||
			basename.endsWith('Test.php') ||
			basename.endsWith('Tests.php'))
	)
		return true;
	// PowerShell
	if (lower.endsWith('.tests.ps1')) return true;
	return false;
}

function isConventionTestFilePath(filePath: string): boolean {
	const normalizedPath = filePath.replace(/\\/g, '/');
	const basename = path.basename(filePath);

	return (
		hasCompoundTestExtension(basename) ||
		basename.includes('.spec.') ||
		basename.includes('.test.') ||
		isLanguageSpecificTestFile(basename) ||
		isTestDirectoryPath(normalizedPath)
	);
}

/**
 * Map source files (or already-test files) to the test files that should be
 * run for them. Handles any language whose test files follow a naming convention
 * — TS/JS, Go, Python, Ruby, Java, C#, Kotlin, PowerShell.
 *
 * Exported for unit tests.
 */
export function getTestFilesFromConvention(
	sourceFiles: string[],
	workingDir: string = process.cwd(),
): string[] {
	const testFiles: string[] = [];

	for (const file of sourceFiles) {
		const absoluteFile = resolveWorkspacePath(file, workingDir);
		const relativeFile = path.relative(workingDir, absoluteFile);
		const basename = path.basename(absoluteFile);
		const dirname = path.dirname(absoluteFile);
		const preferRelativeOutput = !path.isAbsolute(file);

		// Skip if already a test file — covers any language
		if (
			isConventionTestFilePath(relativeFile) ||
			isConventionTestFilePath(file)
		) {
			dedupePush(
				testFiles,
				toWorkspaceOutputPath(absoluteFile, workingDir, preferRelativeOutput),
			);
			continue;
		}

		// Map source files to test files by naming convention.
		// First the universal dot-separated patterns (TS/JS/PS1/etc.):
		//   utils.ts -> utils.test.ts, utils.spec.ts, __tests__/utils.ts, …
		const nameWithoutExt = basename.replace(/\.[^.]+$/, '');
		const ext = path.extname(basename);
		const genericTestNames = [
			`${nameWithoutExt}.spec${ext}`,
			`${nameWithoutExt}.test${ext}`,
		];
		const languageSpecificTestNames = buildLanguageSpecificTestNames(
			nameWithoutExt,
			ext,
		);
		const colocatedCandidates = [
			...genericTestNames,
			...languageSpecificTestNames,
		].map((candidateName) => path.join(dirname, candidateName));
		const testDirectoryNames = [
			basename,
			...genericTestNames,
			...languageSpecificTestNames,
		];
		const repoLevelDirectories = getRepoLevelCandidateDirectories(
			workingDir,
			relativeFile,
			ext,
		);

		const possibleTestFiles = [
			...colocatedCandidates,
			...TEST_DIRECTORY_NAMES.flatMap((dirName) =>
				testDirectoryNames.map((candidateName) =>
					path.join(dirname, dirName, candidateName),
				),
			),
			...repoLevelDirectories.flatMap((candidateDir) =>
				testDirectoryNames.map((candidateName) =>
					path.join(candidateDir, candidateName),
				),
			),
		];

		for (const testFile of possibleTestFiles) {
			if (fs.existsSync(testFile)) {
				dedupePush(
					testFiles,
					toWorkspaceOutputPath(testFile, workingDir, preferRelativeOutput),
				);
			}
		}
	}

	return testFiles;
}

// ============ Graph-Based Test Discovery (via imports) ============
async function getTestFilesFromGraph(
	sourceFiles: string[],
	workingDir: string,
	maxFiles = MAX_SAFE_TEST_FILES + 1,
): Promise<string[]> {
	const testFiles: string[] = [];
	const absoluteSourceFiles = sourceFiles.map((sourceFile) =>
		resolveWorkspacePath(sourceFile, workingDir),
	);

	// First, get candidate test files via convention
	const candidateTestFiles = getTestFilesFromConvention(
		sourceFiles,
		workingDir,
	);

	// If no source files to analyze, return empty
	if (sourceFiles.length === 0) {
		return testFiles;
	}

	// Analyze each candidate test file for import statements
	for (const testFile of candidateTestFiles) {
		try {
			const absoluteTestFile = resolveWorkspacePath(testFile, workingDir);
			if (fs.statSync(absoluteTestFile).size > MAX_GRAPH_FILE_BYTES) continue;
			const content = fs.readFileSync(absoluteTestFile, 'utf-8');
			if (Buffer.byteLength(content, 'utf8') > MAX_GRAPH_FILE_BYTES) continue;
			const testDir = path.dirname(absoluteTestFile);

			// Look for import statements that reference source files
			// Match patterns like: import ... from "./sourceFile" or import ... from '../sourceFile'
			const importRegex = /import\s+(?:.*?\s+from\s+)?['"]([^'"]+)['"]/g;
			let match: RegExpExecArray | null;

			match = importRegex.exec(content);
			while (match !== null) {
				const importPath = match[1];

				// Resolve the import path relative to the test file
				let resolvedImport: string;
				if (importPath.startsWith('.')) {
					resolvedImport = path.resolve(testDir, importPath);
					// Try common extensions if none specified
					const existingExt = path.extname(resolvedImport);
					if (!existingExt) {
						for (const extToTry of [
							'.ts',
							'.tsx',
							'.js',
							'.jsx',
							'.mjs',
							'.cjs',
						]) {
							const withExt = resolvedImport + extToTry;
							if (
								absoluteSourceFiles.includes(withExt) ||
								fs.existsSync(withExt)
							) {
								resolvedImport = withExt;
								break;
							}
						}
					}
				} else {
					// External module, skip
					const nextIndex = match.index + Math.max(match[0].length, 1);
					if (importRegex.lastIndex <= match.index) {
						importRegex.lastIndex = nextIndex;
					}
					match = importRegex.exec(content);
					continue;
				}

				// Check if this import matches any of our source files
				const importBasename = path.basename(
					resolvedImport,
					path.extname(resolvedImport),
				);
				const importDir = path.dirname(resolvedImport);
				for (const sourceFile of absoluteSourceFiles) {
					const sourceDir = path.dirname(sourceFile);
					const sourceBasename = path.basename(
						sourceFile,
						path.extname(sourceFile),
					);
					// Match if:
					// 1. Exact path match, OR
					// 2. Same basename AND related directory (same dir, or test file in test subdir)
					const isRelatedDir =
						importDir === sourceDir ||
						importDir === path.join(sourceDir, '__tests__') ||
						importDir === path.join(sourceDir, 'tests') ||
						importDir === path.join(sourceDir, 'test') ||
						importDir === path.join(sourceDir, 'spec');
					if (
						resolvedImport === sourceFile ||
						(importBasename === sourceBasename && isRelatedDir)
					) {
						dedupePush(testFiles, testFile);
						if (testFiles.length >= maxFiles) return testFiles;
						break;
					}
				}
				match = importRegex.exec(content);
			}

			// Also check for dynamic imports or require statements
			const requireRegex = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
			match = requireRegex.exec(content);
			while (match !== null) {
				const importPath = match[1];
				if (importPath.startsWith('.')) {
					let resolvedImport = path.resolve(testDir, importPath);
					// Try common extensions if none specified (align with import handling)
					const existingExt = path.extname(resolvedImport);
					if (!existingExt) {
						for (const extToTry of [
							'.ts',
							'.tsx',
							'.js',
							'.jsx',
							'.mjs',
							'.cjs',
						]) {
							const withExt = resolvedImport + extToTry;
							if (
								absoluteSourceFiles.includes(withExt) ||
								fs.existsSync(withExt)
							) {
								resolvedImport = withExt;
								break;
							}
						}
					}
					const importDir = path.dirname(resolvedImport);
					const importBasename = path.basename(
						resolvedImport,
						path.extname(resolvedImport),
					);
					for (const sourceFile of absoluteSourceFiles) {
						const sourceDir = path.dirname(sourceFile);
						const sourceBasename = path.basename(
							sourceFile,
							path.extname(sourceFile),
						);
						// Match if: exact path, OR same basename with related directory
						const isRelatedDir =
							importDir === sourceDir ||
							importDir === path.join(sourceDir, '__tests__') ||
							importDir === path.join(sourceDir, 'tests') ||
							importDir === path.join(sourceDir, 'test') ||
							importDir === path.join(sourceDir, 'spec');
						if (
							resolvedImport === sourceFile ||
							(importBasename === sourceBasename && isRelatedDir)
						) {
							dedupePush(testFiles, testFile);
							if (testFiles.length >= maxFiles) return testFiles;
							break;
						}
					}
				}
				match = requireRegex.exec(content);
			}
		} catch {}
	}

	// If we found test files via import analysis, return them
	// Otherwise, empty array triggers fallback to convention
	return testFiles;
}

// ============ Test Command Building ============
function getTargetedExecutionUnsupportedReason(
	framework: TestFramework,
): string | null {
	switch (framework) {
		case 'go-test':
			return 'go test targets packages, not individual test files';
		case 'cargo':
			return 'cargo test targets crates, targets, or test names rather than file paths';
		case 'maven':
			return 'maven test selection is class-based, not file-path based';
		case 'gradle':
			return 'gradle test selection is class-based, not file-path based';
		case 'dotnet-test':
			return 'dotnet test filters by fully qualified names, not file paths';
		case 'ctest':
			return 'ctest filters named tests from the build tree, not source test files';
		case 'swift-test':
			return 'swift test filters test names, not file paths';
		default:
			return null;
	}
}

/** File extensions whose basename is a runnable JVM test class name for
 * class-based maven/gradle selection (#3072). */
const CLASS_BASED_TEST_EXTENSIONS = new Set(['.java', '.kt', '.groovy']);

/**
 * Derive framework-native class selectors from a resolved test-file
 * selection (#3072 R1): each file maps to its basename minus extension
 * (`com/x/FooTest.java` → `FooTest`), input order preserved, duplicates
 * dropped. Returns [] when any file is not a JVM test source or yields an
 * empty class name, so callers fail closed to the pre-existing structured
 * error instead of spawning a selection that silently drops files.
 */
function deriveClassBasedTargets(files: string[]): string[] {
	const derived: string[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		const ext = path.extname(file);
		if (!CLASS_BASED_TEST_EXTENSIONS.has(ext.toLowerCase())) return [];
		const className = path.basename(file, ext);
		if (!className || seen.has(className)) continue;
		seen.add(className);
		derived.push(className);
	}
	return derived;
}

function buildTestCommand(
	framework: TestFramework,
	scope: TestScope,
	files: string[],
	coverage: boolean,
	baseDir: string,
	bail: boolean,
	targets?: string[],
	nativeTarget?: NativeTestTarget,
): string[] | null {
	if (nativeTarget) {
		return nativeTarget.framework === framework
			? buildNativeTargetCommand(nativeTarget)
			: null;
	}
	switch (framework) {
		case 'bun': {
			const args: string[] = ['bun', 'test'];
			if (coverage) args.push('--coverage');
			if (bail) args.push('--bail');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'vitest': {
			const args = _internals.resolveLocalNodeTool(
				'vitest',
				[
					'run',
					'--reporter=json',
					'--outputFile',
					VITEST_JSON_OUTPUT_RELATIVE_PATH,
				],
				baseDir,
				process.platform,
				_internals.isCommandAvailable,
			);
			if (!args) return null;
			if (coverage) args.push('--coverage');
			if (bail) args.push('--bail=1');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'jest': {
			const args = _internals.resolveLocalNodeTool(
				'jest',
				['--json'],
				baseDir,
				process.platform,
				_internals.isCommandAvailable,
			);
			if (!args) return null;
			if (coverage) args.push('--coverage');
			if (bail) args.push('--bail');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'mocha': {
			const args = _internals.resolveLocalNodeTool(
				'mocha',
				[],
				baseDir,
				process.platform,
				_internals.isCommandAvailable,
			);
			if (!args) return null;
			// Mocha doesn't have built-in coverage, skip if coverage requested
			if (bail) args.push('--bail');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'pytest': {
			const isWindows = process.platform === 'win32';
			const args: string[] = isWindows
				? ['python', '-m', 'pytest']
				: ['python3', '-m', 'pytest'];
			if (coverage) args.push('--cov=.', '--cov-report=term-missing');
			if (bail) args.push('-x');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'cargo': {
			const args: string[] = ['cargo', 'test'];
			// cargo has no bail support — silently ignore
			if (targets && targets.length > 0) {
				args.push('--', ...targets);
			} else if (scope !== 'all' && files.length > 0) {
				// Cargo test can accept test names
				args.push(...files);
			}
			return args;
		}
		case 'pester': {
			// pester has no bail support — silently ignore
			// Use -EncodedCommand for safe file path handling
			// This avoids command injection by passing Base64-encoded UTF-16LE command
			// rather than string interpolation in shell context
			if (scope !== 'all' && files.length > 0) {
				// Build PowerShell command that accepts file paths as array parameter
				// Using JSON serialization for safe transport
				const escapedFiles = files.map((f) =>
					f.replace(/'/g, "''").replace(/`/g, '``').replace(/\$/g, '`$'),
				);
				const psCommand = `Invoke-Pester -Path @('${escapedFiles.join("','")}')`;

				// Convert to UTF-16LE then Base64 for -EncodedCommand
				const utf16Bytes = Buffer.from(psCommand, 'utf16le');
				const base64Command = utf16Bytes.toString('base64');

				const args: string[] = ['pwsh', '-EncodedCommand', base64Command];
				return args;
			}
			return ['pwsh', '-Command', 'Invoke-Pester'];
		}
		case 'go-test': {
			// go-test has no bail support — silently ignore
			// Note: 'files' param not forwarded — go test does not support arbitrary file paths;
			// use package paths (./...) for full suite
			const args: string[] = ['go', 'test'];
			if (targets && targets.length > 0) {
				args.push('-run', targets.join('|'));
			}
			args.push('./...');
			return args;
		}
		case 'maven': {
			// maven has no bail support — silently ignore. Shared with the Java
			// backend's dispatch buildTestCommand so both paths emit identical
			// argv (runnable wrapper first — the cmd.exe launcher for mvnw.cmd on
			// win32, an executable ./mvnw on POSIX — otherwise mvn).
			return buildMavenTestCommand(baseDir, targets);
		}
		case 'gradle': {
			// gradle has no bail support — silently ignore. Shared with the
			// default backend's dispatch buildTestCommand via
			// `buildGradleTestCommand` so both paths emit identical argv
			// (runnable wrapper first — the cmd.exe launcher for gradlew.bat
			// on win32, an executable ./gradlew on POSIX — otherwise gradle).
			return buildGradleTestCommand(baseDir, targets);
		}
		case 'dotnet-test': {
			// dotnet-test has no bail support — silently ignore
			const args: string[] = ['dotnet', 'test'];
			if (targets && targets.length > 0) {
				args.push('--filter', targets.join('|'));
			}
			return args;
		}
		case 'ctest': {
			// ctest has no bail support — silently ignore
			// Detect actual build directory by looking for CMakeCache.txt in common locations
			// Fall back to 'build' (CMake default); ctest will emit a clear error if not found
			const buildDirCandidates = [
				'build',
				'_build',
				'cmake-build-debug',
				'cmake-build-release',
				'out',
			];
			const actualBuildDir =
				buildDirCandidates.find((d) =>
					fs.existsSync(path.join(baseDir, d, 'CMakeCache.txt')),
				) ?? 'build';
			const args: string[] = ['ctest', '--test-dir', actualBuildDir];
			if (targets && targets.length > 0) {
				args.push('-R', targets.join('|'));
			}
			return args;
		}
		case 'swift-test': {
			// swift-test has no bail support — silently ignore
			// Note: 'files' param not forwarded — swift test does not support arbitrary file paths
			const args: string[] = ['swift', 'test'];
			if (targets && targets.length > 0) {
				for (const target of targets) {
					args.push('--filter', target);
				}
			}
			return args;
		}
		case 'dart-test':
			// dart-test has no bail support — silently ignore
			// Prefer flutter test for Flutter projects; fall back to dart test
			return _internals.isCommandAvailable('flutter')
				? ['flutter', 'test', ...files]
				: ['dart', 'test', ...files];
		case 'rspec': {
			// Use bundle exec when bundler is available, otherwise fall back to rspec directly
			const args = _internals.isCommandAvailable('bundle')
				? ['bundle', 'exec', 'rspec']
				: ['rspec'];
			if (bail) args.push('--fail-fast');
			if (scope !== 'all' && files.length > 0) {
				args.push(...files);
			}
			return args;
		}
		case 'minitest':
			// minitest has no bail support — silently ignore
			if (scope !== 'all' && files.length > 0) {
				// Ruby only executes the first positional file arg; use -e with
				// require_relative to run multiple files in a single process.
				const requires = files
					.map(
						(f) =>
							`require_relative '${f.replace(/\\/g, '/').replace(/'/g, "\\'")}'`,
					)
					.join('; ');
				return ['ruby', '-Itest', '-e', requires];
			}
			return [
				'ruby',
				'-Itest',
				'-e',
				'Dir.glob("test/**/*_test.rb").sort.each { |f| require_relative f }',
			];
		case 'pest': {
			return buildPhpVendorCommand(
				baseDir,
				'pest',
				scope !== 'all' && files.length > 0 ? files : [],
			);
		}
		case 'phpunit': {
			return buildPhpVendorCommand(
				baseDir,
				'phpunit',
				scope !== 'all' && files.length > 0 ? files : [],
			);
		}
		case 'php-artisan': {
			const args: string[] = ['php', 'artisan', 'test'];
			if (scope !== 'all' && files.length > 0) args.push(...files);
			return args;
		}
		default:
			return null;
	}
}

function mapFrameworkStatusToResult(
	status: unknown,
): 'pass' | 'fail' | 'skip' | null {
	if (typeof status !== 'string') return null;
	const normalized = status.toLowerCase();
	if (normalized === 'pass' || normalized === 'passed') return 'pass';
	if (normalized === 'fail' || normalized === 'failed') return 'fail';
	if (
		normalized === 'skip' ||
		normalized === 'skipped' ||
		normalized === 'pending' ||
		normalized === 'todo'
	) {
		return 'skip';
	}
	return null;
}

function firstLine(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const line = value
		.split('\n')
		.find((part) => part.trim().length > 0)
		?.trim();
	return line && line.length > 0 ? line : undefined;
}

function parseJestLikeJsonTestResults(
	payload: unknown,
): ParsedTestCaseResult[] {
	if (typeof payload !== 'object' || payload === null) return [];
	const rawSuites = (payload as Record<string, unknown>).testResults;
	if (!Array.isArray(rawSuites)) return [];

	const parsed: ParsedTestCaseResult[] = [];
	for (const suite of rawSuites) {
		if (typeof suite !== 'object' || suite === null) continue;
		const suiteObj = suite as Record<string, unknown>;
		const rawFile =
			typeof suiteObj.name === 'string'
				? suiteObj.name
				: typeof suiteObj.testFilePath === 'string'
					? suiteObj.testFilePath
					: undefined;
		if (!rawFile) continue;
		const testFile = rawFile.replace(/\\/g, '/');
		const assertionResults = suiteObj.assertionResults;
		if (!Array.isArray(assertionResults)) continue;

		for (const assertion of assertionResults) {
			if (typeof assertion !== 'object' || assertion === null) continue;
			const assertionObj = assertion as Record<string, unknown>;
			const result = mapFrameworkStatusToResult(assertionObj.status);
			const testName =
				typeof assertionObj.fullName === 'string'
					? assertionObj.fullName
					: typeof assertionObj.title === 'string'
						? assertionObj.title
						: undefined;
			if (!result || !testName || testName.length === 0) continue;

			const failureMessages = Array.isArray(assertionObj.failureMessages)
				? assertionObj.failureMessages
				: [];
			const firstFailure = failureMessages.find(
				(entry) => typeof entry === 'string' && entry.length > 0,
			);
			const durationMs =
				typeof assertionObj.duration === 'number' &&
				Number.isFinite(assertionObj.duration)
					? Math.max(assertionObj.duration, 0)
					: 0;

			parsed.push({
				testFile,
				testName,
				result,
				durationMs,
				errorMessage: firstLine(firstFailure),
				stackPrefix: firstLine(firstFailure),
			});
		}
	}

	return parsed;
}

function parseBunJsonLines(output: string): ParsedTestCaseResult[] {
	const parsed: ParsedTestCaseResult[] = [];

	for (const line of output.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;

		try {
			const obj = JSON.parse(trimmed) as Record<string, unknown>;
			const rawFile =
				typeof obj.file === 'string'
					? obj.file
					: typeof obj.testFile === 'string'
						? obj.testFile
						: typeof obj.path === 'string'
							? obj.path
							: undefined;
			const rawName =
				typeof obj.testName === 'string'
					? obj.testName
					: typeof obj.fullName === 'string'
						? obj.fullName
						: typeof obj.name === 'string'
							? obj.name
							: undefined;
			const result = mapFrameworkStatusToResult(
				typeof obj.status === 'string' ? obj.status : obj.result,
			);
			if (!rawFile || !rawName || !result) continue;

			const errorObj =
				typeof obj.error === 'object' && obj.error !== null
					? (obj.error as Record<string, unknown>)
					: undefined;
			const durationMs =
				typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
					? Math.max(obj.durationMs, 0)
					: typeof obj.duration === 'number' && Number.isFinite(obj.duration)
						? Math.max(obj.duration, 0)
						: 0;

			parsed.push({
				testFile: rawFile.replace(/\\/g, '/'),
				testName: rawName,
				result,
				durationMs,
				errorMessage: firstLine(errorObj?.message ?? obj.errorMessage),
				stackPrefix: firstLine(errorObj?.stack),
			});
		} catch {
			// Ignore non-JSON lines from mixed reporters
		}
	}

	return parsed;
}

function parseFrameworkJsonTestResults(
	framework: TestFramework,
	output: string,
): ParsedTestCaseResult[] {
	const jsonMatch = output.match(/\{[\s\S]*"testResults"[\s\S]*\}/);
	if (jsonMatch) {
		try {
			const parsed = JSON.parse(jsonMatch[0]);
			const testResults = parseJestLikeJsonTestResults(parsed);
			if (testResults.length > 0) return testResults;
		} catch {
			// Continue to line-delimited JSON fallback
		}
	}

	for (const line of output.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
		try {
			const parsed = JSON.parse(trimmed);
			const testResults = parseJestLikeJsonTestResults(parsed);
			if (testResults.length > 0) return testResults;
		} catch {
			// Ignore malformed line
		}
	}

	if (framework === 'bun') {
		return parseBunJsonLines(output);
	}

	return [];
}

// ============ Test Output Parsing ============
function parseTestOutput(
	framework: TestFramework,
	output: string,
): { totals: TestTotals; coveragePercent?: number } {
	const totals: TestTotals = {
		passed: 0,
		failed: 0,
		skipped: 0,
		total: 0,
	};
	let coveragePercent: number | undefined;

	switch (framework) {
		case 'vitest':
		case 'jest':
		case 'bun': {
			// Try to parse JSON output first (vitest --json-like)
			const jsonMatch = output.match(/\{[\s\S]*"testResults"[\s\S]*\}/);
			if (jsonMatch) {
				try {
					const parsed = JSON.parse(jsonMatch[0]);
					if (parsed.numTotalTests !== undefined) {
						totals.passed = parsed.numPassedTests || 0;
						totals.failed = parsed.numFailedTests || 0;
						totals.skipped = parsed.numPendingTests || 0;
						totals.total = parsed.numTotalTests || 0;
					}
					if (parsed.coverage !== undefined) {
						coveragePercent = parsed.coverage;
					}
				} catch {
					// Fall back to regex parsing
				}
			}

			// Regex fallback
			if (totals.total === 0) {
				const passMatch = output.match(/(\d+)\s+pass(ing|ed)?/);
				const failMatch = output.match(/(\d+)\s+fail(ing|ed)?/);
				const skipMatch = output.match(/(\d+)\s+skip(ping|ped)?/);

				if (passMatch) totals.passed = parseInt(passMatch[1], 10);
				if (failMatch) totals.failed = parseInt(failMatch[1], 10);
				if (skipMatch) totals.skipped = parseInt(skipMatch[1], 10);
				totals.total = totals.passed + totals.failed + totals.skipped;
			}

			// Parse coverage from vitest/jest output
			const coverageMatch = output.match(/All files[^\d]*(\d+\.?\d*)\s*%/);
			if (!coveragePercent && coverageMatch) {
				coveragePercent = parseFloat(coverageMatch[1]);
			}
			break;
		}
		case 'mocha': {
			const passMatch = output.match(/(\d+)\s+passing/);
			const failMatch = output.match(/(\d+)\s+failing/);
			const pendingMatch = output.match(/(\d+)\s+pending/);

			if (passMatch) totals.passed = parseInt(passMatch[1], 10);
			if (failMatch) totals.failed = parseInt(failMatch[1], 10);
			if (pendingMatch) totals.skipped = parseInt(pendingMatch[1], 10);
			totals.total = totals.passed + totals.failed + totals.skipped;
			break;
		}
		case 'pytest': {
			const passMatch = output.match(/(\d+)\s+passed/);
			const failMatch = output.match(/(\d+)\s+failed/);
			const skipMatch = output.match(/(\d+)\s+skipped/);

			if (passMatch) totals.passed = parseInt(passMatch[1], 10);
			if (failMatch) totals.failed = parseInt(failMatch[1], 10);
			if (skipMatch) totals.skipped = parseInt(skipMatch[1], 10);
			totals.total = totals.passed + totals.failed + totals.skipped;

			// Parse coverage
			const coverageMatch = output.match(/TOTAL\s+(\d+\.?\d*)\s*%/);
			if (coverageMatch) {
				coveragePercent = parseFloat(coverageMatch[1]);
			}
			break;
		}
		case 'cargo': {
			const passMatch = output.match(/test result: ok\. (\d+) passed/);
			const failMatch = output.match(
				/test result: FAILED\. (\d+) passed; (\d+) failed/,
			);

			if (failMatch) {
				totals.passed = parseInt(failMatch[1], 10);
				totals.failed = parseInt(failMatch[2], 10);
			} else if (passMatch) {
				totals.passed = parseInt(passMatch[1], 10);
			}
			totals.total = totals.passed + totals.failed;
			break;
		}
		case 'pester': {
			// Pester output parsing
			const passMatch = output.match(/Passed:\s*(\d+)/);
			const failMatch = output.match(/Failed:\s*(\d+)/);
			const skipMatch = output.match(/Skipped:\s*(\d+)/);

			if (passMatch) totals.passed = parseInt(passMatch[1], 10);
			if (failMatch) totals.failed = parseInt(failMatch[1], 10);
			if (skipMatch) totals.skipped = parseInt(skipMatch[1], 10);
			totals.total = totals.passed + totals.failed + totals.skipped;
			break;
		}
		case 'go-test': {
			// Go test: "--- PASS: TestFoo" / "--- FAIL: TestFoo" / "ok  pkg  0.001s"
			const passMatches = [...output.matchAll(/--- PASS:/g)];
			const failMatches = [...output.matchAll(/--- FAIL:/g)];
			const skipMatches = [...output.matchAll(/--- SKIP:/g)];
			totals.passed = passMatches.length;
			totals.failed = failMatches.length;
			totals.skipped = skipMatches.length;
			totals.total = totals.passed + totals.failed + totals.skipped;
			// coverage: "coverage: 83.3% of statements"
			const covMatch = output.match(/coverage:\s*(\d+\.?\d*)\s*%/);
			if (covMatch) coveragePercent = parseFloat(covMatch[1]);
			break;
		}
		case 'maven': {
			// Maven surefire: "Tests run: 10, Failures: 0, Errors: 0, Skipped: 0"
			const mavenMatch = output.match(
				/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/,
			);
			if (mavenMatch) {
				const total = parseInt(mavenMatch[1], 10);
				const failures = parseInt(mavenMatch[2], 10);
				const errors = parseInt(mavenMatch[3], 10);
				const skipped = parseInt(mavenMatch[4], 10);
				totals.failed = failures + errors;
				totals.skipped = skipped;
				totals.passed = total - totals.failed - skipped;
				totals.total = total;
			}
			break;
		}
		case 'gradle': {
			// Gradle: "X tests completed, Y failed, Z skipped"
			const gradleMatch = output.match(
				/(\d+) tests? completed(?:,\s*(\d+) failed)?(?:,\s*(\d+) skipped)?/,
			);
			if (gradleMatch) {
				totals.total = parseInt(gradleMatch[1], 10);
				totals.failed = gradleMatch[2] ? parseInt(gradleMatch[2], 10) : 0;
				totals.skipped = gradleMatch[3] ? parseInt(gradleMatch[3], 10) : 0;
				totals.passed = totals.total - totals.failed - totals.skipped;
			}
			break;
		}
		case 'dotnet-test': {
			// dotnet test: "Passed: 5, Failed: 0, Skipped: 0"
			const passMatch = output.match(/Passed[!:]?\s*(\d+)/i);
			const failMatch = output.match(/Failed[!:]?\s*(\d+)/i);
			const skipMatch = output.match(/Skipped[!:]?\s*(\d+)/i);
			if (passMatch) totals.passed = parseInt(passMatch[1], 10);
			if (failMatch) totals.failed = parseInt(failMatch[1], 10);
			if (skipMatch) totals.skipped = parseInt(skipMatch[1], 10);
			totals.total = totals.passed + totals.failed + totals.skipped;
			break;
		}
		case 'ctest': {
			// CTest: "X% tests passed, Y tests failed out of Z"
			// Disabled tests are reported as "***Not Run (Disabled)" and are
			// intentionally excluded from CTest's summary total.
			const disabledCount = [
				...output.matchAll(/\*{3}Not Run\s+\(Disabled\)/gi),
			].length;
			totals.skipped = disabledCount;
			const ctestMatch = output.match(/(\d+) tests? failed out of (\d+)/);
			if (ctestMatch) {
				totals.failed = parseInt(ctestMatch[1], 10);
				const executedTotal = parseInt(ctestMatch[2], 10);
				totals.total = executedTotal + disabledCount;
				totals.passed = executedTotal - totals.failed;
			} else {
				const allPassMatch = output.match(/100% tests passed.*?(\d+) tests?/);
				if (allPassMatch) {
					const executedTotal = parseInt(allPassMatch[1], 10);
					totals.total = executedTotal + disabledCount;
					totals.passed = executedTotal;
				} else if (disabledCount > 0) {
					totals.total = disabledCount;
				}
			}
			break;
		}
		case 'swift-test': {
			// Swift: "Test Suite ... passed ... (X tests, Y failures)"
			const swiftMatch = output.match(
				/Executed (\d+) tests?,\s*with (\d+) failures?/,
			);
			if (swiftMatch) {
				totals.total = parseInt(swiftMatch[1], 10);
				totals.failed = parseInt(swiftMatch[2], 10);
				totals.passed = totals.total - totals.failed;
			}
			break;
		}
		case 'dart-test': {
			// Dart: "+X: All tests passed!" or "+X -Y: Some tests failed"
			const dartPassMatch = output.match(/\+(\d+):\s*All tests passed/);
			const dartMixMatch = output.match(/\+(\d+)\s+-(\d+):/);
			if (dartPassMatch) {
				totals.passed = parseInt(dartPassMatch[1], 10);
				totals.total = totals.passed;
			} else if (dartMixMatch) {
				totals.passed = parseInt(dartMixMatch[1], 10);
				totals.failed = parseInt(dartMixMatch[2], 10);
				totals.total = totals.passed + totals.failed;
			}
			break;
		}
		case 'rspec': {
			// RSpec: "X examples, Y failures" or "X examples, Y failures, Z pending"
			const rspecMatch = output.match(
				/(\d+) examples?,\s*(\d+) failures?(?:,\s*(\d+) pending)?/,
			);
			if (rspecMatch) {
				totals.total = parseInt(rspecMatch[1], 10);
				totals.failed = parseInt(rspecMatch[2], 10);
				totals.skipped = rspecMatch[3] ? parseInt(rspecMatch[3], 10) : 0;
				totals.passed = totals.total - totals.failed - totals.skipped;
			}
			break;
		}
		case 'minitest': {
			// Minitest: "X runs, Y assertions, Z failures, W errors, V skips"
			const minitestMatch = output.match(
				/(\d+) runs?,\s*\d+ assertions?,\s*(\d+) failures?,\s*(\d+) errors?,\s*(\d+) skips?/,
			);
			if (minitestMatch) {
				totals.total = parseInt(minitestMatch[1], 10);
				totals.failed =
					parseInt(minitestMatch[2], 10) + parseInt(minitestMatch[3], 10);
				totals.skipped = parseInt(minitestMatch[4], 10);
				totals.passed = totals.total - totals.failed - totals.skipped;
			}
			break;
		}
		case 'pest':
		case 'phpunit':
		case 'php-artisan': {
			const phpunitMatch = output.match(
				/Tests:\s*(\d+),\s*Assertions:\s*\d+(?:,\s*Failures:\s*(\d+))?(?:,\s*Errors:\s*(\d+))?(?:,\s*Skipped:\s*(\d+))?/,
			);
			const okMatch = output.match(/OK\s*\((\d+)\s+tests?/);
			if (phpunitMatch) {
				totals.total = parseInt(phpunitMatch[1], 10);
				const failures = phpunitMatch[2] ? parseInt(phpunitMatch[2], 10) : 0;
				const errors = phpunitMatch[3] ? parseInt(phpunitMatch[3], 10) : 0;
				totals.skipped = phpunitMatch[4] ? parseInt(phpunitMatch[4], 10) : 0;
				totals.failed = failures + errors;
				totals.passed = totals.total - totals.failed - totals.skipped;
			} else if (okMatch) {
				totals.total = parseInt(okMatch[1], 10);
				totals.passed = totals.total;
			}
			break;
		}
		default:
			break;
	}

	return { totals, coveragePercent };
}

// ============ Test Execution ============
/**
 * Read a ReadableStream with a hard byte limit.
 * Stops reading once maxBytes is reached to prevent unbounded memory allocation.
 * This is critical for scope "all" where test output can be many MB/GB.
 */
async function readBoundedStream(
	stream: { getReader(): ReadableStreamDefaultReader<Uint8Array> },
	maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	let truncated = false;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			if (totalBytes + value.length > maxBytes) {
				// Take only what fits within the limit
				const remaining = maxBytes - totalBytes;
				if (remaining > 0) {
					chunks.push(value.slice(0, remaining));
				}
				totalBytes = maxBytes;
				truncated = true;
				// Cancel the rest of the stream to release backpressure
				reader.cancel().catch(() => {});
				break;
			}

			chunks.push(value);
			totalBytes += value.length;
		}
	} catch {
		// Stream error (process killed, pipe closed) — return what we have
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Already released
		}
	}

	const decoder = new TextDecoder('utf-8', { fatal: false });
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.length;
	}

	return { text: decoder.decode(combined), truncated };
}

function formatPassingMessage(
	framework: TestFramework,
	totals: TestTotals,
	coveragePercent?: number,
): string {
	let message =
		totals.total > 0 &&
		totals.passed === 0 &&
		totals.failed === 0 &&
		totals.skipped === totals.total
			? `${framework} tests completed with ${totals.skipped} skipped (${totals.total} total)`
			: `${framework} tests passed (${totals.passed}/${totals.total})`;
	if (coveragePercent !== undefined) {
		message += ` with ${coveragePercent}% coverage`;
	}
	return message;
}

function formatNativeHistoryTestFile(
	target: NativeTestTarget,
	historyPath: string,
): string {
	return `native:${target.framework}:path=${encodeURIComponent(historyPath)}#name=${encodeURIComponent(target.name)}`;
}

export async function runTests(
	framework: TestFramework,
	scope: TestScope,
	files: string[],
	coverage: boolean,
	timeout_ms: number,
	cwd: string,
	bail: boolean,
	targets?: string[],
	nativeTarget?: NativeTestTarget,
): Promise<TestResult> {
	let executionCwd = cwd;
	let resolvedNativeTarget = nativeTarget;
	if (
		(scope === 'target' && !nativeTarget) ||
		(scope !== 'target' && nativeTarget !== undefined) ||
		(nativeTarget !== undefined && nativeTarget.framework !== framework)
	) {
		return {
			success: false,
			framework,
			scope,
			error: 'Invalid native target pairing; refusing broad test fallback',
			message:
				'scope "target" requires one matching native target, and native targets are not valid with other scopes.',
			outcome: 'error',
		};
	}
	if (scope === 'target') {
		if (files.length > 0 || coverage || bail) {
			return {
				success: false,
				framework,
				scope,
				error:
					'scope "target" cannot be combined with files, coverage, or bail',
				message:
					'Native target mode runs one exact framework-native name only. Omit files and leave coverage and bail disabled.',
				outcome: 'error',
			};
		}
		const nativeTargetError = validateNativeTargetInput(nativeTarget!);
		if (nativeTargetError) {
			return {
				success: false,
				framework,
				scope,
				error: nativeTargetError,
				outcome: 'error',
			};
		}
		const resolvedTarget = resolveNativeTarget(nativeTarget!, cwd);
		if (!resolvedTarget.success) {
			return {
				success: false,
				framework,
				scope,
				error: resolvedTarget.error,
				outcome: 'error',
			};
		}
		resolvedNativeTarget = resolvedTarget.target;
		executionCwd = resolvedTarget.executionDirectory;
	}
	// Issue #3072 R1: class-based frameworks cannot take file paths, but a
	// resolved JVM test-file selection maps 1:1 to test class names. When the
	// caller passed no explicit `targets`, derive them here so the dispatch
	// and legacy command builders both receive the same argv. Explicit
	// `targets` keep precedence; a selection containing a non-class file
	// derives nothing and keeps the structured error below (fail closed).
	let effectiveTargets = targets;
	if (
		scope !== 'all' &&
		scope !== 'target' &&
		files.length > 0 &&
		!(targets && targets.length > 0) &&
		(framework === 'maven' || framework === 'gradle')
	) {
		const derivedTargets = deriveClassBasedTargets(files);
		if (derivedTargets.length > 0) {
			effectiveTargets = derivedTargets;
		}
	}
	if (
		scope !== 'all' &&
		scope !== 'target' &&
		files.length > 0 &&
		!(effectiveTargets && effectiveTargets.length > 0)
	) {
		const unsupportedReason = getTargetedExecutionUnsupportedReason(framework);
		if (unsupportedReason) {
			return {
				success: false,
				framework,
				scope,
				error: `Framework "${framework}" does not support targeted test-file execution`,
				message: `The resolved test selection cannot be run safely because ${unsupportedReason}. Use a framework-native selector manually or let the architect handle the broader sweep.`,
				outcome: 'error',
			};
		}
	}

	// Build the command. Phase 3b: route through dispatch by default; the
	// resolved backend's `buildTestCommand` is the SAME logic as the legacy
	// switch below (both delegate to `defaultBuildTestCommand` in
	// `src/lang/default-backend.ts`). `SWARM_LANG_BACKEND=legacy` falls back
	// to the inline switch for rollback parity.
	const useDispatchBuild = process.env.SWARM_LANG_BACKEND !== 'legacy';
	const command = useDispatchBuild
		? ((await buildTestCommandViaDispatch(
				framework,
				scope,
				files,
				coverage,
				executionCwd,
				bail,
				effectiveTargets,
				resolvedNativeTarget,
			)) ??
			buildTestCommand(
				framework,
				scope,
				files,
				coverage,
				executionCwd,
				bail,
				effectiveTargets,
				resolvedNativeTarget,
			))
		: buildTestCommand(
				framework,
				scope,
				files,
				coverage,
				executionCwd,
				bail,
				effectiveTargets,
				resolvedNativeTarget,
			);

	if (!command) {
		return {
			success: false,
			framework,
			scope,
			error: `No test command available for framework: ${framework}`,
			message: 'Install a supported test framework to run tests',
			outcome: 'error',
		};
	}

	// Validate command length
	const commandStr = command.join(' ');
	if (commandStr.length > MAX_COMMAND_LENGTH) {
		return {
			success: false,
			framework,
			scope,
			command,
			error: 'Command exceeds maximum allowed length',
			outcome: 'error',
		};
	}

	const startTime = Date.now();
	const vitestJsonOutputPath =
		framework === 'vitest'
			? path.join(executionCwd, '.swarm', 'cache', 'test-runner-vitest.json')
			: undefined;
	let proc: ReturnType<typeof bunSpawn> | undefined;
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	let timedOutByDeadline = false;

	try {
		if (vitestJsonOutputPath) {
			try {
				fs.mkdirSync(path.dirname(vitestJsonOutputPath), { recursive: true });
				if (fs.existsSync(vitestJsonOutputPath)) {
					fs.unlinkSync(vitestJsonOutputPath);
				}
			} catch {
				// Best-effort output path prep; command can still run without it
			}
		}

		// Register the classification timer before spawning. bunSpawn remains the
		// sole timeout-kill owner; this passive timer only snapshots timeout-vs-exit
		// classification and never kills the process itself.
		const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolve) => {
			timeoutHandle = setTimeout(() => {
				resolve({ kind: 'timeout' });
			}, timeout_ms);
		});

		proc = _internals.bunSpawn(command, {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			cwd: executionCwd,
			timeout: timeout_ms,
			killProcessTree: true,
			envOverrides: agentChildEnvOverrides(),
			// A constrained cmd.exe launcher (the Maven wrapper on win32) carries a
			// pre-quoted `call "<abs>" "<arg>"` tail; keep the spawner from
			// re-quoting it into a command line cmd.exe cannot parse. Same pattern
			// as lint.ts / pkg-audit.ts.
			...(isWindowsCommandInterpreterLaunch(command)
				? { windowsVerbatimArguments: true }
				: {}),
		});

		// Race with timeout — but read streams CONCURRENTLY with waiting for exit.
		// Previous code awaited proc.exited first, then read streams. This caused a
		// pipe deadlock: if child output exceeded the OS pipe buffer (~64KB), the child
		// blocked on write, proc.exited never resolved, and the session froze for up
		// to timeout_ms (60s default).
		//
		// Fix: read bounded streams in parallel with exit/timeout, so the pipe is
		// always being drained. readBoundedStream caps memory at MAX_OUTPUT_BYTES
		// per stream, preventing OOM from unbounded test output.
		const stdoutPromise = readBoundedStream(proc.stdout, MAX_OUTPUT_BYTES);
		const stderrPromise = readBoundedStream(proc.stderr, MAX_OUTPUT_BYTES);
		const raceResult = await Promise.race<
			{ kind: 'exit'; exitCode: number } | { kind: 'timeout' }
		>([
			proc.exited.then((exitCode) => ({ kind: 'exit' as const, exitCode })),
			timeoutPromise,
		]);
		timedOutByDeadline = raceResult.kind === 'timeout';
		if (timeoutHandle !== undefined) {
			clearTimeout(timeoutHandle);
			timeoutHandle = undefined;
		}
		const [stdoutResult, stderrResult] = await Promise.all([
			stdoutPromise,
			stderrPromise,
		]);
		const exitCode = raceResult.kind === 'timeout' ? -1 : raceResult.exitCode;

		const duration_ms = Date.now() - startTime;

		// Combine stdout and stderr
		let output = stdoutResult.text;
		if (stderrResult.text) {
			output += (output ? '\n' : '') + stderrResult.text;
		}
		if (vitestJsonOutputPath) {
			try {
				if (fs.existsSync(vitestJsonOutputPath)) {
					const vitestJsonOutput = fs.readFileSync(
						vitestJsonOutputPath,
						'utf-8',
					);
					if (vitestJsonOutput.trim().length > 0) {
						output += (output ? '\n' : '') + vitestJsonOutput;
					}
				}
			} catch {
				// Best-effort read for vitest --outputFile
			}
		}

		// Add truncation notice if either stream was capped
		if (stdoutResult.truncated || stderrResult.truncated) {
			output += '\n... (output truncated at stream read limit)';
		}

		// Parse the output. Phase 3b: route through dispatch by default. The
		// dispatch path delegates to the same `defaultParseTestOutput` switch
		// the legacy path uses, so totals/coveragePercent shape is identical.
		const useDispatchParse = process.env.SWARM_LANG_BACKEND !== 'legacy';
		const parsed = useDispatchParse
			? ((await parseTestOutputViaDispatch(framework, output, executionCwd)) ??
				parseTestOutput(framework, output))
			: parseTestOutput(framework, output);
		const parsedTestCases = parseFrameworkJsonTestResults(framework, output);
		const totals = { ...parsed.totals };
		const { coveragePercent } = parsed;
		if (totals.total === 0 && parsedTestCases.length > 0) {
			for (const entry of parsedTestCases) {
				if (entry.result === 'pass') totals.passed++;
				else if (entry.result === 'fail') totals.failed++;
				else totals.skipped++;
			}
			totals.total = parsedTestCases.length;
		}

		// Determine success based on exit code and failures. A spawn-creation
		// failure (`proc.spawnError`, the bunSpawn value contract — the process
		// never started) is classified ahead of everything else as a launch
		// failure, never a test regression (issue #3039).
		const isTimeout = timedOutByDeadline;
		const spawnFailure = proc.spawnError;
		const nativeTargetObserved = resolvedNativeTarget
			? didExecuteNativeTarget(resolvedNativeTarget, output)
			: true;
		const testPassed =
			exitCode === 0 &&
			!isTimeout &&
			!spawnFailure &&
			totals.failed === 0 &&
			nativeTargetObserved;

		if (testPassed) {
			const result: TestSuccessResult = {
				success: true,
				framework,
				scope,
				command,
				timeout_ms,
				duration_ms,
				totals,
				rawOutput: output,
				outcome: 'pass',
				testCases: parsedTestCases,
			};

			if (coveragePercent !== undefined) {
				result.coveragePercent = coveragePercent;
			}

			result.message = formatPassingMessage(framework, totals, coveragePercent);

			return result;
		} else {
			const result: TestErrorResult = {
				success: false,
				framework,
				scope,
				command,
				timeout_ms,
				duration_ms,
				totals,
				rawOutput: output,
				error: spawnFailure
					? `Test command failed to launch: ${spawnFailure.message}`
					: isTimeout
						? `Tests timed out after ${timeout_ms}ms`
						: !nativeTargetObserved
							? `Native target "${resolvedNativeTarget?.name}" did not execute`
							: `Tests failed with ${totals.failed} failures`,
				message: spawnFailure
					? `${framework} test process could not be started: ${spawnFailure.message} — a launch failure (for example a missing executable or unusable working directory), not a test regression. Check the command, PATH, and cwd instead of the tests.`
					: isTimeout
						? `${framework} tests timed out after ${timeout_ms}ms`
						: !nativeTargetObserved
							? `${framework} did not report the exact requested native target; refusing a false-green 0/0 result`
							: `${framework} tests failed (${totals.failed}/${totals.total} failed)`,
				outcome: spawnFailure || isTimeout ? 'error' : 'regression',
				testCases: parsedTestCases,
			};

			if (coveragePercent !== undefined) {
				result.coveragePercent = coveragePercent;
			}

			return result;
		}
	} catch (error) {
		const duration_ms = Date.now() - startTime;

		return {
			success: false,
			framework,
			scope,
			command,
			timeout_ms,
			duration_ms,
			error:
				error instanceof Error
					? `Execution failed: ${error.message}`
					: 'Execution failed: unknown error',
			outcome: 'error',
		};
	} finally {
		if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
		if (proc?.exitCode === null && !timedOutByDeadline) {
			try {
				if (proc.killTree) await proc.killTree('SIGKILL');
				else proc.kill('SIGKILL');
			} catch {
				// Best-effort cleanup; the process may already have exited.
			}
		}
	}
}

function escapeRegexForMatch(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function didExecuteNativeTarget(
	target: NativeTestTarget,
	output: string,
): boolean {
	if (target.framework === 'go-test') {
		return [
			...output.matchAll(/^\s*--- (?:PASS|FAIL|SKIP):\s+(.+?)(?:\s+\(|$)/gm),
		].some((match) => match[1] === target.name);
	}
	const exactName = escapeRegexForMatch(target.name);
	return new RegExp(
		`(?:Start\\s+\\d+:\\s*|Test\\s+#\\d+:\\s*)${exactName}(?=\\s|$)`,
		'm',
	).test(output);
}

// ============ Source File Discovery ============
const SOURCE_EXTENSIONS = new Set([
	'.ts',
	'.tsx',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs',
	'.py',
	'.rs',
	'.ps1',
	'.psm1',
	// Additional language support (Tier 1 & 2)
	'.go',
	'.java',
	'.kt',
	'.kts',
	'.cs',
	'.c',
	'.h',
	'.cpp',
	'.hpp',
	'.cc',
	'.cxx',
	'.php',
	'.swift',
	'.dart',
	'.rb',
	'.pyi',
]);

const SKIP_DIRECTORIES = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'out',
	'coverage',
	'.next',
	'.nuxt',
	'.cache',
	'vendor',
	'.svn',
	'.hg',
	'__pycache__',
	'.pytest_cache',
	'target',
	// Additional language build/cache directories
	'.gradle',
	'.dart_tool',
	'.build',
	'Pods',
	'bin',
	'obj',
	'.bundle',
	'.tox',
]);

function _findSourceFiles(dir: string, files: string[] = []): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return files;
	}

	// Sort for deterministic order
	entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

	for (const entry of entries) {
		if (SKIP_DIRECTORIES.has(entry)) continue;

		const fullPath = path.join(dir, entry);

		let stat: import('node:fs').Stats;
		try {
			stat = fs.statSync(fullPath);
		} catch {
			continue;
		}

		if (stat.isDirectory()) {
			_findSourceFiles(fullPath, files);
		} else if (stat.isFile()) {
			const ext = path.extname(fullPath).toLowerCase();
			if (SOURCE_EXTENSIONS.has(ext)) {
				files.push(fullPath);
			}
		}
	}

	return files;
}

// ============ Test History Integration ============
interface TestHistoryReport {
	flakyTests: FlakyTestEntry[];
	failureClusters: Array<{
		rootCause: string;
		affectedFiles: string[];
		classification: string;
	}>;
	quarantinedFailures: string[];
}

function normalizeHistoryTestFile(
	testFile: string,
	workingDir: string,
): string {
	const normalized = testFile.replace(/\\/g, '/');
	if (!path.isAbsolute(testFile)) return normalized;
	const relative = path.relative(workingDir, testFile);
	if (relative.startsWith('..') || path.isAbsolute(relative)) {
		return normalized;
	}
	return relative.replace(/\\/g, '/');
}

function combineAggregateResult(
	current: 'pass' | 'fail' | 'skip' | undefined,
	next: 'pass' | 'fail' | 'skip',
): 'pass' | 'fail' | 'skip' {
	if (current === 'fail' || next === 'fail') return 'fail';
	if (current === 'pass' || next === 'pass') return 'pass';
	return 'skip';
}

function recordAndAnalyzeResults(
	result: TestResult,
	testFiles: string[],
	workingDir: string,
	sourceFiles?: string[],
	parsedTestCases?: ParsedTestCaseResult[],
): void {
	if (!result.totals || result.totals.total === 0) return;

	const now = new Date().toISOString();
	const changedFiles = (
		sourceFiles !== undefined ? sourceFiles : testFiles
	).map((f) => f.replace(/\\/g, '/'));

	const aggregateResultsByFile = new Map<string, 'pass' | 'fail' | 'skip'>();
	const validParsedCases =
		parsedTestCases?.filter(
			(parsedCase) =>
				parsedCase.testFile.length > 0 && parsedCase.testName.length > 0,
		) ?? [];

	const allRecords: TestRunRecord[] = [];

	// Collect individual test case records (no I/O)
	for (const parsedCase of validParsedCases) {
		const normalizedTestFile = normalizeHistoryTestFile(
			parsedCase.testFile,
			workingDir,
		);
		allRecords.push({
			timestamp: now,
			taskId: 'auto',
			testFile: normalizedTestFile,
			testName: parsedCase.testName,
			result: parsedCase.result,
			durationMs: parsedCase.durationMs,
			errorMessage: parsedCase.errorMessage,
			stackPrefix: parsedCase.stackPrefix,
			changedFiles,
		});
		aggregateResultsByFile.set(
			normalizedTestFile,
			combineAggregateResult(
				aggregateResultsByFile.get(normalizedTestFile),
				parsedCase.result,
			),
		);
	}

	// Keep aggregate records as a compatibility signal for existing consumers.
	if (aggregateResultsByFile.size === 0) {
		const aggregateResult = result.success ? 'pass' : 'fail';
		for (const testFile of testFiles) {
			aggregateResultsByFile.set(testFile.replace(/\\/g, '/'), aggregateResult);
		}
	}

	// Collect aggregate records (no I/O)
	for (const [testFile, aggregateResult] of aggregateResultsByFile) {
		allRecords.push({
			timestamp: now,
			taskId: 'auto',
			testFile,
			testName: AGGREGATE_TEST_NAME,
			result: aggregateResult,
			durationMs: result.duration_ms || 0,
			changedFiles,
		});
	}

	// Batch write: one read + one write instead of N reads + N writes
	try {
		batchAppendTestRuns(allRecords, workingDir);
	} catch {
		// History recording failure should not block test results
	}
}

function selectHistoryForAnalysis(history: ReturnType<typeof getAllHistory>) {
	const filesWithIndividualRecords = new Set<string>();
	for (const record of history) {
		if (record.testName !== AGGREGATE_TEST_NAME) {
			filesWithIndividualRecords.add(record.testFile.toLowerCase());
		}
	}
	if (filesWithIndividualRecords.size === 0) return history;

	return history.filter(
		(record) =>
			record.testName !== AGGREGATE_TEST_NAME ||
			!filesWithIndividualRecords.has(record.testFile.toLowerCase()),
	);
}

function analyzeFailures(workingDir: string): TestHistoryReport {
	const report: TestHistoryReport = {
		flakyTests: [],
		failureClusters: [],
		quarantinedFailures: [],
	};

	try {
		const history = selectHistoryForAnalysis(getAllHistory(workingDir));
		if (history.length === 0) return report;

		// Detect flaky tests
		report.flakyTests = detectFlakyTests(history);

		// Classify and cluster failures
		const failingResults = history.filter((r) => r.result === 'fail');
		if (failingResults.length > 0) {
			const { clusters } = classifyAndCluster(failingResults, history);
			report.failureClusters = clusters.map((c) => ({
				rootCause: c.rootCause,
				affectedFiles: c.affectedTestFiles,
				classification: c.classification,
			}));
		}

		// Identify quarantined test files
		for (const entry of report.flakyTests) {
			if (entry.isQuarantined) {
				report.quarantinedFailures.push(`${entry.testFile}: ${entry.testName}`);
			}
		}
	} catch {
		// Analysis failure should not block test results
	}

	return report;
}

// ============ Tool Definition ============
export const test_runner: ReturnType<typeof tool> = createSwarmTool({
	description:
		'Run project tests with automatic framework detection for bun, vitest, jest, mocha, pytest, cargo, pester, go test, maven, gradle, dotnet test, ctest, swift test, dart test, rspec, minitest, pest, phpunit, or php-artisan. Returns JSON with success, framework, scope, command, timeout_ms, duration_ms, totals, outcome, and optional coveragePercent, rawOutput, testCases, and message fields. Scope "target" runs one exact Go test/subtest or CTest name via native_target using a workspace-relative package/build directory, with no broad fallback, coverage, or bail. The "targets" array passes framework-native test name patterns to cargo, go-test, maven, gradle, dotnet-test, ctest, and swift-test.',
	args: {
		scope: z
			.enum(['all', 'convention', 'graph', 'impact', 'target'])
			.optional()
			.describe(
				'Test scope: "all" runs the full suite, "convention"/"graph"/"impact" resolve files, and "target" runs one exact Go or CTest native name without file fallback.',
			),
		native_target: z
			.object({
				framework: z.enum(['go-test', 'ctest']),
				name: z.string(),
				path: z.string(),
			})
			.optional()
			.describe(
				'For scope "target": exact framework-native test name plus a workspace-relative package/build directory. Absolute paths, traversal, coverage, bail, and broad fallback are rejected.',
			),
		files: z
			.array(z.string().min(1).max(MAX_FILE_PATH_LENGTH))
			.max(MAX_RAW_FILE_ENTRIES)
			.optional()
			.describe(
				'Specific files to test. For "convention", pass source files or direct test files. For "graph" and "impact", pass source files only.',
			),
		targets: z
			.array(z.string())
			.optional()
			.describe(
				"Framework-native test names or patterns to filter which tests run. Supported by cargo, go-test, maven, gradle, dotnet-test, ctest, and swift-test. Each entry is passed as-is to the framework's native filter flag. Targets only filter a files-driven selection — provide a non-empty files array for the convention, graph, and impact scopes; targets alone cannot drive discovery.",
			),
		coverage: z
			.boolean()
			.optional()
			.describe('Enable coverage reporting if supported'),
		bail: z
			.boolean()
			.optional()
			.describe(
				'Stop running tests after the first failure. Default false. Note: coverage may be incomplete when bail=true with coverage=true.',
			),
		timeout_ms: z
			.number()
			.int()
			.min(1)
			.default(DEFAULT_TIMEOUT_MS)
			.describe('Timeout in milliseconds (default 60000, max 300000)'),
		working_directory: z
			.string()
			.optional()
			.describe(
				'Explicit project root directory. When provided, tests run relative to this path instead of the plugin context directory. Use this when CWD differs from the actual project root.',
			),
	},
	async execute(args: unknown, directory: string): Promise<string> {
		// Resolve effective directory: explicit working_directory > injected directory
		let workingDirInput: string | undefined;
		if (args && typeof args === 'object') {
			const obj = args as Record<string, unknown>;
			workingDirInput =
				typeof obj.working_directory === 'string'
					? obj.working_directory
					: undefined;
		}
		const dirResult = resolveWorkingDirectory(workingDirInput, directory);
		if (!dirResult.success) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: dirResult.message,
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}
		// resolveWorkingDirectory already validated via realpathSync — use directly
		const workingDir = dirResult.directory;
		// Validate workingDir to prevent path traversal, injection, and abuse
		// Length check FIRST — before any regex operations (defense against ReDoS)
		if (workingDir.length > 4096) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: 'Invalid working directory',
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}
		// Reject UNC paths (\\server\share, //server/share) and Windows device paths (\\.\ or \\?\)
		if (/^[/\\]{2}/.test(workingDir)) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: 'Invalid working directory',
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}
		if (containsControlChars(workingDir)) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: 'Invalid working directory',
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}
		if (containsPathTraversal(workingDir)) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: 'Invalid working directory',
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}
		// Validate arguments
		if (!validateArgs(args)) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope: 'all',
				error: 'Invalid arguments',
				message:
					'scope must be "all", "convention", "graph", "impact", or "target"; files and targets must be string arrays with safe values; target scope requires one valid native_target and cannot be combined with files, coverage, or bail',
				outcome: 'error',
			};
			return JSON.stringify(errorResult, null, 2);
		}

		const scope = args.scope || 'all';
		let nativeTarget: NativeTestTarget | undefined;
		let nativeExecutionDirectory = workingDir;
		let nativeHistoryPath: string | undefined;
		if (scope === 'target') {
			const resolvedTarget = resolveNativeTarget(
				args.native_target!,
				workingDir,
			);
			if (!resolvedTarget.success) {
				return JSON.stringify(
					{
						success: false,
						framework: args.native_target!.framework,
						scope,
						error: resolvedTarget.error,
						outcome: 'error',
					} satisfies TestErrorResult,
					null,
					2,
				);
			}
			nativeTarget = resolvedTarget.target;
			nativeExecutionDirectory = resolvedTarget.executionDirectory;
			nativeHistoryPath = resolvedTarget.historyPath;
		}

		// Guard 1: scope === 'all' requires explicit opt-in via SWARM_ALLOW_FULL_SUITE env var
		// Rationale: Full-suite output is one of the largest SSE payloads the swarm produces.
		// Opencode's SSE pipeline has known issues with large payloads causing session wedge,
		// memory leaks, and OOM crashes (anomalyco/opencode #17977, #15645, #17908).
		// This guard ensures full-suite runs are a deliberate architect decision, not accidental.
		//
		// IMPORTANT: The error message must NOT instruct the caller how to bypass.
		// LLMs follow such instructions literally, defeating the guard entirely.
		// Use SWARM_ALLOW_FULL_SUITE=1 env var only — the legacy allow_full_suite
		// arg was removed (it was never read by this guard).
		if (scope === 'all') {
			if (!process.env.SWARM_ALLOW_FULL_SUITE) {
				const errorResult: TestErrorResult = {
					success: false,
					framework: 'none',
					scope: 'all',
					error:
						'scope "all" is blocked for agent use. Use scope "convention" with specific test files, or scope "graph" with up to 50 normalized source files.',
					message:
						'The full test suite is blocked in agent context. Use scope "convention" with specific test files, or scope "graph" with up to 50 normalized source files. Example: { scope: "graph", files: ["src/tools/test-runner.ts"] }',
					outcome: 'error',
				};
				return JSON.stringify(errorResult, null, 2);
			}
			// Allow through — env opt-in confirmed
		}

		// Hard guard: convention, graph, and impact scopes require a non-empty
		// files array to prevent unsafe full-project discovery (issue #3041).
		// `targets` alone cannot substitute: the schema documents targets as a
		// filter over a files-driven selection, and command builders for
		// file-based frameworks (bun, jest, vitest, mocha, pytest, ...) ignore
		// targets entirely, so a targets-only call there would silently run the
		// FULL suite — the exact hazard this guard exists to prevent.
		// Targets-only calls always errored downstream before (with a
		// misleading files-centric message), so rejecting them up front is not
		// a regression.
		if (
			(scope === 'convention' || scope === 'graph' || scope === 'impact') &&
			(!args.files || args.files.length === 0)
		) {
			const errorResult: TestErrorResult = {
				success: false,
				framework: 'none',
				scope,
				error:
					'scope "convention", "graph", and "impact" require a non-empty files array - targets only filter which tests run and cannot substitute for files (omitting files causes unsafe full-project discovery)',
				message:
					'When using scope "convention", "graph", or "impact", provide at least one source or direct-test file in "files"; "targets" only filter which tests run within that selection and cannot drive discovery on their own. Example: { scope: "convention", files: ["tests/test_calc.py"] }',
				outcome: 'error',
				resolution: makeResolution(scope, scope, [], [], 'skip', workingDir),
			};
			return JSON.stringify(errorResult, null, 2);
		}

		const _files = args.files || [];
		const coverage = args.coverage || false;
		const bail = args.bail || false;
		const timeout_ms = Math.min(
			args.timeout_ms || DEFAULT_TIMEOUT_MS,
			MAX_TIMEOUT_MS,
		);

		// Detect the test framework. Phase 3b of language-agnostic refactor:
		// DISPATCH IS THE DEFAULT. `SWARM_LANG_BACKEND=legacy` opts out for
		// one release as a rollback path. The dispatch + legacy paths share
		// the same buildTestCommand and parseTestOutput logic (the legacy
		// switches in this file delegate to `defaultBuildTestCommand` /
		// `defaultParseTestOutput` in `src/lang/default-backend.ts` — single
		// source of truth).
		//
		// Dispatch+legacy composition: when dispatch returns `'none'`, fall
		// through to the legacy switch as a backstop. This:
		//   - Covers languages with no profile (PowerShell/Pester).
		//   - Recovers the legacy permissive behavior for Python projects
		//     where pytest is declared in pyproject.toml but not on PATH at
		//     plugin-load time (venv not activated).
		//   - Recovers Rust projects where Cargo.toml lacks
		//     `[dev-dependencies]` content but the manifest still warrants
		//     cargo test.
		// The parity test
		// (`tests/unit/tools/test-runner-dispatch-parity.test.ts`) asserts
		// no FALSE POSITIVES — dispatch never returns a non-'none' framework
		// the legacy detection disagrees with.
		const useDispatch = process.env.SWARM_LANG_BACKEND !== 'legacy';
		let framework: TestFramework;
		if (nativeTarget) {
			framework = nativeTarget.framework;
		} else if (useDispatch) {
			framework = await detectTestFrameworkViaDispatch(workingDir);
			if (framework === 'none') {
				framework = await detectTestFramework(workingDir, _files);
			}
		} else {
			framework = await detectTestFramework(workingDir, _files);
		}

		if (framework === 'none') {
			const result: TestErrorResult = {
				success: false,
				framework: 'none',
				scope,
				error: 'No test framework detected',
				message:
					'No supported test framework found. Install bun, vitest, jest, mocha, pytest, cargo, pester, or a supported language test runner (go test, maven, gradle, dotnet test, ctest, swift test, dart test, rspec, minitest).',
				totals: {
					passed: 0,
					failed: 0,
					skipped: 0,
					total: 0,
				},
				outcome: 'error',
				...(scope === 'graph' || scope === 'impact'
					? {
							resolution: makeResolution(
								scope,
								scope,
								[],
								[],
								'skip',
								workingDir,
							),
						}
					: {}),
			};
			return JSON.stringify(result, null, 2);
		}

		// For projects with a nested module layout, run the command from the
		// module directory that owns the build manifest. This applies only when
		// the project root itself has no manifest (resolveNested{Maven,Gradle}
		// ModuleDir — the same gates detectTestFramework's nested fallbacks use)
		// and the scope is not 'target': scope:'target' native execution remains
		// rooted at the project root because runTests resolves native targets
		// against the cwd argument. When the root already contains a pom.xml
		// (aggregator reactor) or a Gradle build file, execution stays at the
		// root.
		// Convention-scope note: when Java test files are resolved but no
		// targets are provided, runTests derives -Dtest/<Class> selectors from
		// the resolved test files (#3072 R1) — explicit targets keep precedence,
		// and a selection containing non-class files still returns the
		// class-based structured error. A file-less run needs scope:'all'
		// (convention/graph/impact without files are rejected by the guard
		// above — targets cannot substitute); scope:'all' with no files uses the
		// one-level nested module probe to pick the module dir.
		if (scope !== 'target' && framework === 'maven') {
			const mavenModuleDir = resolveNestedMavenModuleDir(workingDir, _files);
			if (mavenModuleDir) {
				nativeExecutionDirectory = mavenModuleDir;
			}
		} else if (scope !== 'target' && framework === 'gradle') {
			const gradleModuleDir = resolveNestedGradleModuleDir(workingDir, _files);
			if (gradleModuleDir) {
				nativeExecutionDirectory = gradleModuleDir;
			}
		}

		// Handle different scopes: 'convention' accepts direct test files or source-file discovery;
		// 'graph' and 'impact' accept source files only; 'all' skips discovery entirely.
		let testFiles: string[] = [];
		let graphFallbackReason: string | undefined;
		let effectiveScope: TestScope = scope;
		let selectionEstimate:
			| Awaited<ReturnType<typeof estimateFanOut>>
			| undefined;
		let selectionCacheStatus: ImpactCacheStatus | undefined;
		let selectionSourceFiles: string[] = [];

		// scope "all" — skip file discovery, let the test framework run its full suite
		if (scope === 'target') {
			// Native targets are already bounded to one exact framework-native name.
		} else if (scope === 'all') {
			// effectiveScope is already 'all', testFiles stays empty
			// Fall through to runTests which handles empty files for scope 'all'
		} else if (scope === 'convention') {
			const directTestFiles = _files.filter((file) =>
				isConventionTestFilePath(file),
			);
			const sourceFiles = _files.filter((file) => {
				if (directTestFiles.includes(file)) return false;
				const ext = path.extname(file).toLowerCase();
				return SOURCE_EXTENSIONS.has(ext);
			});
			const invalidFiles = _files.filter(
				(file) =>
					!directTestFiles.includes(file) && !sourceFiles.includes(file),
			);

			if (directTestFiles.length === 0 && sourceFiles.length === 0) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error:
						'Provided files contain no recognized source files or direct test files',
					message:
						'The files array must contain at least one source file with a recognized extension (.ts, .tsx, .js, .jsx, .py, .rs, .ps1, etc.) or a direct test file in a supported test location/naming convention.',
					outcome: 'error',
				};
				return JSON.stringify(errorResult, null, 2);
			}

			if (invalidFiles.length > 0) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error:
						'Provided files include entries that are neither recognized source files nor direct test files',
					message: `These files are not valid for targeted test discovery: ${invalidFiles.join(', ')}`,
					outcome: 'error',
				};
				return JSON.stringify(errorResult, null, 2);
			}

			selectionSourceFiles = normalizeSelectionFiles(_files, workingDir);

			// Guard: Reject when too many source files would cause fan-out to many test files.
			// Direct test files are exempt — they are explicitly named and don't fan out.
			if (sourceFiles.length > MAX_SAFE_SOURCE_FILES) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error: `scope "convention" accepts at most ${MAX_SAFE_SOURCE_FILES} source file for discovery (got ${sourceFiles.length}). Treat this as SKIP without retry.`,
					message: `Too many source files for scope "convention" discovery (${sourceFiles.length} provided, limit is ${MAX_SAFE_SOURCE_FILES}). Call test_runner once per source file, or pass direct test file paths instead of source files.`,
					outcome: 'scope_exceeded',
					resolution: makeResolution(
						scope,
						scope,
						selectionSourceFiles,
						[],
						'scope_exceeded',
						workingDir,
					),
				};
				return JSON.stringify(errorResult, null, 2);
			}

			testFiles = [
				...directTestFiles,
				...getTestFilesFromConvention(sourceFiles, workingDir),
			].filter((file, index, items) => items.indexOf(file) === index);
		} else if (scope === 'graph') {
			// Try to find related tests via import analysis. Files are always
			// present here (the guard above rejects an empty files array before
			// discovery), so the defaulted `_files` array is never empty on
			// this path.
			const sourceFiles = normalizeSelectionFiles(
				_files.filter((f) => {
					if (isConventionTestFilePath(f)) {
						return false;
					}
					const ext = path.extname(f).toLowerCase();
					return SOURCE_EXTENSIONS.has(ext);
				}),
				workingDir,
			);
			selectionSourceFiles = sourceFiles;

			// Guard: reject when none of the provided files is a recognized
			// source file. Files are always present here (the guard above
			// rejects an empty files array before discovery), so this only
			// fires when every entry was non-source.
			if (sourceFiles.length === 0) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error:
						'Provided files contain no source files with recognized extensions',
					message:
						'The files array for scope "graph" must contain at least one source file with a recognized extension (.ts, .tsx, .js, .jsx, .py, .rs, .ps1, etc.). Direct test files belong in scope "convention".',
					outcome: 'error',
					resolution: makeResolution(scope, scope, [], [], 'skip', workingDir),
				};
				return JSON.stringify(errorResult, null, 2);
			}

			// Bound only the normalized source-input traversal. The final decision is
			// made after resolving and deduplicating test files.
			if (sourceFiles.length > MAX_SAFE_TEST_FILES) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error: `scope "graph" accepts at most ${MAX_SAFE_TEST_FILES} normalized source files (got ${sourceFiles.length}). Treat this as SKIP without retry.`,
					message: `Too many source files for scope "graph" (${sourceFiles.length} provided, limit is ${MAX_SAFE_TEST_FILES}).`,
					outcome: 'scope_exceeded',
					resolution: makeResolution(
						scope,
						scope,
						sourceFiles,
						[],
						'scope_exceeded',
						workingDir,
					),
				};
				return JSON.stringify(errorResult, null, 2);
			}

			selectionEstimate = await estimateFanOut(sourceFiles, workingDir);
			selectionCacheStatus = cacheStatusForAdvisory(
				getImpactCacheStatus(workingDir, { verify: false }).status,
			);

			// Try graph-based discovery via imports (best effort)
			const graphTestFiles = await getTestFilesFromGraph(
				sourceFiles,
				workingDir,
				MAX_SAFE_TEST_FILES + 1,
			);
			if (graphTestFiles.length > 0) {
				testFiles = graphTestFiles;
			} else {
				// Fallback to convention with clear reason
				graphFallbackReason =
					'imports resolution returned no results, falling back to convention';
				effectiveScope = 'convention';
				testFiles = getTestFilesFromConvention(sourceFiles, workingDir).slice(
					0,
					MAX_SAFE_TEST_FILES + 1,
				);
			}
		} else if (scope === 'impact') {
			// Impact scope: use test-impact analyzer to find tests covering changed files.
			// Files are always present here (the guard above rejects an empty
			// files array before discovery).
			const sourceFiles = normalizeSelectionFiles(
				_files.filter((f) => {
					if (isConventionTestFilePath(f)) {
						return false;
					}
					const ext = path.extname(f).toLowerCase();
					return SOURCE_EXTENSIONS.has(ext);
				}),
				workingDir,
			);
			selectionSourceFiles = sourceFiles;

			if (sourceFiles.length === 0) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error:
						'Provided files contain no source files with recognized extensions',
					message:
						'The files array for scope "impact" must contain at least one source file with a recognized extension (.ts, .tsx, .js, .jsx, .py, .rs, .ps1, etc.). Direct test files belong in scope "convention".',
					outcome: 'error',
					resolution: makeResolution(scope, scope, [], [], 'skip', workingDir),
				};
				return JSON.stringify(errorResult, null, 2);
			}

			// Bound only the normalized source-input traversal. The final decision is
			// made after resolving and deduplicating test files.
			if (sourceFiles.length > MAX_SAFE_TEST_FILES) {
				const errorResult: TestErrorResult = {
					success: false,
					framework,
					scope,
					error: `scope "impact" accepts at most ${MAX_SAFE_TEST_FILES} normalized source files (got ${sourceFiles.length}). Treat this as SKIP without retry.`,
					message: `Too many source files for scope "impact" (${sourceFiles.length} provided, limit is ${MAX_SAFE_TEST_FILES}).`,
					outcome: 'scope_exceeded',
					resolution: makeResolution(
						scope,
						scope,
						sourceFiles,
						[],
						'scope_exceeded',
						workingDir,
					),
				};
				return JSON.stringify(errorResult, null, 2);
			}

			selectionEstimate = await estimateFanOut(sourceFiles, workingDir);
			try {
				const impactLoad = await loadImpactMapForImpactScope(workingDir);
				selectionCacheStatus = impactLoad.status;
				const impactResult = await _internals.analyzeImpact(
					sourceFiles,
					workingDir,
					MAX_SAFE_TEST_FILES + 1,
					impactLoad.map,
				);
				if (impactResult.budgetExceeded) {
					const resolution = makeResolution(
						scope,
						scope,
						sourceFiles,
						impactResult.impactedTests,
						'scope_exceeded',
						workingDir,
						{
							estimate: selectionEstimate,
							cacheStatus: selectionCacheStatus,
						},
					);
					const errorResult: TestErrorResult = {
						success: false,
						framework,
						scope,
						error: 'Budget exceeded during impact analysis',
						message: `Impact analysis exceeded safe budget of ${MAX_SAFE_TEST_FILES} test files.`,
						outcome: 'scope_exceeded',
						resolution,
						...resolutionFields(resolution),
					};
					return JSON.stringify(errorResult, null, 2);
				}
				if (impactResult.impactedTests.length > 0) {
					// Convert absolute paths from impact map to relative paths for test framework
					testFiles = impactResult.impactedTests.map((testPath) => {
						if (!path.isAbsolute(testPath)) return testPath;
						const relativePath = path.relative(workingDir, testPath);
						return path.isAbsolute(relativePath) ? testPath : relativePath;
					});
				} else {
					// Cold start: no impact map or no matches — fall back to graph scope
					graphFallbackReason =
						'no impacted tests found via impact analysis, falling back to graph';
					effectiveScope = 'graph';
					const graphTestFiles = await getTestFilesFromGraph(
						sourceFiles,
						workingDir,
						MAX_SAFE_TEST_FILES + 1,
					);
					if (graphTestFiles.length > 0) {
						testFiles = graphTestFiles;
					} else {
						graphFallbackReason =
							'imports resolution returned no results, falling back to convention';
						effectiveScope = 'convention';
						testFiles = getTestFilesFromConvention(
							sourceFiles,
							workingDir,
						).slice(0, MAX_SAFE_TEST_FILES + 1);
					}
				}
			} catch {
				// Impact analysis failed — fall back to graph scope
				graphFallbackReason = 'impact analysis failed, falling back to graph';
				effectiveScope = 'graph';
				const graphTestFiles = await getTestFilesFromGraph(
					sourceFiles,
					workingDir,
					MAX_SAFE_TEST_FILES + 1,
				);
				if (graphTestFiles.length > 0) {
					testFiles = graphTestFiles;
				} else {
					graphFallbackReason =
						'imports resolution returned no results, falling back to convention';
					effectiveScope = 'convention';
					testFiles = getTestFilesFromConvention(sourceFiles, workingDir).slice(
						0,
						MAX_SAFE_TEST_FILES + 1,
					);
				}
			}
		}

		if (scope === 'convention' || scope === 'graph' || scope === 'impact') {
			testFiles = normalizeSelectionFiles(testFiles, workingDir);
		}

		// Guard: Reject when source files resolve to zero test files (prevents accidental full-suite run)
		// Skip for scope 'all' — full-suite execution deliberately has no file filter
		// Skip when targets are provided — framework-native filters handle test selection
		if (
			scope !== 'all' &&
			scope !== 'target' &&
			testFiles.length === 0 &&
			!(args.targets && args.targets.length > 0)
		) {
			const baseMessage =
				'No matching test files found for the provided source files. Check that test files exist with matching naming conventions (.spec.*, .test.*, .Tests.ps1, __tests__/, tests/, test/, spec/).';
			const resolution = makeResolution(
				scope,
				effectiveScope,
				selectionSourceFiles,
				[],
				'skip',
				workingDir,
				{
					estimate: selectionEstimate,
					cacheStatus: selectionCacheStatus,
					fallbackReason: graphFallbackReason,
				},
			);
			const errorResult: TestErrorResult = {
				success: false,
				framework,
				scope: effectiveScope,
				error: 'Provided source files resolved to zero test files',
				message: graphFallbackReason
					? `${baseMessage} (${graphFallbackReason})`
					: baseMessage,
				outcome:
					scope === 'impact' || scope === 'graph'
						? 'no_impacted_tests'
						: 'skip',
				...(scope === 'graph' && { attempted_scope: 'graph' }),
				...(scope === 'impact' && { attempted_scope: 'graph' }),
				resolution,
				...resolutionFields(resolution),
			};
			return JSON.stringify(errorResult, null, 2);
		}

		// Guard 2: Reject execution when resolved test-file count exceeds safe maximum
		// Skip for scope 'all' — full-suite has no resolved file list
		if (
			scope !== 'all' &&
			scope !== 'target' &&
			testFiles.length > MAX_SAFE_TEST_FILES
		) {
			// List first few resolved filenames for debugging
			const sampleFiles = testFiles.slice(0, 5);
			const resolution = makeResolution(
				scope,
				effectiveScope,
				selectionSourceFiles,
				testFiles,
				'scope_exceeded',
				workingDir,
				{
					estimate: selectionEstimate,
					cacheStatus: selectionCacheStatus,
					fallbackReason: graphFallbackReason,
				},
			);
			const errorResult: TestErrorResult = {
				success: false,
				framework,
				scope: effectiveScope,
				error: `Resolved test file count (${testFiles.length}) exceeds safe maximum (${MAX_SAFE_TEST_FILES})`,
				message: `Too many test files resolved (${testFiles.length}). Maximum allowed is ${MAX_SAFE_TEST_FILES}. Treat this as SKIP without retry. Provide more specific source files to narrow down test scope. First few resolved: ${sampleFiles.join(', ')}`,
				outcome: 'scope_exceeded',
				resolution,
				...resolutionFields(resolution),
			};
			return JSON.stringify(errorResult, null, 2);
		}

		// Run the tests
		const result = await runTests(
			framework,
			effectiveScope,
			testFiles,
			coverage,
			timeout_ms,
			nativeExecutionDirectory,
			bail,
			args.targets,
			nativeTarget,
		);
		if (scope === 'convention' || scope === 'graph' || scope === 'impact') {
			const resolution = makeResolution(
				scope,
				effectiveScope,
				selectionSourceFiles,
				testFiles,
				'execute',
				workingDir,
				{
					estimate: selectionEstimate,
					cacheStatus: selectionCacheStatus,
					fallbackReason: graphFallbackReason,
				},
			);
			result.resolution = resolution;
			Object.assign(result, resolutionFields(resolution));
		}

		// Record results to history and analyze failures
		const historyTestFiles = nativeTarget
			? [formatNativeHistoryTestFile(nativeTarget, nativeHistoryPath!)]
			: testFiles;
		recordAndAnalyzeResults(
			result,
			historyTestFiles,
			workingDir,
			nativeTarget ? [] : _files.length > 0 ? _files : undefined,
			result.testCases,
		);

		// If test failed, add failure analysis to the result message
		let historyReport: TestHistoryReport | undefined;
		if (!result.success && result.totals && result.totals.failed > 0) {
			historyReport = analyzeFailures(workingDir);
			if (historyReport.quarantinedFailures.length > 0) {
				result.message =
					(result.message || '') +
					` | QUARANTINED (flaky): ${historyReport.quarantinedFailures.join(', ')}`;
			}
			if (historyReport.failureClusters.length > 0) {
				const clusterSummary = historyReport.failureClusters
					.slice(0, 3)
					.map((c) => `${c.classification}: ${c.rootCause.substring(0, 80)}`)
					.join('; ');
				result.message = `${result.message || ''} | FAILURE ANALYSIS: ${clusterSummary}`;
			}
		}

		// Add graph fallback message if applicable
		if (graphFallbackReason && result.message) {
			result.message = `${result.message} (${graphFallbackReason})`;
		}

		// Warn when bail stopped tests early and coverage was requested
		if (bail && coverage && result.message) {
			result.message = `${result.message} (coverage may be incomplete: bail=true stopped early)`;
		}

		return JSON.stringify(result, null, 2);
	},
});

export const _internals: {
	analyzeImpact: typeof analyzeImpact;
	loadImpactMap: typeof loadImpactMap;
	loadImpactMapWithStatus: typeof loadImpactMapWithStatus;
	getImpactCacheStatus: typeof getImpactCacheStatus;
	isCommandAvailable: typeof isCommandAvailable;
	existsSync: typeof fs.existsSync;
	readdirSync: typeof fs.readdirSync;
	readFileSync: typeof fs.readFileSync;
	realpathSync: typeof fs.realpathSync;
	resolveLocalNodeTool: typeof resolveLocalNodeTool;
	bunSpawn: typeof bunSpawn;
	buildNativeTargetCommand: typeof buildNativeTargetCommand;
	formatNativeHistoryTestFile: typeof formatNativeHistoryTestFile;
	selectHistoryForAnalysis: typeof selectHistoryForAnalysis;
	AGGREGATE_TEST_NAME: typeof AGGREGATE_TEST_NAME;
} = {
	analyzeImpact,
	loadImpactMap,
	loadImpactMapWithStatus,
	getImpactCacheStatus,
	isCommandAvailable,
	existsSync: fs.existsSync,
	readdirSync: fs.readdirSync,
	readFileSync: fs.readFileSync,
	realpathSync: fs.realpathSync,
	resolveLocalNodeTool,
	bunSpawn,
	buildNativeTargetCommand,
	formatNativeHistoryTestFile,
	selectHistoryForAnalysis,
	AGGREGATE_TEST_NAME,
};
