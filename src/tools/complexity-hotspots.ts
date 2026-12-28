import { Buffer } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext, tool } from '@opencode-ai/plugin';
import { z } from 'zod';
import { estimateCyclomaticComplexity } from '../quality/metrics';
import { agentChildEnvOverrides } from '../utils/agent-shell-marker';
import { bunSpawn } from '../utils/bun-compat';
import { resolveGitExecutable } from '../utils/git-executable.js';
import { createSwarmTool } from './create-tool';

// ============ Constants ============
const MAX_FILE_SIZE_BYTES = 256 * 1024; // 256KB per file
const DEFAULT_DAYS = 90;
const DEFAULT_TOP_N = 20;
const DEFAULT_EXTENSIONS = 'ts,tsx,js,jsx,py,rs,ps1';

// Shell metacharacters that are not allowed in extensions
const SHELL_METACHAR_REGEX = /[;&|%$`\\]/;

// ============ Types ============
type Recommendation =
	| 'standard'
	| 'enhanced_review'
	| 'security_review'
	| 'full_gates';

interface HotspotEntry {
	file: string;
	churnCount: number;
	complexity: number;
	riskScore: number;
	recommendation: Recommendation;
}

interface ComplexityHotspotsResult {
	analyzedFiles: number;
	period: string;
	hotspots: HotspotEntry[];
	summary: {
		fullGates: number;
		securityReview: number;
		enhancedReview: number;
		standard: number;
	};
}

interface ComplexityHotspotsError {
	error: string;
	analyzedFiles: 0;
	period: string;
	hotspots: [];
	summary: {
		fullGates: 0;
		securityReview: 0;
		enhancedReview: 0;
		standard: 0;
	};
}

// ============ Validation ============
import { containsControlChars } from '../utils/path-security';

function validateDays(days: unknown): {
	valid: boolean;
	value: number;
	error: string | null;
} {
	if (typeof days === 'undefined') {
		return { valid: true, value: DEFAULT_DAYS, error: null };
	}

	if (typeof days !== 'number' || !Number.isInteger(days)) {
		return { valid: false, value: 0, error: 'days must be an integer' };
	}

	if (days < 1 || days > 365) {
		return { valid: false, value: 0, error: 'days must be between 1 and 365' };
	}

	return { valid: true, value: days, error: null };
}

function validateTopN(topN: unknown): {
	valid: boolean;
	value: number;
	error: string | null;
} {
	if (typeof topN === 'undefined') {
		return { valid: true, value: DEFAULT_TOP_N, error: null };
	}

	if (typeof topN !== 'number' || !Number.isInteger(topN)) {
		return { valid: false, value: 0, error: 'top_n must be an integer' };
	}

	if (topN < 1 || topN > 100) {
		return { valid: false, value: 0, error: 'top_n must be between 1 and 100' };
	}

	return { valid: true, value: topN, error: null };
}

function validateExtensions(extensions: unknown): {
	valid: boolean;
	value: string;
	error: string | null;
} {
	if (typeof extensions === 'undefined') {
		return { valid: true, value: DEFAULT_EXTENSIONS, error: null };
	}

	if (typeof extensions !== 'string') {
		return { valid: false, value: '', error: 'extensions must be a string' };
	}

	if (containsControlChars(extensions)) {
		return {
			valid: false,
			value: '',
			error: 'extensions contains control characters',
		};
	}

	if (SHELL_METACHAR_REGEX.test(extensions)) {
		return {
			valid: false,
			value: '',
			error: 'extensions contains shell metacharacters (;|&%$`\\)',
		};
	}

	// Only allow alphanumeric, commas, and dots
	if (!/^[a-zA-Z0-9,.]+$/.test(extensions)) {
		return {
			valid: false,
			value: '',
			error:
				'extensions contains invalid characters (only alphanumeric, commas, dots allowed)',
		};
	}

	return { valid: true, value: extensions, error: null };
}

/**
 * Test-only seam for the `bunSpawn` call this file makes. Lets tests inject a
 * synthetic subprocess (e.g. one with `spawnError` set) without monkey-patching
 * the `Bun.spawn` global — see #2236 Sweep A, FIX 1.
 *
 * `resolveGitExecutable` (issue #2236 hardening, F1/F4/F5) resolves the
 * absolute git executable path instead of spawning the bare `'git'` name;
 * exposed here so tests can inject a deterministic value.
 */
export const _internals: {
	bunSpawn: typeof bunSpawn;
	resolveGitExecutable: typeof resolveGitExecutable;
} = { bunSpawn, resolveGitExecutable };

// ============ Git Churn Analysis ============

