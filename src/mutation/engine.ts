import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import {
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { MAX_SAFE_TEST_FILES } from '../test-impact/constants.js';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import { mergeEnvForChild } from '../utils/bun-compat.js';
import {
	resolveExecutableFromPath,
	runExternalTool,
} from '../utils/external-tool-runner.js';
import { resolveGitExecutable } from '../utils/git-executable.js';

import {
	batchCheckEquivalence,
	type EquivalenceResult,
} from './equivalence.js';

export type MutationOutcome =
	| 'killed'
	| 'survived'
	| 'timeout'
	| 'cancelled'
	| 'error'
	| 'equivalent'
	| 'skipped';

/**
 * Known test runner executables permitted as the first element of testCommand.
 * Validated as the basename (without extension) to support platform-specific
 * variants like `bun.exe` on Windows or full paths like `/usr/local/bin/jest`.
 */
export const ALLOWED_TEST_RUNNERS = new Set([
	'bun',
	'bunx',
	'node',
	'npx',
	'npm',
	'yarn',
	'pnpm',
	'vitest',
	'jest',
	'mocha',
	'jasmine',
	'ava',
	'tap',
	'pytest',
	'python',
	'python3',
	'cargo',
	'go',
	'deno',
	'ruby',
	'rspec',
	'php',
	'phpunit',
	'gradle',
	'gradlew',
	'mvn',
	'dotnet',
	'swift',
]);

/**
 * Validate that testCommand[0] is a known test runner.
 * Returns an error string if invalid, or null if valid.
 */
export function validateTestCommand(testCommand: string[]): string | null {
	if (!testCommand || testCommand.length === 0) {
		return 'testCommand must not be empty';
	}
	const exe = testCommand[0];
	// Extract basename and strip any platform-specific extension (.exe, .cmd)
	const base = path.basename(exe).replace(/\.(exe|cmd|bat)$/i, '');
	if (!ALLOWED_TEST_RUNNERS.has(base)) {
		return `testCommand executable '${exe}' is not in the allowed test runner list. Permitted runners: ${[...ALLOWED_TEST_RUNNERS].join(', ')}`;
	}
	return null;
}

export interface MutationPatch {
	id: string;
	filePath: string;
	functionName: string;
	mutationType: string;
	patch: string;
	lineNumber?: number;
}

export interface MutationResult {
	patchId: string;
	filePath: string;
	functionName: string;
	mutationType: string;
	outcome: MutationOutcome;
	testOutput?: string;
	durationMs: number;
	error?: string;
}

export interface MutationReport {
	totalMutants: number;
	killed: number;
	survived: number;
	timeout: number;
	cancelled: number;
	equivalent: number;
	skipped: number;
	errors: number;
	killRate: number;
	adjustedKillRate: number;
	perFunction: Map<
		string,
		{
			killed: number;
			survived: number;
			total: number;
			equivalent: number;
			skipped: number;
			killRate: number;
		}
	>;
	results: MutationResult[];
	durationMs: number;
	budgetMs: number;
	budgetExceeded: boolean;
	timestamp: string;
}

export const MAX_MUTATIONS_PER_FUNCTION = 10;
const MUTATION_TIMEOUT_MS = 30_000;
const TOTAL_BUDGET_MS = 300_000;
const GIT_APPLY_TIMEOUT_MS = 5_000;
const MAX_MUTATION_OUTPUT_BYTES = 1024 * 1024;

type LegacySpawnSyncFn = typeof spawnSync;

export type MutationCommandResult = {
	status: 'completed' | 'timeout' | 'cancelled' | 'spawn-error';
	exitCode: number | null;
	stdout: string;
	stderr: string;
	message?: string;
};

export type MutationCommandRunner = (args: {
	executable: string;
	args: string[];
	cwd: string;
	timeoutMs: number;
	abortSignal?: AbortSignal;
}) => Promise<MutationCommandResult>;

export type MutationExecutionOptions = {
	abortSignal?: AbortSignal;
	runner?: MutationCommandRunner;
};

const defaultLegacySpawnSync = spawnSync;

function formatSpawnError(
	executable: string,
	error: NodeJS.ErrnoException,
): string {
	if (error.code === 'ENOENT') {
		return `${executable} is not installed or not found in PATH`;
	}
	return `${executable} command failed: ${error.message}`;
}

function isMissingExecutableFailure(message: string | undefined): boolean {
	if (!message) return false;
	return (
		/\bENOENT\b/i.test(message) ||
		/\bexecutable\b[^\r\n]*\bnot found\b/i.test(message) ||
		/\bnot found in (?:the )?\$?PATH\b/i.test(message)
	);
}

function resolveContainedRegularFile(
	workingDir: string,
	filePath: string,
): string | undefined {
	try {
		const realWorkingDir = realpathSync(path.resolve(workingDir));
		const realFilePath = realpathSync(path.resolve(realWorkingDir, filePath));
		const relativePath = path.relative(realWorkingDir, realFilePath);
		if (
			relativePath === '' ||
			relativePath === '..' ||
			relativePath.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relativePath)
		) {
			return undefined;
		}
		return statSync(realFilePath).isFile() ? realFilePath : undefined;
	} catch {
		return undefined;
	}
}

