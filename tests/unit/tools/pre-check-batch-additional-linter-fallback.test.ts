/**
 * Regression tests: pre_check_batch's lint component must fall back to the
 * additional language linters (ruff, clippy, golangci-lint, ...) when no
 * JS/TS linter resolves — parity with the lint tool's own fallback in
 * src/tools/lint.ts (detectResolvedLinter → detectAdditionalLinter →
 * runAdditionalLint).
 *
 * Field incident (consumer project, 2026-12-11): a Python project with
 * [tool.ruff] in pyproject.toml and ruff on PATH always reported
 * `lint: { ran: false, error: 'No linter found (biome or eslint)' }`. The
 * batch's lint evidence was dead weight on non-JS/TS projects and the
 * architect had to gather ruff proofs manually via the lint tool.
 *
 * Scope guard (misattribution falsified in the field): lint is
 * informational-only for gates_passed in this batch — a missing or failing
 * linter never flips the gate. The integration test pins that invariant
 * alongside the fallback so the two properties cannot be conflated again.
 *
 * Hermeticity: all dependencies are injected through the pre-check-batch
 * `_internals` seam (captured at module scope, restored in afterEach) —
 * no mock.module registrations in this file.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	type PreCheckBatchInput,
	runPreCheckBatch,
} from '../../../src/tools/pre-check-batch';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

// ---- seam capture (module scope, restored in afterEach) ----
const realRunLintWrapped = _internals.runLintWrapped;
const realDetectResolvedLinter = _internals.detectResolvedLinter;
const realDetectAdditionalLinter = _internals.detectAdditionalLinter;
const realRunAdditionalLint = _internals.runAdditionalLint;
const realRunLintOnFiles = _internals.runLintOnFiles;
const realRunSecretscanWrapped = _internals.runSecretscanWrapped;
const realRunSastScanWrapped = _internals.runSastScanWrapped;
const realRunQualityBudgetWrapped = _internals.runQualityBudgetWrapped;

const NO_LINTER_MESSAGE =
	'No linter found (biome, eslint, or a supported language linter: ruff, cargo clippy, golangci-lint, checkstyle, ktlint, dotnet format, cppcheck, swiftlint, dart analyze, rubocop, phpstan, pint, php-cs-fixer, phpcs)';

function createTempDir(): string {
	// canonicalMkdtemp resolves symlinks so a chdir'd cwd compares equal (macOS).
	return canonicalMkdtemp('pre-check-additional-linter-');
}

/** Python project fixture: pyproject.toml with a [tool.ruff] section. */
function writeRuffProject(dir: string): void {
	fs.writeFileSync(
		path.join(dir, 'pyproject.toml'),
		'[project]\nname = "fixture"\n\n[tool.ruff]\nline-length = 100\n',
	);
	fs.writeFileSync(path.join(dir, 'sim.py'), 'x = 1\n');
}

/** Inject a passing additional-linter run returning the given result. */
function injectRuffFallback(result: {
	success: boolean;
	exitCode: number;
	output: string;
	error?: string;
}): ReturnType<typeof mock> {
	_internals.detectResolvedLinter = async () => null;
	_internals.detectAdditionalLinter = mock(() => 'ruff' as const);
	const runAdditionalLint = mock(async () => ({
		success: result.success,
		mode: 'check' as const,
		linter: 'ruff' as const,
		command: ['ruff', 'check', '.'],
		exitCode: result.exitCode,
		output: result.output,
		...(result.error ? { error: result.error } : {}),
	}));
	_internals.runAdditionalLint =
		runAdditionalLint as unknown as typeof _internals.runAdditionalLint;
	return runAdditionalLint;
}

