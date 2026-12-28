/**
 * Build Check Tool
 *
 * Discovers and runs build commands for various ecosystems in a project directory.
 */

import type { tool } from '@opencode-ai/plugin';
import { z } from 'zod';
import {
	type BuildCommand,
	type BuildDiscoverySkip,
	discoverBuildCommands,
} from '../build/discovery';
import { loadGateOverrides } from '../config';
import type { BuildEvidence, EvidenceVerdict } from '../config/evidence-schema';
import { saveEvidence } from '../evidence/manager';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker.js';
import {
	bunSpawn,
	DEFAULT_BUN_SPAWN_MAX_BUFFER_BYTES,
} from '../utils/bun-compat';
import * as logger from '../utils/logger.js';
import { createSwarmTool } from './create-tool';

/**
 * DI seam (issue #2524 for the gate override, issue #2705 for the spawn):
 * the tool boundary self-loads the user's gate overrides and owns the build
 * spawn; tests substitute these instead of touching the config loader or
 * monkey-patching the `Bun.spawn` global.
 */
export const _internals: {
	loadGateOverrides: typeof loadGateOverrides;
	bunSpawn: typeof bunSpawn;
} = {
	loadGateOverrides,
	bunSpawn,
};

// ============ Constants ============

export const DEFAULT_TIMEOUT_MS = 300_000; // 5 minutes
export const MAX_OUTPUT_BYTES = 10 * 1024; // 10KB
export const MAX_OUTPUT_LINES = 100;
const NO_BUILD_FILES_DISCOVERED_REASON =
	'No build commands discovered (no supported build files found)';

// ============ Types ============

export interface BuildCheckInput {
	/** Scope: 'changed' or 'all' */
	scope: 'changed' | 'all';
	/** List of changed files when scope is 'changed' */
	changed_files?: string[];
	/** Mode: 'build', 'typecheck', or 'both' (default: 'both') */
	mode?: 'build' | 'typecheck' | 'both';
}

export interface BuildRun {
	kind: 'build' | 'typecheck' | 'test';
	command: string;
	cwd: string;
	exit_code: number;
	duration_ms: number;
	stdout_tail: string;
	stderr_tail: string;
	/**
	 * Set only when the process could not be created at all — the `bunSpawn`
	 * `spawnError` value contract (`src/utils/bun-compat.ts`), which is how
	 * process-creation failures surface on every runtime.
	 *
	 * Without it a launch failure is indistinguishable from a build that ran and
	 * exited non-zero: `spawnError` and `exitCode` are mutually exclusive, so a
	 * failed spawn resolves `exited` to the sentinel 1 and this record would read
	 * "exit 1" either way (issue #3050). Absent — not null — when the process did
	 * start, so "no launch failure" stays distinguishable from "field present but
	 * empty".
	 */
	spawn_error?: string;
}

export interface BuildCheckResult {
	verdict: EvidenceVerdict;
	runs: BuildRun[];
	summary: {
		files_scanned: number;
		runs_count: number;
		failed_count: number;
		skipped_reason?: string;
		environment_unavailable?: Array<
			BuildDiscoverySkip & { code: 'environment_unavailable' }
		>;
	};
}

// ============ Helper Functions ============

/**
 * Truncate output to last maxLines lines, but not more than maxBytes
 */
export function truncateOutput(
	output: string,
	maxLines = MAX_OUTPUT_LINES,
	maxBytes = MAX_OUTPUT_BYTES,
): string {
	if (!output) {
		return '';
	}

	// First, truncate by bytes
	let truncated = output;
	if (truncated.length > maxBytes) {
		truncated = truncated.slice(-maxBytes);
	}

	// Then truncate by lines
	const lines = truncated.split('\n');
	if (lines.length > maxLines) {
		return lines.slice(-maxLines).join('\n');
	}

	return truncated;
}

/**
 * Parse command to determine its kind
 */
export function getCommandKind(
	command: string,
): 'build' | 'typecheck' | 'test' {
	const lower = command.toLowerCase();

	// Typecheck commands
	if (
		lower.includes('typecheck') ||
		lower.includes('check') ||
		lower.includes('analyze') ||
		lower.includes('lint')
	) {
		return 'typecheck';
	}

	// Test commands
	if (
		lower.includes('test') ||
		lower.includes('spec') ||
		lower.includes('jest') ||
		lower.includes('vitest') ||
		lower.includes('mocha') ||
		lower.includes('pytest')
	) {
		return 'test';
	}

	// Default to build
	return 'build';
}

