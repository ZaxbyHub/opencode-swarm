/**
 * ensure-bundled-workflows-ready: mode-workflow readiness at mode entry.
 *
 * Contract (specs/bundled-mode-workflows): the requested bundled workflow must
 * be readable in the private runtime tree before a mode is announced, or the
 * mode reports why it cannot proceed — while host registration stays
 * fail-open and native skill roots stay untouched.
 *
 * Legs:
 * - complete source restores a removed destination (a stale settled
 *   "materialized" registry entry is NOT trusted);
 * - incomplete source (Homebrew staged-layout shape: no .opencode/skills)
 *   yields a typed 'source-missing' result, never a misleading ready;
 * - malformed/unreadable destination (a directory where SKILL.md must be,
 *   a chmod-000 file) is not ready;
 * - bounded budget: a large restore that outlives the budget is 'timeout';
 * - registry-level mode gate: MODE signal only when ready; actionable typed
 *   refusal from an incomplete install; unrelated (non-bundled-mode)
 *   commands keep working; no packageRoot keeps today's behavior;
 * - no writes to the three native skill roots.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { executeSwarmCommand } from '../../../src/commands/command-dispatch';
import {
	_test_exports,
	awaitBundledSkillsMaterialization,
	ensureBundledWorkflowReady,
	syncBundledProjectSkillsIfMissingAsync,
} from '../../../src/config/bundled-skills';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

let root: string;
let pkgRoot: string;

function writeStaticSkill(
	pkg: string,
	slug: string,
	body = 'workflow\n',
): void {
	const dir = path.join(pkg, '.opencode', 'skills', slug);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf-8');
}

function destSkillPath(project: string, slug: string): string {
	return path.join(project, '.swarm', 'bundled-skills', slug, 'SKILL.md');
}

/** Seed a heavy package (64 files per skill × 6 skills) so a restore resync
 * genuinely outlives a 1 ms budget — same precedent as the gate-3364
 * settlement-ownership leg (200 files vs a 1 ms outer race). */
function seedHeavyPackage(): void {
	const slugs = [
		'specify',
		'clarify',
		'discover',
		'consult',
		'council',
		'brainstorm',
	];
	for (const slug of slugs) {
		const dir = path.join(pkgRoot, '.opencode', 'skills', slug);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'SKILL.md'), 'x', 'utf-8');
		for (let i = 0; i < 63; i += 1) {
			fs.writeFileSync(path.join(dir, `extra-${i}.md`), 'x', 'utf-8');
		}
	}
}

beforeEach(() => {
	root = canonicalMkdtemp('readiness-root-');
	pkgRoot = canonicalMkdtemp('readiness-pkg-');
	fs.mkdirSync(path.join(root, '.swarm'), { recursive: true });
	_test_exports.resetBundledProjectSkillSyncCache();
});

afterEach(async () => {
	// A readiness 'timeout' leaves the sync writing into root. Drain it before
	// the reset drops its handle.
	expect(await awaitBundledSkillsMaterialization(root, 60_000)).not.toBe(
		'timeout',
	);
	_test_exports.resetBundledProjectSkillSyncCache();
	removeTreeWithRetry(root);
	removeTreeWithRetry(pkgRoot);
});

describe('ensureBundledWorkflowReady (destination verification)', () => {
	test('ready: a readable destination workflow is reported ready without resyncing', async () => {
		writeStaticSkill(pkgRoot, 'specify', 'specify workflow\n');
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('ready');
		expect(readiness.path).toBe(destSkillPath(root, 'specify'));
		expect(fs.readFileSync(readiness.path, 'utf-8')).toBe('specify workflow\n');
	}, 30_000);

	test('incomplete package (staged-layout shape): source-missing, no misleading ready, no destination writes', async () => {
		// An empty package root is the Homebrew staged-layout shape: dist is
		// present (built) but the static .opencode/skills source tree is not.
		fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true });
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('source-missing');
		expect(fs.existsSync(destSkillPath(root, 'specify'))).toBe(false);
		// The sync itself stays fail-open for such a package.
		await expect(
			syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true),
		).resolves.toBeUndefined();
	}, 30_000);

	test('restores a removed destination skill without trusting the stale settled entry', async () => {
		writeStaticSkill(pkgRoot, 'specify', 'specify workflow\n');
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		fs.rmSync(path.dirname(destSkillPath(root, 'specify')), {
			recursive: true,
			force: true,
		});
		// The registry entry is SETTLED 'materialized' and still reads 'ready'
		// — the stale-success hole. Readiness must not trust it.
		expect(_test_exports.materializationOutcomeFor(root)).toBe('materialized');
		expect(await awaitBundledSkillsMaterialization(root, 1_000)).toBe('ready');
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('restored');
		expect(fs.readFileSync(destSkillPath(root, 'specify'), 'utf-8')).toBe(
			'specify workflow\n',
		);
	}, 30_000);

	test('malformed destination: a directory where SKILL.md must be is not ready (restore-failed)', async () => {
		writeStaticSkill(pkgRoot, 'specify', 'specify workflow\n');
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		const destFile = destSkillPath(root, 'specify');
		fs.rmSync(destFile, { force: true });
		fs.mkdirSync(destFile, { recursive: true }); // a directory at the file path
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('restore-failed');
	}, 30_000);

	test.skipIf(process.platform === 'win32')(
		'unreadable destination file (chmod 000) is not ready',
		async () => {
			writeStaticSkill(pkgRoot, 'specify', 'specify workflow\n');
			await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
			const destFile = destSkillPath(root, 'specify');
			fs.chmodSync(destFile, 0);
			const readiness = await ensureBundledWorkflowReady(
				root,
				pkgRoot,
				'specify',
			);
			// The resync cannot read the unreadable destination to compare, so
			// the copy fails and the destination stays unreadable: the mode
			// must not read 'ready' from a file it cannot read.
			expect(['restore-failed', 'timeout']).toContain(readiness.status);
			fs.chmodSync(destFile, 0o644);
		},
		30_000,
	);

	test('bounded: a restore that outlives the budget reports timeout and never throws', async () => {
		seedHeavyPackage();
		const startedAt = performance.now();
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
			1,
		);
		const elapsed = performance.now() - startedAt;
		// The budget abandons the wait, not the copy. Join the copy before the
		// teardown deletes the trees it still writes to (EBUSY on Windows).
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		expect(_test_exports.materializationOutcomeFor(root)).toBe('materialized');
		expect(readiness.status).toBe('timeout');
		expect(elapsed).toBeLessThanOrEqual(5_000);
	}, 60_000);
});