// #2674 (AGENTS.md invariant 3): the churn subprocess is bounded, non-
// interactive, killable, and its output volume is capped. `git log` over a
// large/frozen history can stall arbitrarily long, and a repo config
// (alias/hook wrapper) can fork descendants that inherit the pipe — hence
// the tree-aware kill: a grandchild holding the stdout write-end must not
// outlive the bound either.
const GIT_CHURN_TIMEOUT_MS = 10_000;
const GIT_CHURN_MAX_BUFFER_BYTES = 5 * 1024 * 1024;

async function getGitChurn(
	days: number,
	directory: string,
	abortSignal?: AbortSignal,
): Promise<Map<string, number>> {
	const churnMap = new Map<string, number>();

	const proc = _internals.bunSpawn(
		[
			_internals.resolveGitExecutable(),
			'log',
			`--since=${days} days ago`,
			'--name-only',
			'--pretty=format:',
		],
		{
			stdout: 'pipe',
			stderr: 'pipe',
			stdin: 'ignore',
			cwd: directory,
			timeout: GIT_CHURN_TIMEOUT_MS,
			maxBuffer: GIT_CHURN_MAX_BUFFER_BYTES,
			killProcessTree: true,
			// Same explicit-env parity as the two sync callers (PRR-011): keeps
			// git non-interactive and restores live-env semantics under Bun's
			// process-start env snapshot.
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
			envOverrides: agentChildEnvOverrides(),
		},
	);

	// Read stdout concurrently with process exit to avoid pipe deadlock.
	// git log output can be very large for repos with extensive history.
	//
	// The caller owns the bound (#2674): a Promise.race deadline converts a
	// stalled `git log` into a typed failure even when the tree-kill path
	// (Windows taskkill) reaps the child without a runtime-reported
	// signalCode. The signalCode check below stays as a second detector for
	// kills the runtime does report; the finally block's tree kill reaps any
	// descendant still holding the pipe.
	//
	// #2705: the race also honors the host cancellation signal
	// (`ctx.abort`, forwarded through execute/analyzeHotspots) as a third
	// arm, so a host-side abort surfaces the same structured error promptly
	// instead of riding the full deadline.
	let churnTimeout: ReturnType<typeof setTimeout> | undefined;
	let churnAbortCleanup: (() => void) | undefined;
	type ChurnOutcome = [string | null, number | 'timeout' | 'aborted'];
	const racers: Array<Promise<ChurnOutcome>> = [
		Promise.all([proc.stdout.text(), proc.exited]).then(
			(churnOutput): ChurnOutcome => churnOutput,
		),
		new Promise<ChurnOutcome>((resolve) => {
			churnTimeout = setTimeout(
				() => resolve([null, 'timeout']),
				GIT_CHURN_TIMEOUT_MS,
			);
		}),
	];
	if (abortSignal !== undefined) {
		racers.push(
			new Promise<ChurnOutcome>((resolve) => {
				const settle = (): void => resolve([null, 'aborted']);
				if (abortSignal.aborted) {
					settle();
					return;
				}
				const onAbort = (): void => settle();
				abortSignal.addEventListener('abort', onAbort, { once: true });
				churnAbortCleanup = () => {
					abortSignal.removeEventListener('abort', onAbort);
				};
			}),
		);
	}
	try {
		const [stdout, outcome] = await Promise.race(racers);
		if (typeof churnTimeout !== 'undefined') clearTimeout(churnTimeout);

		if (outcome === 'timeout') {
			throw new Error(
				`git churn analysis failed: git log did not finish within ${GIT_CHURN_TIMEOUT_MS} ms (bounded; child tree killed)`,
			);
		}

		if (outcome === 'aborted') {
			throw new Error(
				`git churn analysis failed: aborted by host cancellation (ctx.abort fired before the ${GIT_CHURN_TIMEOUT_MS} ms deadline; child tree killed)`,
			);
		}

		// A spawn failure (process never started — e.g. missing git binary or a
		// cwd that no longer exists) means the churn data is unproven, not empty.
		// `analyzeHotspots` drives its entire file iteration off this map, so
		// silently continuing here previously produced a false "ran fine, found
		// nothing" success once the Bun spawn path stopped throwing on process-
		// creation failure (#2236 Sweep A, FIX 1). Throwing preserves the loud
		// `error: 'analysis failed: ...'` behavior the tool already surfaces via
		// the try/catch in `execute`.
		if (proc.spawnError) {
			throw new Error(`git churn analysis failed: ${proc.spawnError.message}`);
		}

		// A runtime-reported kill (native timeout, overflow auto-kill, external
		// signal) must surface as a structured failure, never as an empty churn
		// map (#2674: cancellation must not be mistaken for successful empty
		// output). A plain non-zero exit (e.g. exit 128 on a repo with no
		// commits yet) reports no signal and stays tolerated below.
		if (proc.signalCode) {
			throw new Error(
				`git churn analysis failed: git log was killed by ${proc.signalCode} after exceeding the ${GIT_CHURN_TIMEOUT_MS} ms / ${GIT_CHURN_MAX_BUFFER_BYTES}-byte bound`,
			);
		}

		// Third detector (#2674): on some runtime/OS combinations the overflow
		// controller's rejection loses the race with a clean child exit and the
		// captured text resolves instead — the retained prefix is capped at
		// exactly the bound, so the size check is version-independent.
		if (Buffer.byteLength(stdout as string) >= GIT_CHURN_MAX_BUFFER_BYTES) {
			throw new Error(
				`git churn analysis failed: git log output reached the ${GIT_CHURN_MAX_BUFFER_BYTES}-byte buffer limit`,
			);
		}

		// Split on CRLF for cross-platform handling
		const lines = (stdout as string).split(/\r?\n/);

		for (const line of lines) {
			// Normalize path separators: \ to /
			const normalizedPath = line.replace(/\\/g, '/');

			// Skip empty lines
			if (!normalizedPath || normalizedPath.trim() === '') {
				continue;
			}

			// Skip files in excluded directories
			if (
				normalizedPath.includes('node_modules') ||
				normalizedPath.includes('/.git/') ||
				normalizedPath.includes('/dist/') ||
				normalizedPath.includes('/build/') ||
				normalizedPath.includes('__tests__')
			) {
				continue;
			}

			// Skip test files
			if (
				normalizedPath.includes('.test.') ||
				normalizedPath.includes('.spec.')
			) {
				continue;
			}

			churnMap.set(normalizedPath, (churnMap.get(normalizedPath) || 0) + 1);
		}
	} finally {
		// Best-effort cleanup (AGENTS.md invariant 3): an outer timeout alone
		// lets the awaiter proceed without aborting the child. killProcessTree
		// is set, so this reaps descendants still holding the pipes too.
		if (typeof churnTimeout !== 'undefined') clearTimeout(churnTimeout);
		churnAbortCleanup?.();
		try {
			proc.kill();
		} catch {
			// already exited
		}
	}

	return churnMap;
}