function lineEndingNormalized(bytes: Buffer): Buffer {
	// Only normalize line endings for text that is valid UTF-8. Decoding and
	// re-encoding arbitrary bytes can collapse distinct binary sequences (for
	// example, invalid UTF-8 or a BOM), so binary snapshots must compare exactly.
	if (bytes.includes(0)) return bytes;
	try {
		new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return bytes;
	}
	const normalized = Buffer.allocUnsafe(bytes.length);
	let writeOffset = 0;
	for (let readOffset = 0; readOffset < bytes.length; readOffset++) {
		const byte = bytes[readOffset];
		if (byte === 0x0d) {
			if (bytes[readOffset + 1] === 0x0a) readOffset++;
			normalized[writeOffset++] = 0x0a;
		} else {
			normalized[writeOffset++] = byte;
		}
	}
	return normalized.subarray(0, writeOffset);
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function readFileAtDescriptor(fd: number, stat: fs.Stats): Buffer {
	const chunks: Buffer[] = [];
	let position = 0;
	const initialSize = Math.max(0, stat.size);
	while (position < initialSize || position === 0) {
		const chunk = Buffer.allocUnsafe(
			Math.min(64 * 1024, Math.max(1, initialSize - position)),
		);
		const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, position);
		if (bytesRead === 0) break;
		chunks.push(chunk.subarray(0, bytesRead));
		position += bytesRead;
		if (bytesRead < chunk.length) break;
	}
	return Buffer.concat(chunks, position);
}

function restoreOriginalBytesIfUnchanged(
	targetPath: string,
	originalFileBytes: Buffer,
): 'unchanged' | 'restored' | 'preserved' {
	let fd: number | undefined;
	try {
		fd = fs.openSync(targetPath, 'r+');
		const initialStat = fs.fstatSync(fd);
		const initialBytes = readFileAtDescriptor(fd, initialStat);
		const normalizedOriginal = lineEndingNormalized(originalFileBytes);
		if (initialBytes.equals(originalFileBytes)) return 'unchanged';
		if (!lineEndingNormalized(initialBytes).equals(normalizedOriginal)) {
			return 'preserved';
		}

		// Re-read the descriptor for compare-and-swap admission. The hook runs
		// after the first admission check so tests can model an edit in the
		// read-to-write window; the second snapshot is the one that authorizes
		// the write.
		const currentPathStat = fs.statSync(targetPath);
		if (!sameFileIdentity(initialStat, currentPathStat)) return 'preserved';
		const currentStat = fs.fstatSync(fd);
		const currentBytes = readFileAtDescriptor(fd, currentStat);
		if (
			!sameFileIdentity(initialStat, currentStat) ||
			!currentBytes.equals(initialBytes) ||
			!lineEndingNormalized(currentBytes).equals(normalizedOriginal)
		) {
			return 'preserved';
		}

		_internals.beforeRestoreWrite();
		const writePathStat = fs.statSync(targetPath);
		if (!sameFileIdentity(initialStat, writePathStat)) return 'preserved';
		const writeStat = fs.fstatSync(fd);
		const writeBytes = readFileAtDescriptor(fd, writeStat);
		if (
			!sameFileIdentity(initialStat, writeStat) ||
			!writeBytes.equals(initialBytes) ||
			!lineEndingNormalized(writeBytes).equals(normalizedOriginal)
		) {
			return 'preserved';
		}

		fs.ftruncateSync(fd, 0);
		let written = 0;
		while (written < originalFileBytes.length) {
			const bytesWritten = fs.writeSync(
				fd,
				originalFileBytes,
				written,
				originalFileBytes.length - written,
				written,
			);
			if (bytesWritten <= 0) {
				throw new Error('Unable to complete mutation byte restoration');
			}
			written += bytesWritten;
		}
		fs.fsyncSync(fd);

		// A path replacement during the write means the caller's current file is
		// no longer the descriptor we restored. Treat that as a conflict instead
		// of claiming success or retrying over the replacement.
		const restoredPathStat = fs.statSync(targetPath);
		const restoredStat = fs.fstatSync(fd);
		const restoredBytes = readFileAtDescriptor(fd, restoredStat);
		if (
			!sameFileIdentity(restoredStat, restoredPathStat) ||
			!restoredBytes.equals(originalFileBytes)
		) {
			return 'preserved';
		}
		return 'restored';
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// best effort cleanup
			}
		}
	}
}

