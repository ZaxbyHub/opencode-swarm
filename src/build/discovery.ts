import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ToolContext, tool } from '@opencode-ai/plugin';
import { detectProjectLanguages } from '../lang/detector';
import { LANGUAGE_REGISTRY } from '../lang/profiles';
import { simpleGlobToRegex, warn } from '../utils';
import { bunSpawnSync } from '../utils/bun-compat';
import { retryFalseTimeout } from '../utils/retry-false-timeout.js';
import { resolveLocalCommand } from './command-resolution';

// ============ Types ============

export interface BuildCommand {
	ecosystem: string;
	command: string;
	cwd: string;
	priority: number; // Higher = higher priority
}

export interface BuildDiscoveryResult {
	commands: BuildCommand[];
	skipped: BuildDiscoverySkip[];
}

export interface BuildDiscoverySkip {
	ecosystem: string;
	reason: string;
	code?: 'environment_unavailable';
	required_commands?: string[];
}

export interface BuildDiscoveryOptions {
	scope?: 'changed' | 'all';
	changedFiles?: string[];
}

// ============ Ecosystem Definitions ============

interface EcosystemConfig {
	ecosystem: string;
	buildFiles: string[];
	toolchainCommands: string[];
	commands: { command: string; priority: number }[];
	repoDefinedScripts?: string[]; // Scripts that can be defined in repo config
}

const SUPPORTED_NODE_PACKAGE_MANAGERS = ['bun', 'npm', 'pnpm', 'yarn'] as const;
const MAX_PACKAGE_MANAGER_EVIDENCE_CHARS = 120;

const ECOSYSTEMS: EcosystemConfig[] = [
	{
		ecosystem: 'node',
		buildFiles: ['package.json'],
		toolchainCommands: [...SUPPORTED_NODE_PACKAGE_MANAGERS],
		commands: [
			{ command: 'npm run build', priority: 30 },
			{ command: 'npm run typecheck', priority: 20 },
			{ command: 'npm run check', priority: 10 },
		],
		repoDefinedScripts: ['build', 'typecheck', 'check', 'compile'],
	},
	{
		ecosystem: 'rust',
		buildFiles: ['Cargo.toml'],
		toolchainCommands: ['cargo'],
		commands: [
			{ command: 'cargo build', priority: 20 },
			{ command: 'cargo check', priority: 10 },
		],
	},
	{
		ecosystem: 'go',
		buildFiles: ['go.mod'],
		toolchainCommands: ['go'],
		commands: [{ command: 'go build ./...', priority: 10 }],
	},
	{
		ecosystem: 'python',
		buildFiles: ['pyproject.toml', 'setup.py', 'setup.cfg'],
		toolchainCommands: ['python', 'python3', 'py'],
		commands: [
			{ command: 'python -m build', priority: 20 },
			{ command: 'python -m py_compile', priority: 10 },
		],
	},
	{
		ecosystem: 'java-maven',
		buildFiles: ['pom.xml'],
		toolchainCommands: ['mvn'],
		commands: [{ command: 'mvn compile', priority: 10 }],
	},
	{
		ecosystem: 'java-gradle',
		buildFiles: ['build.gradle', 'build.gradle.kts', 'gradle.properties'],
		toolchainCommands: ['gradle', 'gradlew'],
		commands: [
			{
				command:
					process.platform === 'win32'
						? 'gradlew.bat build'
						: './gradlew build',
				priority: 20,
			},
			{ command: 'gradle build', priority: 10 },
		],
	},
	{
		ecosystem: 'dotnet',
		buildFiles: ['*.csproj', '*.fsproj', '*.vbproj'],
		toolchainCommands: ['dotnet'],
		commands: [{ command: 'dotnet build', priority: 10 }],
	},
	{
		ecosystem: 'swift',
		buildFiles: ['Package.swift'],
		toolchainCommands: ['swift'],
		commands: [{ command: 'swift build', priority: 10 }],
	},
	{
		ecosystem: 'dart',
		buildFiles: ['pubspec.yaml', 'pubspec.lock'],
		toolchainCommands: ['dart', 'flutter'],
		commands: [
			{ command: 'dart compile', priority: 20 },
			{ command: 'dart analyze', priority: 10 },
		],
	},
	{
		ecosystem: 'cpp',
		buildFiles: ['Makefile', 'CMakeLists.txt'],
		toolchainCommands: ['make', 'cmake'],
		commands: [
			{ command: 'make', priority: 20 },
			{ command: 'cmake -B build && cmake --build build', priority: 10 },
		],
	},
	{
		ecosystem: 'php-composer',
		buildFiles: ['composer.json'],
		toolchainCommands: ['composer'],
		commands: [
			{
				command: 'composer install --no-interaction --prefer-dist',
				priority: 10,
			},
		],
	},
];