describe('mode command readiness gate (registry)', () => {
	test('healthy: a complete install emits the MODE signal and materializes the workflow', async () => {
		writeStaticSkill(pkgRoot, 'specify', 'specify workflow\n');
		const result = await executeSwarmCommand({
			directory: root,
			agents: {},
			sessionID: 'readiness-1',
			tokens: ['specify', 'Check readiness'],
			packageRoot: pkgRoot,
		});
		expect(result.text).toBe('[MODE: SPECIFY] Check readiness');
		expect(fs.readFileSync(destSkillPath(root, 'specify'), 'utf-8')).toBe(
			'specify workflow\n',
		);
	}, 30_000);

	test('incomplete install: typed actionable refusal, no [MODE:] signal', async () => {
		fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true }); // staged shape
		const result = await executeSwarmCommand({
			directory: root,
			agents: {},
			sessionID: 'readiness-2',
			tokens: ['specify', 'Check readiness'],
			packageRoot: pkgRoot,
		});
		expect(result.text.startsWith('[MODE:')).toBe(false);
		expect(result.text).toContain('specify');
		expect(result.text).toContain('.swarm/bundled-skills/specify/SKILL.md');
		// Actionable: a recovery direction, not a bare failure.
		expect(result.text).toMatch(/reinstall|recovery/i);
	}, 30_000);

	test('unrelated (non-bundled-mode) command keeps working from an incomplete install', async () => {
		fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true }); // staged shape
		const result = await executeSwarmCommand({
			directory: root,
			agents: {},
			sessionID: 'readiness-3',
			tokens: ['analyze'],
			packageRoot: pkgRoot,
		});
		// analyze is not a bundled-skill mode: its output is unchanged.
		expect(result.text.startsWith('[MODE: ANALYZE]')).toBe(true);
	}, 30_000);

	test('no packageRoot: today\u2019s behavior is preserved (no readiness gate)', async () => {
		const result = await executeSwarmCommand({
			directory: root,
			agents: {},
			sessionID: 'readiness-4',
			tokens: ['specify', 'Check readiness'],
		});
		expect(result.text).toBe('[MODE: SPECIFY] Check readiness');
	}, 30_000);
});

describe('native skill roots stay untouched by readiness restore', () => {
	test('sync + readiness restore never write to .opencode/skills, .claude/skills, .agents/skills', async () => {
		writeStaticSkill(pkgRoot, 'specify', 'plugin copy\n');
		const sentinels: Array<[string, Buffer]> = [
			['.opencode', Buffer.from('native opencode\n')],
			['.claude', Buffer.from('native claude\n')],
			['.agents', Buffer.from('native agents\n')],
		];
		const nativePaths: string[] = [];
		for (const [nativeRoot, bytes] of sentinels) {
			const nativePath = path.join(
				root,
				nativeRoot,
				'skills',
				'specify',
				'SKILL.md',
			);
			fs.mkdirSync(path.dirname(nativePath), { recursive: true });
			fs.writeFileSync(nativePath, bytes);
			nativePaths.push(nativePath);
		}
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		// Delete the private copy to force the restore path.
		fs.rmSync(path.dirname(destSkillPath(root, 'specify')), {
			recursive: true,
			force: true,
		});
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('restored');
		for (let i = 0; i < sentinels.length; i += 1) {
			expect(fs.readFileSync(nativePaths[i])).toEqual(sentinels[i][1]);
		}
	}, 30_000);
});