export const runMutationCommand: MutationCommandRunner = async (args) => {
	const resolvedExecutable = _internals.resolveExecutableFromPath([
		args.executable,
	]);
	const result = await _internals.runExternalTool({
		executable: resolvedExecutable ?? args.executable,
		args: args.args,
		cwd: args.cwd,
		timeoutMs: args.timeoutMs,
		maxStdoutBytes: MAX_MUTATION_OUTPUT_BYTES,
		maxStderrBytes: MAX_MUTATION_OUTPUT_BYTES,
		abortSignal: args.abortSignal,
	});
	if (
		resolvedExecutable === null &&
		args.executable === 'git' &&
		result.status === 'spawn-error' &&
		isMissingExecutableFailure(result.message)
	) {
		return {
			...result,
			message: 'git is not installed or not found in PATH',
		};
	}
	return result;
};

const runLegacyTestSeam: MutationCommandRunner = async (args) => {
	try {
		const result = _internals.spawnSync(args.executable, args.args, {
			cwd: args.cwd,
			timeout: args.timeoutMs,
			stdio: 'pipe',
			env: mergeEnvForChild(undefined, agentChildEnvOverrides()),
		});
		if (result.error) {
			const code = (result.error as NodeJS.ErrnoException).code;
			return {
				status: code === 'ETIMEDOUT' ? 'timeout' : 'spawn-error',
				exitCode: result.status,
				stdout: result.stdout?.toString() ?? '',
				stderr: result.stderr?.toString() ?? '',
				message: formatSpawnError(
					args.executable,
					result.error as NodeJS.ErrnoException,
				),
			};
		}
		return {
			status: 'completed',
			exitCode: result.status,
			stdout: result.stdout?.toString() ?? '',
			stderr: result.stderr?.toString() ?? '',
		};
	} catch (error) {
		return {
			status: 'spawn-error',
			exitCode: null,
			stdout: '',
			stderr: '',
			message: error instanceof Error ? error.message : String(error),
		};
	}
};

function selectRunner(
	options: MutationExecutionOptions,
): MutationCommandRunner {
	if (options.runner) return options.runner;
	// Compatibility for existing DI-based unit tests only. The production seam
	// is never replaced and therefore always selects the bounded async runner.
	if (_internals.spawnSync !== defaultLegacySpawnSync) return runLegacyTestSeam;
	return _internals.runCommand;
}

export const _internals: {
	executeMutation: typeof executeMutation;
	computeReport: typeof computeReport;
	executeMutationSuite: typeof executeMutationSuite;
	spawnSync: LegacySpawnSyncFn;
	runCommand: MutationCommandRunner;
	runExternalTool: typeof runExternalTool;
	resolveExecutableFromPath: typeof resolveExecutableFromPath;
	/**
	 * Test seam for git binary resolution (issue #2236 hardening, lane C1b) —
	 * used ONLY by the two `executable: 'git'` sites in `executeMutation`
	 * (apply / revert). Deliberately NOT used by `runMutationCommand`'s
	 * caller-supplied `args.executable` path (see the doc comment above
	 * `runMutationCommand`) — that path stays on `resolveExecutableFromPath`
	 * so the friendly "git is not installed" message (keyed on
	 * `args.executable === 'git'`) keeps working for `git`-flavored callers.
	 */
	resolveGitExecutable: typeof resolveGitExecutable;
	beforeRestoreWrite: () => void;
} = {
	executeMutation,
	computeReport,
	executeMutationSuite,
	spawnSync: defaultLegacySpawnSync,
	runCommand: runMutationCommand,
	runExternalTool,
	resolveExecutableFromPath,
	resolveGitExecutable,
	beforeRestoreWrite: () => undefined,
} as const;

