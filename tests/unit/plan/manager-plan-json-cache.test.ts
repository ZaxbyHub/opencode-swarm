/**
 * plan.json parsed-cache behavior through loadPlan / loadPlanJsonOnly.
 *
 * Split from manager.test.ts (FR-006 500-line cap ratchet). Seams:
 * `swarm-artifact-cache.ts:_internals.stat` (pins the stat stamp so a
 * same-stamp rewrite is deterministic on every platform) and
 * `plan/manager.ts:_internals.readPlanJsonUtf8` (injects a write between
 * loadPlan's own read and the cache's stamp). Both are restored in afterEach.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import {
	derivePlanMarkdown,
	loadPlan,
	loadPlanJsonOnly,
	_internals as managerInternals,
} from '../../../src/plan/manager';
import {
	_internals as cacheInternals,
	getSwarmArtifactCacheStats,
	resetSwarmArtifactCache,
} from '../../../src/utils/swarm-artifact-cache';

const realStat = cacheInternals.stat;
const realReadPlanJsonUtf8 = managerInternals.readPlanJsonUtf8;

function createTestPlan(title: string): Plan {
	return {
		schema_version: '1.0.0',
		title,
		swarm: 'test-swarm',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Phase 1',
				status: 'in_progress',
				tasks: [
					{
						id: '1.1',
						phase: 1,
						status: 'pending',
						size: 'small',
						description: 'Task one',
						depends: [],
						files_touched: [],
					},
				],
			},
		],
	};
}

async function writePlanJson(dir: string, plan: Plan): Promise<void> {
	const swarmDir = path.join(dir, '.swarm');
	await mkdir(swarmDir, { recursive: true });
	await writeFile(
		path.join(swarmDir, 'plan.json'),
		JSON.stringify(plan, null, 2),
	);
}

async function writePlanMd(dir: string, plan: Plan): Promise<void> {
	const swarmDir = path.join(dir, '.swarm');
	await mkdir(swarmDir, { recursive: true });
	await writeFile(path.join(swarmDir, 'plan.md'), derivePlanMarkdown(plan));
}

/** Every stat of `target` reports one fixed stamp, so a rewrite is
 *  indistinguishable by stamp (the same-size, same-tick collision). */
function pinStamp(target: string): void {
	const pinned = path.resolve(target);
	cacheInternals.stat = (async (p: Parameters<typeof realStat>[0]) => {
		const real = await realStat(p);
		if (path.resolve(String(p)) !== pinned) return real;
		return {
			isFile: () => real.isFile(),
			mtimeMs: 1_000,
			ctimeMs: 1_000,
			size: 4_096,
		};
	}) as typeof cacheInternals.stat;
}

describe('loadPlan plan.json parsed cache', () => {
	let tempDir: string;

	beforeEach(async () => {
		resetSwarmArtifactCache();
		tempDir = await mkdtemp(path.join(tmpdir(), 'opencode-swarm-test-'));
		await mkdir(path.join(tempDir, '.opencode'));
	});

	afterEach(async () => {
		cacheInternals.stat = realStat;
		managerInternals.readPlanJsonUtf8 = realReadPlanJsonUtf8;
		resetSwarmArtifactCache();
		if (existsSync(tempDir)) {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	test('shares parsed plan.json between loadPlanJsonOnly and loadPlan', async () => {
		const testPlan = createTestPlan('Test Plan');
		await writePlanJson(tempDir, testPlan);
		await writePlanMd(tempDir, testPlan);

		const lightweight = await loadPlanJsonOnly(tempDir);
		const full = await loadPlan(tempDir);

		expect(lightweight).toEqual(testPlan);
		expect(full).toEqual(testPlan);
		const stats = getSwarmArtifactCacheStats();
		expect(stats.parsedReadCount).toBe(1);
		expect(stats.parseCount).toBe(1);
		expect(stats.parsedCacheHitCount).toBe(1);
	});

	test('a same-stamp rewrite is not served from the cache when loadPlan holds the new text', async () => {
		const original = createTestPlan('Original title');
		const changed = createTestPlan('Changed title, longer');
		await writePlanJson(tempDir, original);
		await writePlanMd(tempDir, original);
		pinStamp(path.join(tempDir, '.swarm', 'plan.json'));

		expect(await loadPlan(tempDir)).toEqual(original);

		// Same pinned stamp, different bytes: only the text comparison can
		// tell the cached parse is stale.
		await writePlanJson(tempDir, changed);
		await writePlanMd(tempDir, changed);
		expect(await loadPlan(tempDir)).toEqual(changed);

		let stats = getSwarmArtifactCacheStats();
		expect(stats.parsedReadCount).toBe(2);
		expect(stats.parseCount).toBe(2);
		expect(stats.parsedCacheHitCount).toBe(0);

		// The re-read entry is consistent: a text-free reader hits it and
		// sees the new plan.
		expect(await loadPlanJsonOnly(tempDir)).toEqual(changed);
		stats = getSwarmArtifactCacheStats();
		expect(stats.parsedCacheHitCount).toBe(1);
		expect(stats.parseCount).toBe(2);
	});

	test('a write between loadPlan’s read and the cache stamp never caches the old parse', async () => {
		const original = createTestPlan('Original title');
		const changed = createTestPlan('Changed title, longer');
		await writePlanJson(tempDir, original);
		await writePlanMd(tempDir, original);

		// loadPlan's own read returns the original text, then a writer lands
		// before the cache takes its stamp. Later reads are untouched.
		let injected = false;
		managerInternals.readPlanJsonUtf8 = async (directory) => {
			const text = await realReadPlanJsonUtf8(directory);
			if (!injected) {
				injected = true;
				await writePlanJson(tempDir, changed);
			}
			return text;
		};

		await loadPlan(tempDir);
		expect(injected).toBe(true);

		// A reader with no caller text must observe the file on disk, not a
		// parse of the pre-stamp text stored under the post-write stamp.
		expect(await loadPlanJsonOnly(tempDir)).toEqual(changed);
	});
});