function getComplexityForFile(filePath: string): number | null {
	try {
		const stat = fs.statSync(filePath);

		// Skip files > 256KB
		if (stat.size > MAX_FILE_SIZE_BYTES) {
			return null;
		}

		const content = fs.readFileSync(filePath, 'utf-8');
		return estimateCyclomaticComplexity(content);
	} catch {
		return null;
	}
}

// ============ Main Analysis ============
async function analyzeHotspots(
	days: number,
	topN: number,
	extensions: string[],
	directory: string,
	abortSignal?: AbortSignal,
): Promise<ComplexityHotspotsResult> {
	// Get git churn data
	const churnMap = await getGitChurn(days, directory, abortSignal);

	// Build extension set for filtering
	const extSet = new Set(
		extensions.map((e) => (e.startsWith('.') ? e : `.${e}`)),
	);

	// Filter churn map to only include files with allowed extensions
	const filteredChurn = new Map<string, number>();

	for (const [file, count] of churnMap) {
		const ext = path.extname(file).toLowerCase();
		if (extSet.has(ext)) {
			filteredChurn.set(file, count);
		}
	}

	// Get complexity for each file
	const hotspots: HotspotEntry[] = [];
	const cwd = directory;
	let analyzedFiles = 0;

	for (const [file, churnCount] of filteredChurn) {
		// Try to find the file relative to cwd
		let fullPath = file;
		if (!fs.existsSync(fullPath)) {
			fullPath = path.join(cwd, file);
		}

		const complexity = getComplexityForFile(fullPath);

		if (complexity !== null) {
			analyzedFiles++;

			// Calculate risk score
			const riskScore =
				Math.round(churnCount * Math.log2(Math.max(complexity, 1)) * 10) / 10;

			// Determine recommendation
			let recommendation: Recommendation;
			if (riskScore >= 50) {
				recommendation = 'full_gates';
			} else if (riskScore >= 30) {
				recommendation = 'security_review';
			} else if (riskScore >= 15) {
				recommendation = 'enhanced_review';
			} else {
				recommendation = 'standard';
			}

			hotspots.push({
				file,
				churnCount,
				complexity,
				riskScore,
				recommendation,
			});
		}
	}

	// Sort by risk score descending
	hotspots.sort((a, b) => b.riskScore - a.riskScore);

	// Limit to top N
	const topHotspots = hotspots.slice(0, topN);

	// Count summary
	const summary = {
		fullGates: topHotspots.filter((h) => h.recommendation === 'full_gates')
			.length,
		securityReview: topHotspots.filter(
			(h) => h.recommendation === 'security_review',
		).length,
		enhancedReview: topHotspots.filter(
			(h) => h.recommendation === 'enhanced_review',
		).length,
		standard: topHotspots.filter((h) => h.recommendation === 'standard').length,
	};

	return {
		analyzedFiles,
		period: `${days} days`,
		hotspots: topHotspots,
		summary,
	};
}