export async function executeMutation(
	patch: MutationPatch,
	testCommand: string[],
	testFiles: string[],
	workingDir: string,
	options: MutationExecutionOptions = {},
): Promise<MutationResult> {
	const startTime = Date.now();
	if (Array.isArray(testFiles) && testFiles.length > MAX_SAFE_TEST_FILES) {
		return {
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped',
			durationMs: Date.now() - startTime,
			error: `Mutation test selection exceeds safe maximum of ${MAX_SAFE_TEST_FILES} files`,
		};
	}
	// Never let an empty selection widen into `testCommand` without file
	// arguments. The tool performs the same check, but this defense belongs at
	// the execution boundary because callers can invoke the engine directly.
	const safeTestFiles = Array.isArray(testFiles)
		? testFiles.filter(
				(file) => typeof file === 'string' && !file.startsWith('-'),
			)
		: [];
	if (safeTestFiles.length > MAX_SAFE_TEST_FILES) {
		return {
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped',
			durationMs: Date.now() - startTime,
			error: `Mutation test selection exceeds safe maximum of ${MAX_SAFE_TEST_FILES} files`,
		};
	}
	if (safeTestFiles.length === 0) {
		return {
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped',
			durationMs: Date.now() - startTime,
			error:
				'Mutation test selection is empty; refusing to run the full test suite',
		};
	}
	let outcome: MutationOutcome = 'survived';
	let testOutput: string | undefined;
	let error: string | undefined;
	let revertError: Error | undefined;
	let patchFile: string | undefined;
	let originalFileBytes: Buffer | undefined;
	let appliedFileBytes: Buffer | undefined;
	let preReverseFileBytes: Buffer | undefined;
	let preReverseFilePath: string | undefined;
	let reverseApplySucceeded = false;
	const originalFilePath = resolveContainedRegularFile(
		workingDir,
		patch.filePath,
	);
	if (originalFilePath) {
		try {
			originalFileBytes = readFileSync(originalFilePath);
		} catch {
			// Git apply below remains the source of truth for missing/unreadable files.
		}
	}
	const runner = selectRunner(options);

	try {
		const safeId = patch.id.replace(/[^a-zA-Z0-9_-]/g, '_');
		patchFile = path.join(workingDir, `.mutation_patch_${safeId}.diff`);
		try {
			// Git's unified-diff parser requires a terminating newline for a
			// one-line hunk; generated patches are allowed to omit it.
			writeFileSync(
				patchFile,
				patch.patch.endsWith('\n') ? patch.patch : `${patch.patch}\n`,
			);
		} catch (writeErr) {
			error = `Failed to write patch file: ${writeErr}`;
			outcome = 'error';
			return {
				patchId: patch.id,
				filePath: patch.filePath,
				functionName: patch.functionName,
				mutationType: patch.mutationType,
				outcome,
				durationMs: Date.now() - startTime,
				error,
			};
		}

		try {
			const applyResult = await runner({
				executable: _internals.resolveGitExecutable(),
				args: ['apply', '--', patchFile],
				cwd: workingDir,
				timeoutMs: GIT_APPLY_TIMEOUT_MS,
				abortSignal: options.abortSignal,
			});
			if (applyResult.status === 'cancelled') {
				outcome = 'cancelled';
				throw new Error('Mutation cancelled while applying patch');
			}
			if (applyResult.status !== 'completed') {
				throw new Error(
					applyResult.message ?? `git apply ${applyResult.status}`,
				);
			}
			if (applyResult.exitCode !== 0) {
				throw new Error(
					`git apply failed with status ${applyResult.exitCode}: ${applyResult.stderr}`,
				);
			}
			if (originalFilePath) {
				try {
					appliedFileBytes = readFileSync(originalFilePath);
				} catch {
					// Git apply remains authoritative when the target cannot be read.
				}
			}
		} catch (applyErr) {
			if (outcome !== 'cancelled') outcome = 'error';
			return {
				patchId: patch.id,
				filePath: patch.filePath,
				functionName: patch.functionName,
				mutationType: patch.mutationType,
				outcome,
				durationMs: Date.now() - startTime,
				error: `Git apply failed: ${applyErr}`,
			};
		}

		let testPassed = false;
		try {
			// Append specific test files when provided for scoped test execution.
			// Filter out any entries that look like flags (start with '-') to prevent
			// test file paths from being misinterpreted as command-line options.
			const testArgs = [...testCommand.slice(1), ...safeTestFiles];
			const spawnResult = await runner({
				executable: testCommand[0],
				args: testArgs,
				cwd: workingDir,
				timeoutMs: MUTATION_TIMEOUT_MS,
				abortSignal: options.abortSignal,
			});
			if (spawnResult.status !== 'completed') {
				if (spawnResult.status === 'timeout') {
					outcome = 'timeout';
					error = 'Test command timed out';
				} else if (spawnResult.status === 'cancelled') {
					outcome = 'cancelled';
					error = 'Test command cancelled';
				} else {
					outcome = 'error';
					error = `Test command failed: ${spawnResult.message ?? spawnResult.status}`;
				}
			} else if (spawnResult.exitCode !== 0) {
				outcome = 'killed';
				testOutput = spawnResult.stdout;
			} else {
				testOutput = spawnResult.stdout;
				testPassed = true;
			}
		} catch (execErr: unknown) {
			error = `Unexpected error: ${execErr}`;
			outcome = 'error';
		}

		if (testPassed) {
			outcome = 'survived';
		}
	} catch (testError: unknown) {
		error = `Unexpected error: ${testError}`;
		outcome = 'error';
	} finally {
		if (patchFile) {
			if (originalFilePath) {
				preReverseFilePath = resolveContainedRegularFile(
					workingDir,
					originalFilePath,
				);
				if (preReverseFilePath) {
					try {
						preReverseFileBytes = readFileSync(preReverseFilePath);
					} catch {
						preReverseFileBytes = undefined;
					}
				}
			}
			try {
				const revertResult = await runner({
					executable: _internals.resolveGitExecutable(),
					args: ['apply', '-R', '--', patchFile],
					cwd: workingDir,
					timeoutMs: GIT_APPLY_TIMEOUT_MS,
				});
				if (revertResult.status !== 'completed') {
					revertError = new Error(
						`git revert failed: ${revertResult.message ?? revertResult.status}`,
					);
				} else if (revertResult.exitCode !== 0) {
					revertError = new Error(
						`Failed to revert mutation ${patch.id}: git apply -R failed with status ${revertResult.exitCode}: ${revertResult.stderr}. Working tree may be dirty.`,
					);
				} else {
					reverseApplySucceeded = true;
				}
			} catch (revertErr) {
				revertError = new Error(
					`Failed to revert mutation ${patch.id}: ${revertErr}. Working tree may be dirty.`,
				);
			}
			try {
				unlinkSync(patchFile);
			} catch (_unlinkErr) {
				// best effort cleanup
			}
			if (
				reverseApplySucceeded &&
				originalFileBytes &&
				appliedFileBytes &&
				preReverseFileBytes &&
				preReverseFilePath &&
				preReverseFileBytes.equals(appliedFileBytes)
			) {
				try {
					const targetPath = resolveContainedRegularFile(
						workingDir,
						preReverseFilePath,
					);
					if (targetPath === preReverseFilePath) {
						const restoreResult = restoreOriginalBytesIfUnchanged(
							targetPath,
							originalFileBytes,
						);
						if (restoreResult === 'preserved') {
							// Reverse apply should have restored the exact bytes captured before
							// mutation. A different value means the file changed during cleanup;
							// never overwrite that concurrent edit with our snapshot.
							revertError ??= new Error(
								'Mutation restoration conflict: target file changed concurrently; preserving current bytes',
							);
						}
					}
				} catch (restoreBytesErr) {
					revertError ??= new Error(
						`Failed to restore original mutation bytes: ${restoreBytesErr}`,
					);
				}
			}
		}
	}
	return {
		patchId: patch.id,
		filePath: patch.filePath,
		functionName: patch.functionName,
		mutationType: patch.mutationType,
		outcome: revertError && outcome !== 'error' ? 'error' : outcome,
		testOutput,
		durationMs: Date.now() - startTime,
		error: revertError
			? error
				? `${error}; ${revertError.message}`
				: revertError.message
			: error,
	};
}