/**
 * Filter commands by mode
 */
function filterByMode(
	commands: BuildCommand[],
	mode: 'build' | 'typecheck' | 'both',
): BuildCommand[] {
	if (mode === 'both') {
		return commands;
	}

	return commands.filter((cmd) => getCommandKind(cmd.command) === mode);
}

/**
 * Execute a single build command
 */
async function executeCommand(command: BuildCommand): Promise<BuildRun> {
	const startTime = Date.now();
	const kind = getCommandKind(command.command);

	const isWindows = process.platform === 'win32';

	// #2705 (AGENTS.md invariant 3) — independent justification for the
	// platform-shell command form: `discoverBuildCommands` emits shell command
	// LINES by contract, not argv. The templates include
	// `cmake -B build && cmake --build build` (shell operator) and
	// `<manager> run <script>` (npm/bun script names resolved through the
	// package manager's own shell layer), and Windows multi-token commands
	// need `cmd /c` for `.cmd` shims. Naive whitespace-splitting would strip
	// required shell semantics, so the platform shell is the specified
	// interpreter — invoked through array-form spawn with input sourced from
	// the repo-internal discovery templates plus package.json script names,
	// never from raw user text.
	// Parse command for spawn
	let cmd: string[];
	let args: string[];

	if (isWindows && !command.command.includes(' ')) {
		// Single word command like 'make'
		cmd = [command.command];
		args = [];
	} else if (isWindows) {
		// Use cmd.exe on Windows
		cmd = ['cmd', '/c', command.command];
		args = [];
	} else {
		// Use shell -c on Unix
		cmd = ['/bin/sh'];
		args = ['-c', command.command];
	}

	const proc = _internals.bunSpawn([...cmd, ...args], {
		cwd: command.cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: DEFAULT_TIMEOUT_MS,
		// Explicit at the site (#2705): same 5 MiB the wrapper enforces by
		// default, expressed so the bound is readable here and robust to any
		// future wrapper-default change.
		maxBuffer: DEFAULT_BUN_SPAWN_MAX_BUFFER_BYTES,
		envOverrides: agentChildEnvOverrides(),
	});

	// Read streams concurrently with process exit to avoid pipe deadlock.
	// Previous code awaited exit implicitly then read streams — if output
	// exceeded the OS pipe buffer (~64KB), the child blocked on write and
	// the process never exited.
	// #2705 (invariant 3): best-effort kill after the settle — an outer
	// timeout alone lets the awaiter proceed without aborting the child.
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			proc.stdout.text(),
			proc.stderr.text(),
		]);
		const duration_ms = Date.now() - startTime;
		// A process-creation failure (`proc.spawnError`, the bunSpawn value
		// contract — the process never started) resolves `exited` to the sentinel
		// 1, so `exit_code` alone cannot distinguish "could not launch" from
		// "ran and failed". Record the reason separately so the verdict's
		// `failed_count` still fires while the evidence stays diagnosable
		// (issue #3050). Guarded on the message so a truthy Error carrying an
		// empty string cannot emit a present-but-blank field.
		const spawnErrorMessage = proc.spawnError?.message;

		return {
			kind,
			command: command.command,
			cwd: command.cwd,
			exit_code: exitCode ?? -1,
			duration_ms,
			stdout_tail: truncateOutput(stdout),
			stderr_tail: truncateOutput(stderr),
			// Bounded like the stream tails. Launch errors are short OS strings in
			// practice, but nothing upstream caps them, and an unbounded field here
			// would contribute to the evidence-bundle size ceiling like any other.
			...(spawnErrorMessage
				? { spawn_error: truncateOutput(spawnErrorMessage) }
				: {}),
		};
	} finally {
		try {
			proc.kill();
		} catch {
			// already exited
		}
	}
}

// ============ Main Implementation ============

/**
 * Run build check: discover and execute build commands
 */