/**
 * Maps LanguageProfile IDs to the ECOSYSTEMS ecosystem names they cover.
 * Used for de-duplication between profile-driven and fallback detection.
 */
const PROFILE_TO_ECOSYSTEM_NAMES: Record<string, string[]> = {
	typescript: ['node'],
	javascript: ['node'],
	python: ['python'],
	rust: ['rust'],
	go: ['go'],
	java: ['java-maven', 'java-gradle'],
	kotlin: ['java-gradle'],
	csharp: ['dotnet'],
	cpp: ['cpp'],
	swift: ['swift'],
	dart: ['dart'],
	ruby: [],
	php: ['php-composer'],
};

// ============ Toolchain Detection Cache ============

const toolchainCache: Map<string, boolean> = new Map();

// ============ Helper Functions ============

/**
 * Check if a command exists on PATH.
 * Uses 'where' on Windows, 'which' on Unix.
 *
 * Invariant 3 (subprocesses, AGENTS.md): every subprocess call must set
 * `cwd` explicitly, `stdin: 'ignore'` (non-interactive), `timeout`, and
 * bounded or ignored stdio. Cache hits skip the spawn entirely.
 *
 * `cwd` is set to `process.cwd()` for invariant compliance; for PATH probes
 * cwd is functionally irrelevant (`which`/`where` resolve via env PATH only),
 * but the invariant requires the option to be set explicitly so an inherited
 * cwd anomaly cannot affect later subprocess work in this tree.
 *
 * 3000ms timeout chosen to tolerate slow Windows `where` invocations under
 * corporate AV / locked-down PATH layouts (single PATH probe is amortized
 * across many calls via toolchainCache).
 */
const IS_COMMAND_AVAILABLE_TIMEOUT_MS = 3000;

export function isCommandAvailable(command: string): boolean {
	if (toolchainCache.has(command)) {
		return toolchainCache.get(command)!;
	}

	const isWindows = process.platform === 'win32';

	try {
		// On Windows, do NOT append .exe — `where` searches PATHEXT
		// (.exe, .cmd, .bat, .ps1) automatically. Appending .exe misses
		// npm-distributed .cmd shims (biome.cmd, eslint.cmd, tsc.cmd, etc.)
		// which is the exact bug tracked in issue #1691.
		const searchName = isWindows ? command : command;
		const result = retryFalseTimeout(
			IS_COMMAND_AVAILABLE_TIMEOUT_MS,
			(timeout) =>
				_internals.spawnSyncImpl(
					isWindows ? ['where', searchName] : ['which', searchName],
					{
						cwd: process.cwd(),
						stdin: 'ignore',
						stdout: 'ignore',
						stderr: 'ignore',
						timeout,
					},
				),
		);
		const available = result.success;
		toolchainCache.set(command, available);
		return available;
	} catch {
		toolchainCache.set(command, false);
		return false;
	}
}

/**
 * Check if any of the toolchain commands are available
 */
function checkToolchain(commands: string[]): boolean {
	return commands.some((cmd) => _internals.isCommandAvailable(cmd));
}

/**
 * Find build files in the given directory
 */