export function computeReport(
	results: MutationResult[],
	durationMs: number,
	budgetMs?: number,
): MutationReport {
	const total = results.length;
	let killed = 0;
	let survived = 0;
	let timeout = 0;
	let cancelled = 0;
	let equivalent = 0;
	let skipped = 0;
	let errors = 0;

	for (const result of results) {
		switch (result.outcome) {
			case 'killed':
				killed++;
				break;
			case 'survived':
				survived++;
				break;
			case 'timeout':
				timeout++;
				break;
			case 'cancelled':
				cancelled++;
				break;
			case 'equivalent':
				equivalent++;
				break;
			case 'skipped':
				skipped++;
				break;
			case 'error':
				errors++;
				break;
		}
	}

	const denominator = total - equivalent - skipped;
	const killRate = denominator > 0 ? killed / denominator : 0;
	const adjustedDenominator = total - equivalent - skipped;
	const adjustedKillRate =
		adjustedDenominator > 0 ? killed / adjustedDenominator : 0;

	const perFunction = new Map<
		string,
		{
			killed: number;
			survived: number;
			total: number;
			equivalent: number;
			skipped: number;
			killRate: number;
		}
	>();
	for (const result of results) {
		const key = `${result.filePath}:${result.functionName}`;
		if (!perFunction.has(key)) {
			perFunction.set(key, {
				killed: 0,
				survived: 0,
				total: 0,
				equivalent: 0,
				skipped: 0,
				killRate: 0,
			});
		}
		const entry = perFunction.get(key)!;
		entry.total++;
		if (result.outcome === 'killed') {
			entry.killed++;
		} else if (result.outcome === 'survived') {
			entry.survived++;
		} else if (result.outcome === 'equivalent') {
			entry.equivalent++;
		} else if (result.outcome === 'skipped') {
			entry.skipped++;
		}
	}

	for (const [_key, entry] of perFunction) {
		const fnDenom = entry.total - entry.equivalent - entry.skipped;
		entry.killRate = fnDenom > 0 ? entry.killed / fnDenom : 0;
	}

	const effectiveBudget = budgetMs ?? TOTAL_BUDGET_MS;

	return {
		totalMutants: total,
		killed,
		survived,
		timeout,
		cancelled,
		equivalent,
		skipped,
		errors,
		killRate,
		adjustedKillRate,
		perFunction,
		results,
		durationMs,
		budgetMs: effectiveBudget,
		budgetExceeded: durationMs > effectiveBudget,
		timestamp: new Date().toISOString(),
	};
}