export async function runBuildCheck(
	workingDir: string,
	input: BuildCheckInput,
): Promise<BuildCheckResult> {
	const scope = input.scope ?? 'all';
	const mode = input.mode ?? 'both';
	const changedFiles = input.changed_files ?? [];

	// Discover build commands
	const discoveryResult = await discoverBuildCommands(workingDir, {
		scope,
		changedFiles,
	});

	// Filter by mode
	const commands = filterByMode(discoveryResult.commands, mode);

	// Execute commands
	const runs: BuildRun[] = [];
	let failedCount = 0;

	for (const cmd of commands) {
		try {
			const run = await executeCommand(cmd);
			runs.push(run);
			if (run.exit_code !== 0) {
				failedCount++;
			}
		} catch (error) {
			// Handle timeout or execution errors
			runs.push({
				kind: getCommandKind(cmd.command),
				command: cmd.command,
				cwd: cmd.cwd,
				exit_code: -1,
				duration_ms: 0,
				stdout_tail: '',
				stderr_tail: error instanceof Error ? error.message : 'Unknown error',
			});
			failedCount++;
		}
	}

	// Determine verdict
	let verdict: EvidenceVerdict;
	let skipped_reason: string | undefined;
	const environmentUnavailable = discoveryResult.skipped.filter(
		(skip): skip is BuildDiscoverySkip & { code: 'environment_unavailable' } =>
			skip.code === 'environment_unavailable',
	);

	if (runs.length === 0) {
		verdict = environmentUnavailable.length > 0 ? 'skip' : 'info';
		// Generate skipped reason
		if (discoveryResult.skipped.length > 0) {
			skipped_reason = discoveryResult.skipped
				.map((s) => `${s.ecosystem}: ${s.reason}`)
				.join('; ');
		} else {
			skipped_reason = NO_BUILD_FILES_DISCOVERED_REASON;
		}
	} else if (failedCount > 0) {
		verdict = 'fail';
	} else {
		verdict = 'pass';
	}

	return {
		verdict,
		runs,
		summary: {
			files_scanned: changedFiles.length,
			runs_count: runs.length,
			failed_count: failedCount,
			skipped_reason,
			environment_unavailable:
				environmentUnavailable.length > 0 ? environmentUnavailable : undefined,
		},
	};
}

// ============ Tool Definition ============

export const build_check: ReturnType<typeof tool> = createSwarmTool({
	allowWorkingDirectoryOverride: true,
	description:
		'Discover and run build commands for various ecosystems in a project directory. Supports build, typecheck, and test commands.',
	args: {
		scope: z
			.enum(['changed', 'all'])
			.describe(
				'Scope of detection: "all" for all build files, "changed" for only changed files',
			),
		changed_files: z
			.array(z.string())
			.optional()
			.describe('List of changed files when scope is "changed"'),
		mode: z
			.enum(['build', 'typecheck', 'both'])
			.optional()
			.describe(
				'Mode: "build" for build commands, "typecheck" for type checking, "both" for all (default: both)',
			),
	},
	async execute(args: unknown, directory: string): Promise<string> {
		// Feature flag (issue #2524): a user's `gates.build_check.enabled: false`
		// skips the gate before any subprocess spawn or evidence write — same
		// non-blocking contract as the other gate tools.
		if (
			_internals.loadGateOverrides(directory)?.build_check?.enabled === false
		) {
			return JSON.stringify(
				{
					verdict: 'skip',
					runs: [],
					summary: {
						files_scanned: 0,
						runs_count: 0,
						failed_count: 0,
						skipped_reason: 'build_check disabled by configuration',
					},
				},
				null,
				2,
			);
		}

		// Cast args
		const obj = args as BuildCheckInput;
		const scope = obj.scope ?? 'all';
		const changedFiles = obj.changed_files ?? [];
		const mode = obj.mode ?? 'both';

		// Get directory from createSwarmTool
		const workingDir = directory;

		// Run build check
		const result = await runBuildCheck(workingDir, {
			scope,
			changed_files: changedFiles,
			mode,
		});

		// Build evidence
		const evidence: BuildEvidence = {
			task_id: 'build',
			type: 'build',
			timestamp: new Date().toISOString(),
			agent: 'build_check',
			verdict: result.verdict,
			summary: `${result.runs.length} build command(s) executed, ${result.summary.failed_count} failed`,
			runs: result.runs,
			files_scanned: result.summary.files_scanned,
			runs_count: result.summary.runs_count,
			failed_count: result.summary.failed_count,
			skipped_reason: result.summary.skipped_reason,
			environment_unavailable: result.summary.environment_unavailable,
		};

		// Save evidence
		try {
			await saveEvidence(workingDir, 'build', evidence);
		} catch (error) {
			logger.log(
				'Failed to save build evidence:',
				error instanceof Error ? error.message : String(error),
			);
		}

		// Return as JSON
		return JSON.stringify(result, null, 2);
	},
});