function findBuildFiles(workingDir: string, patterns: string[]): string | null {
	for (const pattern of patterns) {
		// Handle glob-like patterns
		if (pattern.includes('*')) {
			// For simple patterns like *.csproj
			const dir = workingDir;
			try {
				const files = fs.readdirSync(dir);
				const regex = simpleGlobToRegex(pattern);
				const matches = files.filter((f) => regex.test(f));
				if (matches.length > 0) {
					return path.join(dir, matches[0]);
				}
			} catch {
				// Ignore errors
			}
		} else {
			// Exact file match
			const filePath = path.join(workingDir, pattern);
			if (fs.existsSync(filePath)) {
				return filePath;
			}
		}
	}
	return null;
}

function sanitizeEvidenceText(raw: string, maxChars: number): string {
	let withoutControls = '';
	for (const char of raw) {
		const code = char.charCodeAt(0);
		withoutControls += code < 32 || code === 127 ? ' ' : char;
	}
	const normalized = withoutControls.replace(/\s+/g, ' ').trim();
	if (!normalized) return '(empty)';
	if (normalized.length <= maxChars) return normalized;
	if (maxChars <= 3) return normalized.slice(0, maxChars);
	return `${normalized.slice(0, maxChars - 3)}...`;
}

function sanitizeRequiredCommand(command: string): string | null {
	const sanitized = sanitizeEvidenceText(command, 40);
	return sanitized === '(empty)' ? null : sanitized;
}

function getBinaryFromCommand(command: string): string {
	return command.trim().split(/\s+/)[0] ?? '';
}

function getProfileRequiredCommands(
	commands: Array<{ cmd: string }>,
): string[] {
	const uniqueCommands = new Set<string>();
	for (const command of commands) {
		const binary = sanitizeRequiredCommand(getBinaryFromCommand(command.cmd));
		if (binary) uniqueCommands.add(binary);
	}
	return Array.from(uniqueCommands);
}

function getNoMatchingBuildFilesReason(
	profileId: string,
	commands: Array<{ detectFile?: string }>,
): string {
	const detectFiles = Array.from(
		new Set(
			commands
				.map((command) => command.detectFile?.trim())
				.filter((detectFile): detectFile is string => Boolean(detectFile)),
		),
	);
	if (detectFiles.length === 0) {
		return `No matching build files for profile ${profileId}`;
	}
	return `No matching build files for profile ${profileId}: expected ${detectFiles.join(
		' or ',
	)}`;
}

/**
 * Get repo-defined build scripts from package.json
 */
function getRepoDefinedScripts(
	workingDir: string,
	scripts: string[],
): {
	commands: { command: string; priority: number }[];
	hasScripts: boolean;
	skip?: BuildDiscoverySkip;
} {
	const packageJsonPath = path.join(workingDir, 'package.json');

	if (!fs.existsSync(packageJsonPath)) {
		return { commands: [], hasScripts: false };
	}

	try {
		const content = fs.readFileSync(packageJsonPath, 'utf-8');
		const pkg = JSON.parse(content);

		if (!pkg.scripts || typeof pkg.scripts !== 'object') {
			return { commands: [], hasScripts: false };
		}

		const scriptNames = scripts.filter(
			(name) =>
				typeof pkg.scripts[name] === 'string' && pkg.scripts[name].trim(),
		);
		if (scriptNames.length === 0) return { commands: [], hasScripts: false };

		const rawPackageManager =
			typeof pkg.packageManager === 'string'
				? pkg.packageManager.trim()
				: undefined;
		const declared = rawPackageManager?.split('@')[0]?.trim();
		const supported = [...SUPPORTED_NODE_PACKAGE_MANAGERS];
		const sanitizedDeclared = declared
			? sanitizeRequiredCommand(declared)
			: null;
		const candidates = declared ? [declared] : supported;
		if (
			rawPackageManager !== undefined &&
			(!declared || !supported.includes(declared))
		) {
			return {
				commands: [],
				hasScripts: true,
				skip: {
					ecosystem: 'node',
					code: 'environment_unavailable',
					required_commands: sanitizedDeclared ? [sanitizedDeclared] : [],
					reason: `Unsupported packageManager: ${sanitizeEvidenceText(
						rawPackageManager,
						MAX_PACKAGE_MANAGER_EVIDENCE_CHARS,
					)}`,
				},
			};
		}
		const manager = candidates.find((candidate) =>
			_internals.isCommandAvailable(candidate),
		);
		if (!manager) {
			return {
				commands: [],
				hasScripts: true,
				skip: {
					ecosystem: 'node',
					code: 'environment_unavailable',
					required_commands: candidates,
					reason: `Package manager not available: ${candidates.join(' or ')}`,
				},
			};
		}

		return {
			hasScripts: true,
			commands: scriptNames.map((scriptName) => ({
				command: `${manager} run ${scriptName}`,
				priority: 100, // Repo-defined scripts have highest priority
			})),
		};
	} catch {
		return { commands: [], hasScripts: false };
	}
}