/**
 * Fallback: hunk-only mutated text (the historical behavior). Used when a
 * patch text cannot be parsed or applied cleanly, so static equivalence
 * simply does not fire rather than mis-firing.
 */
function hunkOnlyText(patchText: string): string {
	const mutatedLines: string[] = [];
	for (const line of patchText.split('\n')) {
		if (line.startsWith('+++')) continue;
		if (line.startsWith('+')) {
			mutatedLines.push(line.substring(1));
		} else if (
			!line.startsWith('-') &&
			!line.startsWith('@') &&
			!line.startsWith('diff ') &&
			!line.startsWith('index ') &&
			!line.startsWith('---') &&
			!line.startsWith('\\')
		) {
			mutatedLines.push(line.startsWith(' ') ? line.substring(1) : line);
		}
	}
	return mutatedLines.join('\n');
}

interface DiffHunk {
	/** 1-based start line in the original file (per the -header). */
	oldStart: number;
	/** Line count in the original covered by the hunk (0 for pure insertions). */
	oldCount: number;
	/** Expected original lines (context + deletions, in file order). */
	originalLines: string[];
	/** Resulting lines (context + additions, in file order). */
	resultLines: string[];
}

/**
 * Parse the hunks of a unified diff. Returns null when no hunk header is
 * present (the text is not a usable unified diff) or a body line is not a
 * recognized marker.
 */
