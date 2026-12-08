import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { run } from '../../src/cli/index.js';
import { PluginConfigSchema } from '../../src/config/schema.js';
import type { ConfigBackup } from '../../src/services/config-doctor.js';
import { writeBackupArtifact } from '../../src/services/config-doctor.js';

export interface ConfigRestoreFixture {
	directory: string;
	projectConfigPath: string;
	globalConfigPath: string;
	swarmDir: string;
	writeProjectConfig(content: string): void;
	writeGlobalConfig(content: string): void;
	writeBackup(options?: {
		createdAt?: number;
		configPath?: string;
		content?: string;
		contentHash?: string;
	}): string;
	snapshotSwarm(): Array<[string, string]>;
	cleanup(): void;
}

export function validConfigContent(
	overrides: Record<string, unknown> = {},
): string {
	return JSON.stringify(
		PluginConfigSchema.parse({ max_iterations: 5, ...overrides }),
		null,
		2,
	);
}

export function createConfigRestoreFixture(): ConfigRestoreFixture {
	const previousXdg = process.env.XDG_CONFIG_HOME;
	const directory = realpathSync(
		mkdtempSync(path.join(os.tmpdir(), 'config-restore-')),
	);
	const xdgConfigHome = path.join(directory, 'xdg');

	const projectConfigPath = path.join(
		directory,
		'.opencode',
		'opencode-swarm.json',
	);
	const globalConfigPath = path.join(
		xdgConfigHome,
		'opencode',
		'opencode-swarm.json',
	);
	const swarmDir = path.join(directory, '.swarm');
	try {
		mkdirSync(path.dirname(projectConfigPath), { recursive: true });
		mkdirSync(path.dirname(globalConfigPath), { recursive: true });
		mkdirSync(swarmDir, { recursive: true });
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
	process.env.XDG_CONFIG_HOME = xdgConfigHome;

	function snapshotTree(root: string, relative = ''): Array<[string, string]> {
		if (!existsSync(root)) return [];
		const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		const files: Array<[string, string]> = [];
		for (const entry of entries) {
			const entryRelative = path.join(relative, entry.name);
			const entryPath = path.join(root, entry.name);
			if (entry.isDirectory()) {
				files.push(...snapshotTree(entryPath, entryRelative));
			} else if (entry.isFile()) {
				files.push([entryRelative, readFileSync(entryPath, 'utf8')]);
			}
		}
		return files;
	}

	let cleaned = false;
	return {
		directory,
		projectConfigPath,
		globalConfigPath,
		swarmDir,
		writeProjectConfig(content) {
			writeFileSync(projectConfigPath, content, 'utf8');
		},
		writeGlobalConfig(content) {
			writeFileSync(globalConfigPath, content, 'utf8');
		},
		writeBackup(options = {}) {
			const content =
				options.content ?? validConfigContent({ max_iterations: 6 });
			const backup: ConfigBackup = {
				createdAt: options.createdAt ?? 123456789,
				configPath: options.configPath ?? projectConfigPath,
				content,
				contentHash:
					options.contentHash ??
					createHash('sha256').update(content, 'utf8').digest('hex'),
			};
			return writeBackupArtifact(directory, backup);
		},
		snapshotSwarm() {
			return snapshotTree(swarmDir);
		},
		cleanup() {
			if (cleaned) return;
			cleaned = true;
			if (previousXdg === undefined) {
				delete process.env.XDG_CONFIG_HOME;
			} else {
				process.env.XDG_CONFIG_HOME = previousXdg;
			}
			if (path.resolve(process.cwd()) === path.resolve(directory)) {
				process.chdir(path.dirname(directory));
			}
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

export async function runHumanConfigRestoreCli(
	fixture: ConfigRestoreFixture,
	args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const originalCwd = process.cwd();
	const previousAllowOverride = process.env.SWARM_ALLOW_HUMAN_ONLY_CLI;
	const originalLog = console.log;
	const originalError = console.error;
	const stdout: string[] = [];
	const stderr: string[] = [];
	const tty = process.stdout as NodeJS.WriteStream;
	const originalTtyDescriptor = Object.getOwnPropertyDescriptor(tty, 'isTTY');
	if (
		originalTtyDescriptor &&
		!originalTtyDescriptor.configurable &&
		!('writable' in originalTtyDescriptor && originalTtyDescriptor.writable)
	) {
		throw new Error('Cannot safely scope a TTY override for this CLI test');
	}

	try {
		process.chdir(fixture.directory);
		delete process.env.SWARM_ALLOW_HUMAN_ONLY_CLI;
		Object.defineProperty(tty, 'isTTY', {
			configurable: originalTtyDescriptor?.configurable ?? true,
			enumerable: originalTtyDescriptor?.enumerable ?? true,
			writable: true,
			value: true,
		});
		console.log = (...values: unknown[]) => {
			stdout.push(values.map((value) => String(value)).join(' '));
		};
		console.error = (...values: unknown[]) => {
			stderr.push(values.map((value) => String(value)).join(' '));
		};
		const exitCode = await run(args);
		return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
	} finally {
		console.log = originalLog;
		console.error = originalError;
		if (originalTtyDescriptor) {
			Object.defineProperty(tty, 'isTTY', originalTtyDescriptor);
		} else {
			delete (tty as NodeJS.WriteStream & { isTTY?: boolean }).isTTY;
		}
		process.chdir(originalCwd);
		if (previousAllowOverride === undefined) {
			delete process.env.SWARM_ALLOW_HUMAN_ONLY_CLI;
		} else {
			process.env.SWARM_ALLOW_HUMAN_ONLY_CLI = previousAllowOverride;
		}
	}
}