/**
 * Filter files by scope (changed or all)
 */
function filterByScope(
	workingDir: string,
	scope: 'changed' | 'all',
	changedFiles?: string[],
): string[] {
	if (scope === 'all') {
		// Return all files in the directory (recursively find build files)
		return findAllBuildFiles(workingDir);
	}

	if (!changedFiles || changedFiles.length === 0) {
		return [];
	}

	// For 'changed' scope, filter changed files to only those in relevant paths
	return changedFiles;
}

/**
 * Find all potential build files in directory tree
 */
function findAllBuildFiles(workingDir: string): string[] {
	const allBuildFiles = new Set<string>();

	for (const ecosystem of ECOSYSTEMS) {
		for (const pattern of ecosystem.buildFiles) {
			if (pattern.includes('*')) {
				// Glob pattern - search recursively
				const regex = simpleGlobToRegex(pattern);
				findFilesRecursive(workingDir, regex, allBuildFiles);
			} else {
				// Exact file
				const filePath = path.join(workingDir, pattern);
				if (fs.existsSync(filePath)) {
					allBuildFiles.add(filePath);
				}
			}
		}
	}

	return Array.from(allBuildFiles);
}

/**
 * Recursively find files matching a regex
 */
function findFilesRecursive(
	dir: string,
	regex: RegExp,
	results: Set<string>,
): void {
	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);

			// Skip node_modules and other common ignore directories
			if (
				entry.isDirectory() &&
				!['node_modules', '.git', 'dist', 'build', 'target'].includes(
					entry.name,
				)
			) {
				findFilesRecursive(fullPath, regex, results);
			} else if (entry.isFile() && regex.test(entry.name)) {
				results.add(fullPath);
			}
		}
	} catch {
		// Ignore permission errors
	}
}

// ============ Profile-Driven Build Discovery ============

/**
 * Discover build commands using language profiles (primary detection path)
 */
// `spawnSyncImpl` is a DI seam used by `isCommandAvailable`; tests override it
// to spy on the spawn options and verify Invariant 3 (subprocess) properties
// without spawning a real process. Restore in afterEach. See
// .claude/skills/engineering-conventions/SKILL.md for the rationale (mock.module
// leaks across test files in Bun's shared test-runner process; DI is preferred).
export const _internals: {
	isCommandAvailable: typeof isCommandAvailable;
	discoverBuildCommandsFromProfiles: typeof discoverBuildCommandsFromProfiles;
	discoverBuildCommands: typeof discoverBuildCommands;
	clearToolchainCache: typeof clearToolchainCache;
	getEcosystems: typeof getEcosystems;
	detectProjectLanguagesImpl: typeof detectProjectLanguages;
	getLanguageProfileImpl: typeof LANGUAGE_REGISTRY.get;
	spawnSyncImpl: typeof bunSpawnSync;
} = {
	isCommandAvailable,
	discoverBuildCommandsFromProfiles,
	discoverBuildCommands,
	clearToolchainCache,
	getEcosystems,
	detectProjectLanguagesImpl: detectProjectLanguages,
	getLanguageProfileImpl: LANGUAGE_REGISTRY.get.bind(LANGUAGE_REGISTRY),
	spawnSyncImpl: bunSpawnSync,
};

