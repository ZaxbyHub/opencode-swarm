/** Real server() boots: dispose() must release what that instance acquired. */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../src/index';
import {
	isOtlpExporterActive,
	resetOtlpExporterForTesting,
} from '../../../src/observability/otlp-exporter';
import { _internals, resetTelemetryForTesting } from '../../../src/telemetry';
import { createIndexCommandsModuleGuards } from '../../helpers/index-commands-shared.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const moduleGuards = createIndexCommandsModuleGuards();
beforeAll(moduleGuards.setUpAll);
afterAll(moduleGuards.tearDownAll);

let dirs: string[] = [];
let cleanupIsolatedEnv: () => void = () => {};

function projectDir(): string {
	const dir = canonicalMkdtemp('swarm-dispose-obs-');
	dirs.push(dir);
	mkdirSync(path.join(dir, '.opencode'), { recursive: true });
	writeFileSync(
		path.join(dir, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({
			version_check: false,
			quiet: true,
			observability: {
				export: { enabled: true, endpoint: 'http://127.0.0.1:9' },
			},
		}),
	);
	return dir;
}

async function boot(dir: string): Promise<{ dispose: () => Promise<void> }> {
	const result = await OpenCodeSwarm.server({
		client: {},
		project: {},
		directory: dir,
		worktree: dir,
		serverUrl: new URL('http://localhost:3000'),
		$: {},
	} as never);
	return result as unknown as { dispose: () => Promise<void> };
}

beforeEach(() => {
	cleanupIsolatedEnv = createIsolatedTestEnv().cleanup;
	resetTelemetryForTesting();
	resetOtlpExporterForTesting();
});

afterEach(() => {
	resetOtlpExporterForTesting();
	resetTelemetryForTesting();
	for (const dir of dirs) safeRmRecursive(dir);
	dirs = [];
	cleanupIsolatedEnv();
});

describe('dispose releases instance observability', () => {
	test('stream, exporter, sink and heartbeat are all released', async () => {
		const dir = projectDir();
		const baseline = _internals.listenerCount();
		const plugin = await boot(dir);
		const stream = _internals.streamForRoot(dir);
		expect(stream).not.toBeNull();
		expect(isOtlpExporterActive()).toBe(true);
		expect(_internals.heartbeatListenerCount()).toBe(1);

		await plugin.dispose();

		expect(stream?.writableEnded).toBe(true);
		expect(isOtlpExporterActive()).toBe(false);
		expect(_internals.heartbeatListenerCount()).toBe(0);
		expect(_internals.listenerCount()).toBe(baseline);
	}, 60_000);

	test('a surviving instance keeps its stream, exporter and heartbeat', async () => {
		const dirA = projectDir();
		const dirB = projectDir();
		const survivor = await boot(dirA);
		const leaving = await boot(dirB);

		await leaving.dispose();

		expect(_internals.streamForRoot(dirA)?.writableEnded).toBe(false);
		expect(isOtlpExporterActive()).toBe(true);
		expect(_internals.heartbeatListenerCount()).toBe(1);
		await survivor.dispose();
	}, 60_000);

	test('a failed init releases what it had acquired', async () => {
		const dir = projectDir();
		const baseline = _internals.listenerCount();
		const restore = overrideIndexInternalsForTest({
			createRepoGraphBuilderHook: () => {
				throw new Error('injected init failure');
			},
		});
		try {
			await expect(boot(dir)).rejects.toThrow('injected init failure');
		} finally {
			restore();
		}
		expect(_internals.streamForRoot(dir)).toBeNull();
		expect(isOtlpExporterActive()).toBe(false);
		expect(_internals.heartbeatListenerCount()).toBe(0);
		expect(_internals.listenerCount()).toBe(baseline);
	}, 60_000);
});