function parseUnifiedHunks(patchText: string): DiffHunk[] | null {
	const hunks: DiffHunk[] = [];
	let current: DiffHunk | null = null;
	// A trailing newline produces a phantom final '' element that would be
	// misread as an empty context line; drop it before parsing.
	const body = patchText.endsWith('\n') ? patchText.slice(0, -1) : patchText;
	for (const line of body.split('\n')) {
		const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
		if (header) {
			current = {
				oldStart: Number.parseInt(header[1], 10),
				oldCount: header[2] === undefined ? 1 : Number.parseInt(header[2], 10),
				originalLines: [],
				resultLines: [],
			};
			hunks.push(current);
			continue;
		}
		if (!current) continue;
		if (
			line.startsWith('diff ') ||
			line.startsWith('index ') ||
			line.startsWith('---') ||
			line.startsWith('+++')
		) {
			continue;
		}
		if (line.startsWith('\\')) continue; // "\ No newline at end of file"
		if (line.startsWith('-')) {
			current.originalLines.push(line.substring(1));
		} else if (line.startsWith('+')) {
			current.resultLines.push(line.substring(1));
		} else if (line.startsWith(' ')) {
			const ctx = line.substring(1);
			current.originalLines.push(ctx);
			current.resultLines.push(ctx);
		} else if (line === '') {
			// Empty context line (common when the last diff line has no
			// trailing newline marker).
			current.originalLines.push('');
			current.resultLines.push('');
		} else {
			return null;
		}
	}
	return hunks.length > 0 ? hunks : null;
}

/**
 * Apply a unified diff's hunks to the original file text, producing the full
 * mutated file. Returns null when the diff does not parse or does not apply
 * cleanly to the original (context mismatch), so callers can fall back.
 */
export function applyUnifiedDiff(
	originalCode: string,
	patchText: string,
): string | null {
	const hunks = parseUnifiedHunks(patchText);
	if (!hunks) return null;
	let lines = originalCode.split('\n');
	// Apply bottom-up so earlier offsets stay valid.
	for (const hunk of [...hunks].sort((a, b) => b.oldStart - a.oldStart)) {
		// Diff convention: a 0-count hunk positions at the line BEFORE the
		// insertion, so its start is used as-is; otherwise it is 1-based.
		const startIdx = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
		if (startIdx < 0 || startIdx > lines.length) return null;
		if (hunk.originalLines.length > 0) {
			const actual = lines.slice(
				startIdx,
				startIdx + hunk.originalLines.length,
			);
			for (let i = 0; i < hunk.originalLines.length; i++) {
				if (actual[i] !== hunk.originalLines[i]) return null;
			}
		}
		lines = [
			...lines.slice(0, startIdx),
			...hunk.resultLines,
			...lines.slice(startIdx + hunk.originalLines.length),
		];
	}
	const mutated = lines.join('\n');
	// A context-only or otherwise no-op diff is not evidence of a statically
	// equivalent mutant. Treat it as unparseable for the equivalence stage so
	// the normal mutation runner still exercises the patch (several providers
	// use placeholder hunks while generating mutants).
	return mutated === originalCode ? null : mutated;
}