export async function discoverBuildCommandsFromProfiles(
	workingDir: string,
): Promise<BuildDiscoveryResult> {
	const commands: BuildCommand[] = [];
	const skipped: BuildDiscoverySkip[] = [];

	// Get detected profiles sorted by tier (lower tier = higher confidence)
	const detectedProfiles =
		await _internals.detectProjectLanguagesImpl(workingDir);

	for (const profile of detectedProfiles) {
		// Get the full profile from registry
		const fullProfile = _internals.getLanguageProfileImpl(profile.id);
		if (!fullProfile) {
			warn(
				`[build-discovery] profile ${profile.id} not found in registry, skipping`,
			);
			continue;
		}

		// Sort commands by priority (higher = higher priority)
		const sortedCommands = [...fullProfile.build.commands].sort(
			(a, b) => b.priority - a.priority,
		);

		const applicableCommands = sortedCommands.filter((cmd) => {
			if (!cmd.detectFile) return true;
			const detectFilePath = path.join(workingDir, cmd.detectFile);
			return fs.existsSync(detectFilePath);
		});

		if (applicableCommands.length === 0) {
			skipped.push({
				ecosystem: fullProfile.id,
				reason: getNoMatchingBuildFilesReason(fullProfile.id, sortedCommands),
			});
			continue;
		}

		// Find first available binary
		let foundCommand = false;
		for (const cmd of applicableCommands) {
			// Check if binary is available on PATH
			// Derive binary name from first word of command string
			const resolved = resolveLocalCommand(
				cmd.cmd,
				workingDir,
				_internals.isCommandAvailable,
			);
			if (resolved) {
				commands.push({
					ecosystem: fullProfile.id,
					command: resolved.shellCommand,
					cwd: workingDir,
					priority: cmd.priority,
				});
				foundCommand = true;
				break; // Only pick the first/highest-priority available binary
			}
		}

		if (!foundCommand) {
			const requiredCommands = getProfileRequiredCommands(applicableCommands);
			const triedBinaries = requiredCommands.join(', ');
			const reason = `No binary available for profile ${fullProfile.id}: tried ${triedBinaries}`;
			skipped.push({
				ecosystem: fullProfile.id,
				code: 'environment_unavailable',
				required_commands: requiredCommands,
				reason,
			});
			warn(
				`[build-discovery] profile ${fullProfile.id}: no binary available, skipping`,
			);
		}
	}

	return { commands, skipped };
}

// ============ Main Discovery Function ============

/**
 * Discover build commands for a given working directory
 */