// ============ Tool Definition ============
export const complexity_hotspots: ReturnType<typeof tool> = createSwarmTool({
	description:
		'Identify high-risk code hotspots by combining git churn frequency with cyclomatic complexity estimates. Returns files with their churn count, complexity score, risk score, and recommended review level.',
	args: {
		days: z
			.number()
			.optional()
			.describe(
				'Number of days of git history to analyze (default: 90, valid range: 1-365)',
			),
		top_n: z
			.number()
			.optional()
			.describe(
				'Number of top hotspots to return (default: 20, valid range: 1-100)',
			),
		extensions: z
			.string()
			.optional()
			.describe(
				'Comma-separated extensions to include (default: "ts,tsx,js,jsx,py,rs,ps1")',
			),
	},
	async execute(
		args: unknown,
		directory: string,
		ctx?: ToolContext,
	): Promise<string> {
		if (
			!directory ||
			typeof directory !== 'string' ||
			directory.trim() === ''
		) {
			const errorResult: ComplexityHotspotsError = {
				error: 'project directory is required but was not provided',
				analyzedFiles: 0,
				period: '0 days',
				hotspots: [],
				summary: {
					fullGates: 0,
					securityReview: 0,
					enhancedReview: 0,
					standard: 0,
				},
			};
			return JSON.stringify(errorResult, null, 2);
		}

		// Safe args extraction
		let daysInput: number | undefined;
		let topNInput: number | undefined;
		let extensionsInput: string | undefined;

		try {
			if (args && typeof args === 'object') {
				const obj = args as Record<string, unknown>;
				daysInput = typeof obj.days === 'number' ? obj.days : undefined;
				topNInput = typeof obj.top_n === 'number' ? obj.top_n : undefined;
				extensionsInput =
					typeof obj.extensions === 'string' ? obj.extensions : undefined;
			}
		} catch {
			// Malicious getter threw
		}

		// Validate days
		const daysValidation = validateDays(daysInput);
		if (!daysValidation.valid) {
			const errorResult: ComplexityHotspotsError = {
				error: `invalid days: ${daysValidation.error}`,
				analyzedFiles: 0,
				period: '0 days',
				hotspots: [],
				summary: {
					fullGates: 0,
					securityReview: 0,
					enhancedReview: 0,
					standard: 0,
				},
			};
			return JSON.stringify(errorResult, null, 2);
		}

		// Validate top_n
		const topNValidation = validateTopN(topNInput);
		if (!topNValidation.valid) {
			const errorResult: ComplexityHotspotsError = {
				error: `invalid top_n: ${topNValidation.error}`,
				analyzedFiles: 0,
				period: '0 days',
				hotspots: [],
				summary: {
					fullGates: 0,
					securityReview: 0,
					enhancedReview: 0,
					standard: 0,
				},
			};
			return JSON.stringify(errorResult, null, 2);
		}

		// Validate extensions
		const extensionsValidation = validateExtensions(extensionsInput);
		if (!extensionsValidation.valid) {
			const errorResult: ComplexityHotspotsError = {
				error: `invalid extensions: ${extensionsValidation.error}`,
				analyzedFiles: 0,
				period: '0 days',
				hotspots: [],
				summary: {
					fullGates: 0,
					securityReview: 0,
					enhancedReview: 0,
					standard: 0,
				},
			};
			return JSON.stringify(errorResult, null, 2);
		}

		const days = daysValidation.value;
		const topN = topNValidation.value;
		const extensions = extensionsValidation.value
			.split(',')
			.map((e) => e.trim());

		try {
			// #2705: thread the host cancellation signal (ctx.abort is the
			// plugin ToolContext field — see src/tools/lint.ts) into the churn
			// race so a host-side abort surfaces the structured error promptly.
			const result = await analyzeHotspots(
				days,
				topN,
				extensions,
				directory,
				ctx?.abort,
			);
			return JSON.stringify(result, null, 2);
		} catch (e) {
			const errorResult: ComplexityHotspotsError = {
				error:
					e instanceof Error
						? `analysis failed: ${e.message}`
						: 'analysis failed: unknown error',
				analyzedFiles: 0,
				period: `${days} days`,
				hotspots: [],
				summary: {
					fullGates: 0,
					securityReview: 0,
					enhancedReview: 0,
					standard: 0,
				},
			};
			return JSON.stringify(errorResult, null, 2);
		}
	},
});