export async function executeMutationSuite(
	patches: MutationPatch[],
	testCommand: string[],
	testFiles: string[],
	workingDir: string,
	budgetMs?: number,
	onProgress?: (
		completed: number,
		total: number,
		result: MutationResult,
	) => void,
	sourceFiles?: Map<string, string>,
	options: MutationExecutionOptions = {},
): Promise<MutationReport> {
	const startTime = Date.now();
	const effectiveBudget = budgetMs ?? TOTAL_BUDGET_MS;
	if (Array.isArray(testFiles) && testFiles.length > MAX_SAFE_TEST_FILES) {
		const skippedResults = patches.map((patch) => ({
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped' as const,
			durationMs: 0,
			error: `Mutation test selection exceeds safe maximum of ${MAX_SAFE_TEST_FILES} files`,
		}));
		return computeReport(
			skippedResults,
			Date.now() - startTime,
			effectiveBudget,
		);
	}

	// Validate testCommand[0] against the known-runner allowlist before executing
	// any mutations. This prevents arbitrary binaries from being invoked even when
	// args are sanitised (array-form spawn does not expand shell metacharacters but
	// an attacker controlling tool arguments could still run unexpected programs).
	const cmdError = validateTestCommand(testCommand);
	if (cmdError) {
		return computeReport([], 0, effectiveBudget);
	}

	const safeTestFiles = Array.isArray(testFiles)
		? testFiles.filter(
				(file) => typeof file === 'string' && !file.startsWith('-'),
			)
		: [];
	if (safeTestFiles.length > MAX_SAFE_TEST_FILES) {
		const skippedResults = patches.map((patch) => ({
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped' as const,
			durationMs: 0,
			error: `Mutation test selection exceeds safe maximum of ${MAX_SAFE_TEST_FILES} files`,
		}));
		return computeReport(
			skippedResults,
			Date.now() - startTime,
			effectiveBudget,
		);
	}
	if (safeTestFiles.length === 0) {
		const skippedResults = patches.map((patch) => ({
			patchId: patch.id,
			filePath: patch.filePath,
			functionName: patch.functionName,
			mutationType: patch.mutationType,
			outcome: 'skipped' as const,
			durationMs: 0,
			error:
				'Mutation test selection is empty; refusing to run the full test suite',
		}));
		return computeReport(
			skippedResults,
			Date.now() - startTime,
			effectiveBudget,
		);
	}

	const results: MutationResult[] = [];
	let _skippedCount = 0;

	// Phase 1: Check equivalence before execution loop
	const equivalenceMap = new Map<string, EquivalenceResult>();

	if (sourceFiles && sourceFiles.size > 0) {
		const eqInput: Array<{
			patch: MutationPatch;
			originalCode: string;
			mutatedCode: string;
		}> = [];
		for (const patch of patches) {
			const originalCode = sourceFiles.get(patch.filePath);
			if (originalCode) {
				// Reconstruct the mutated FULL FILE by applying the unified
				// diff's hunks to the original source. Comparing the whole
				// original file against hunk-only text only coincidentally
				// matches when a hunk spans the entire file, which made the
				// static equivalence stage inert for realistic partial-hunk
				// patches. applyUnifiedDiff returns null for unparseable or
				// non-applying patches; those fall back to hunk-only text
				// (equivalence then simply does not fire, as before).
				const appliedCode = applyUnifiedDiff(originalCode, patch.patch);
				if (appliedCode !== null) {
					eqInput.push({ patch, originalCode, mutatedCode: appliedCode });
					continue;
				}
				// A context-only/no-op hunk must still execute as a generated
				// placeholder, not be classified equivalent by AST normalization.
				const hasMutationLine = patch.patch
					.split('\n')
					.some(
						(line) =>
							(line.startsWith('+') && !line.startsWith('+++')) ||
							(line.startsWith('-') && !line.startsWith('---')),
					);
				if (hasMutationLine) {
					eqInput.push({
						patch,
						originalCode,
						mutatedCode: hunkOnlyText(patch.patch),
					});
				}
			}
		}
		if (eqInput.length > 0) {
			const eqResults = await batchCheckEquivalence(eqInput);
			for (const eqResult of eqResults) {
				equivalenceMap.set(eqResult.patchId, eqResult);
			}
		}
	}

	// Phase 2: Execution loop
	for (let i = 0; i < patches.length; i++) {
		if (options.abortSignal?.aborted) {
			for (const patch of patches.slice(i)) {
				results.push({
					patchId: patch.id,
					filePath: patch.filePath,
					functionName: patch.functionName,
					mutationType: patch.mutationType,
					outcome: 'cancelled',
					durationMs: 0,
					error: 'Mutation suite cancelled before scheduling',
				});
			}
			break;
		}
		const elapsed = Date.now() - startTime;
		if (elapsed > effectiveBudget) {
			const remaining = patches.slice(i);
			for (const patch of remaining) {
				results.push({
					patchId: patch.id,
					filePath: patch.filePath,
					functionName: patch.functionName,
					mutationType: patch.mutationType,
					outcome: 'skipped',
					durationMs: 0,
				});
				_skippedCount++;
			}
			break;
		}

		// Check if this mutant was identified as equivalent
		const eqResult = equivalenceMap.get(patches[i].id);
		if (eqResult?.isEquivalent) {
			const eqMutantResult: MutationResult = {
				patchId: patches[i].id,
				filePath: patches[i].filePath,
				functionName: patches[i].functionName,
				mutationType: patches[i].mutationType,
				outcome: 'equivalent',
				durationMs: 0,
			};
			results.push(eqMutantResult);
			if (onProgress) {
				onProgress(results.length, patches.length, eqMutantResult);
			}
			continue;
		}

		const result = await executeMutation(
			patches[i],
			testCommand,
			safeTestFiles,
			workingDir,
			options,
		);
		results.push(result);

		if (onProgress) {
			onProgress(results.length, patches.length, result);
		}
	}

	return computeReport(results, Date.now() - startTime, effectiveBudget);
}