export async function discoverBuildCommands(
	workingDir: string,
	options?: BuildDiscoveryOptions,
): Promise<BuildDiscoveryResult> {
	const scope = options?.scope ?? 'all';
	const changedFiles = options?.changedFiles ?? [];

	// Get files to check based on scope
	const _filesToCheck = filterByScope(workingDir, scope, changedFiles);

	// ============ Profile-driven detection (primary path) ============
	const profileResult =
		await _internals.discoverBuildCommandsFromProfiles(workingDir);
	const profileCommands = profileResult.commands;
	const profileSkipped = profileResult.skipped;

	// Build the repo-defined build scripts up front so they can suppress the
	// generic profile fallback for the same ecosystem. A repository's own build
	// script is more specific than a language-profile default.
	const repoDefinedScriptsByEcosystem = new Map<
		string,
		{ command: string; priority: number }[]
	>();
	const repoScriptSkips: BuildDiscoverySkip[] = [];
	const repoDeclaredEcosystems = new Set<string>();
	for (const ecosystem of ECOSYSTEMS) {
		if (!ecosystem.repoDefinedScripts) continue;
		const repoResult = getRepoDefinedScripts(
			workingDir,
			ecosystem.repoDefinedScripts,
		);
		if (repoResult.commands.length > 0) {
			repoDefinedScriptsByEcosystem.set(
				ecosystem.ecosystem,
				repoResult.commands,
			);
		}
		if (repoResult.hasScripts) repoDeclaredEcosystems.add(ecosystem.ecosystem);
		if (repoResult.skip) repoScriptSkips.push(repoResult.skip);
	}

	// Filter out profile commands that are shadowed by repo-defined scripts for
	// the same ecosystem. This preserves the repo's own build entry while still
	// allowing profiles to cover ecosystems that do not define a local script.
	const filteredProfileCommands = profileCommands.filter((cmd) => {
		const ecosystemNames = PROFILE_TO_ECOSYSTEM_NAMES[cmd.ecosystem] ?? [];
		return ecosystemNames.every((name) => !repoDeclaredEcosystems.has(name));
	});

	// Build the set of ecosystem names already covered by the remaining profile
	// detection results.
	const coveredEcosystems = new Set<string>();
	for (const cmd of filteredProfileCommands) {
		const ecosystemNames = PROFILE_TO_ECOSYSTEM_NAMES[cmd.ecosystem] ?? [];
		for (const name of ecosystemNames) {
			coveredEcosystems.add(name);
		}
	}

	// ============ Ecosystem-based detection (fallback) ============
	const commands: BuildCommand[] = [...filteredProfileCommands];
	const skipped: BuildDiscoverySkip[] = [...profileSkipped, ...repoScriptSkips];

	// Process each ecosystem, skipping those already covered by profiles
	for (const ecosystem of ECOSYSTEMS) {
		const buildFile = findBuildFiles(workingDir, ecosystem.buildFiles);
		if (!buildFile) continue;
		const repoScripts = repoDefinedScriptsByEcosystem.get(ecosystem.ecosystem);
		if (repoScripts && repoScripts.length > 0) {
			for (const script of repoScripts) {
				commands.push({
					ecosystem: ecosystem.ecosystem,
					command: script.command,
					cwd: workingDir,
					priority: script.priority,
				});
			}
			continue;
		}
		if (repoDeclaredEcosystems.has(ecosystem.ecosystem)) {
			// The repository declared relevant scripts, but its explicit/available
			// package-manager contract could not be satisfied. Preserve the
			// structured environment skip instead of degrading to a generic command.
			continue;
		}

		// Skip if this ecosystem is already handled by profile detection
		if (coveredEcosystems.has(ecosystem.ecosystem)) {
			// Still surface the ecosystem in skipped so callers can detect it was found
			skipped.push({
				ecosystem: ecosystem.ecosystem,
				reason: `Covered by profile detection`,
			});
			continue;
		}

		// Check if toolchain is available
		if (!checkToolchain(ecosystem.toolchainCommands)) {
			skipped.push({
				ecosystem: ecosystem.ecosystem,
				code: 'environment_unavailable',
				required_commands: ecosystem.toolchainCommands,
				reason: `Toolchain not found: ${ecosystem.toolchainCommands.join(
					' or ',
				)} not on PATH`,
			});
			continue;
		}

		const availableCommands: { command: string; priority: number }[] =
			ecosystem.commands;

		// Add commands for this ecosystem
		for (const cmd of availableCommands) {
			commands.push({
				ecosystem: ecosystem.ecosystem,
				command: cmd.command,
				cwd: workingDir,
				priority: cmd.priority,
			});
		}
	}

	// Sort by priority (higher = higher priority)
	commands.sort((a, b) => b.priority - a.priority);

	return { commands, skipped };
}

/**
 * Clear the toolchain cache (useful for testing)
 */
export function clearToolchainCache(): void {
	toolchainCache.clear();
}

/**
 * Get ecosystem info for display
 */
export function getEcosystems(): string[] {
	return ECOSYSTEMS.map((e) => e.ecosystem);
}

// ============ Tool Definition ============

export const build_discovery: ReturnType<typeof tool> = tool({
	description:
		'Discover build commands for various ecosystems in a project directory',
	args: {
		workingDir: tool.schema
			.string()
			.describe(
				'Directory to scan for build commands (defaults to current directory)',
			),
		scope: tool.schema
			.string()
			.optional()
			.describe(
				'Scope of detection: "all" for all build files, "changed" for only changed files',
			),
		changedFiles: tool.schema
			.array(tool.schema.string())
			.optional()
			.describe('List of changed files when scope is "changed"'),
	},
	async execute(
		args: {
			workingDir: string;
			scope?: 'changed' | 'all';
			changedFiles?: string[];
		},
		_context: ToolContext,
	): Promise<string> {
		const result = await discoverBuildCommands(args.workingDir, {
			scope: args.scope ?? 'all',
			changedFiles: args.changedFiles ?? [],
		});

		return JSON.stringify(result, null, 2);
	},
});