describe('pre_check_batch additional-linter fallback (lint parity)', () => {
	let tempDir: string;
	let originalCwd: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		tempDir = createTempDir();
		process.chdir(tempDir);
		// Defensive: another test file in the same process may have replaced
		// the wrapper through the seam. These tests exercise the REAL
		// runLintWrapped with only its dependencies injected.
		_internals.runLintWrapped = realRunLintWrapped;
	});

	afterEach(() => {
		_internals.runLintWrapped = realRunLintWrapped;
		_internals.detectResolvedLinter = realDetectResolvedLinter;
		_internals.detectAdditionalLinter = realDetectAdditionalLinter;
		_internals.runAdditionalLint = realRunAdditionalLint;
		_internals.runLintOnFiles = realRunLintOnFiles;
		_internals.runSecretscanWrapped = realRunSecretscanWrapped;
		_internals.runSastScanWrapped = realRunSastScanWrapped;
		_internals.runQualityBudgetWrapped = realRunQualityBudgetWrapped;
		process.chdir(originalCwd);
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test('no JS/TS linter + ruff project → runs ruff project-wide (lint-tool parity)', async () => {
		writeRuffProject(tempDir);
		const runAdditionalLint = injectRuffFallback({
			success: true,
			exitCode: 0,
			output: '',
		});

		const result = await _internals.runLintWrapped(undefined, tempDir);

		expect(result.ran).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.result?.linter).toBe('ruff');
		expect(runAdditionalLint).toHaveBeenCalledTimes(1);
		expect(runAdditionalLint).toHaveBeenCalledWith(
			'ruff',
			'check',
			tempDir,
			undefined,
		);
	});

	test('file-scoped batch on a ruff project still produces lint evidence (field incident shape)', async () => {
		// The field incident was file-scoped: pre_check_batch ran with a
		// changed-files list. Additional linters have no per-file mode, so the
		// fallback runs the project-wide check instead of dying with ran:false.
		writeRuffProject(tempDir);
		const runAdditionalLint = injectRuffFallback({
			success: true,
			exitCode: 0,
			output: '',
		});

		const result = await _internals.runLintWrapped(['sim.py'], tempDir);

		expect(result.ran).toBe(true);
		expect(result.result?.linter).toBe('ruff');
		expect(runAdditionalLint).toHaveBeenCalledWith(
			'ruff',
			'check',
			tempDir,
			undefined,
		);
	});

	test('no linter at all → ran:false with the full language-linter message', async () => {
		writeRuffProject(tempDir);
		_internals.detectResolvedLinter = async () => null;
		const detectAdditionalLinter = mock(() => null);
		_internals.detectAdditionalLinter = detectAdditionalLinter;

		const result = await _internals.runLintWrapped(undefined, tempDir);

		// The fallback must have been consulted (fails without the fallback).
		expect(detectAdditionalLinter).toHaveBeenCalledWith(tempDir);
		expect(result.ran).toBe(false);
		expect(result.error).toBe(NO_LINTER_MESSAGE);
	});

	test('abortSignal is forwarded to runAdditionalLint', async () => {
		writeRuffProject(tempDir);
		const runAdditionalLint = injectRuffFallback({
			success: true,
			exitCode: 0,
			output: '',
		});
		const controller = new AbortController();

		await _internals.runLintWrapped(
			undefined,
			tempDir,
			undefined,
			controller.signal,
		);

		expect(runAdditionalLint).toHaveBeenCalledWith(
			'ruff',
			'check',
			tempDir,
			controller.signal,
		);
	});

	test('runAdditionalLint throwing yields the catch shape (ran:true with error)', async () => {
		writeRuffProject(tempDir);
		injectRuffFallback({ success: true, exitCode: 0, output: '' });
		_internals.runAdditionalLint = (async () => {
			throw new Error('ruff exploded');
		}) as unknown as typeof _internals.runAdditionalLint;

		const result = await _internals.runLintWrapped(undefined, tempDir);

		expect(result.ran).toBe(true);
		expect(result.error).toBe('ruff exploded');
		expect(result.result).toBeUndefined();
	});

	test('runAdditionalLint failure result flows through unchanged', async () => {
		writeRuffProject(tempDir);
		injectRuffFallback({
			success: false,
			exitCode: 1,
			output: 'sim.py:1:1: F401',
			error: 'ruff check found issues',
		});

		const result = await _internals.runLintWrapped(undefined, tempDir);

		expect(result.ran).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.result?.success).toBe(false);
		expect(result.result?.linter).toBe('ruff');
	});

	test('resolved JS/TS linter wins — additional-linter fallback never fires', async () => {
		// Precedence parity with the lint tool: biome/eslint resolution stays
		// the primary path; the fallback is strictly a last resort.
		writeRuffProject(tempDir);
		_internals.detectResolvedLinter = async () => ({
			linter: 'biome' as const,
			executable: 'biome',
			argsPrefix: [],
			displayPrefix: ['biome'],
			source: 'legacy-test-probe' as const,
		});
		const detectAdditionalLinter = mock(() => 'ruff' as const);
		_internals.detectAdditionalLinter = detectAdditionalLinter;
		const runLintOnFiles = mock(async () => ({
			success: true,
			mode: 'check' as const,
			linter: 'biome' as const,
			command: ['biome', 'check', 'sim.py'],
			exitCode: 0,
			output: '',
		}));
		_internals.runLintOnFiles =
			runLintOnFiles as unknown as typeof _internals.runLintOnFiles;

		const result = await _internals.runLintWrapped(['sim.py'], tempDir);

		expect(result.ran).toBe(true);
		expect(result.result?.linter).toBe('biome');
		expect(runLintOnFiles).toHaveBeenCalledTimes(1);
		expect(detectAdditionalLinter).not.toHaveBeenCalled();
	});

	test('ruff findings keep gates_passed true — lint stays informational-only', async () => {
		// Pins the field-falsified invariant: the lint component (including
		// its additional-linter results) never gates the batch. A failing
		// ruff run surfaces as evidence, not as a gate flip.
		writeRuffProject(tempDir);
		injectRuffFallback({
			success: false,
			exitCode: 1,
			output: 'sim.py:1:1: F401 [*] `x` imported but unused',
			error: 'ruff check found issues',
		});

		// Passing wrappers for the three siblings so the batch completes and
		// the lint semantics are observable in isolation.
		_internals.runSecretscanWrapped = (async () => ({
			ran: true,
			result: {
				scan_dir: tempDir,
				findings: [],
				count: 0,
				files_scanned: 1,
				skipped_files: 0,
				ignored_files: 0,
				policy_skipped_files: 0,
				requested_files: 1,
				incomplete_files: 0,
				incomplete_paths: [],
			},
			duration_ms: 0,
		})) as typeof _internals.runSecretscanWrapped;
		_internals.runSastScanWrapped = (async () => ({
			ran: true,
			result: {
				verdict: 'pass' as const,
				findings: [],
				summary: {
					engine: 'tier_a' as const,
					files_scanned: 1,
					findings_count: 0,
					findings_by_severity: {
						critical: 0,
						high: 0,
						medium: 0,
						low: 0,
					},
				},
			},
			duration_ms: 0,
		})) as typeof _internals.runSastScanWrapped;
		_internals.runQualityBudgetWrapped = (async () => ({
			ran: true,
			result: {
				verdict: 'pass' as const,
				metrics: {
					complexity_delta: 0,
					public_api_delta: 0,
					duplication_ratio: 0,
					test_to_code_ratio: 0,
					thresholds: {
						max_complexity_delta: 5,
						max_public_api_delta: 10,
						max_duplication_ratio: 0.05,
						min_test_to_code_ratio: 0.3,
					},
				},
				violations: [],
				summary: {
					files_analyzed: 0,
					violations_count: 0,
					errors_count: 0,
					warnings_count: 0,
				},
			},
			duration_ms: 0,
		})) as typeof _internals.runQualityBudgetWrapped;

		const input: PreCheckBatchInput = {
			files: ['sim.py'],
			directory: tempDir,
		};
		const result = await runPreCheckBatch(input);

		expect(result.batch_status).toBe('completed');
		expect(result.lint.ran).toBe(true);
		expect(result.lint.result?.linter).toBe('ruff');
		expect(result.lint.result?.success).toBe(false);
		expect(result.gates_passed).toBe(true);
	});
});
