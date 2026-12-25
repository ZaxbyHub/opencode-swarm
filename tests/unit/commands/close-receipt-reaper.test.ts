import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { reapPlanExportReceiptBundles } from '../../../src/commands/close/clean-stage';
import { _internals } from '../../../src/commands/close/internals';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * FB-003 (swarm-pr-review PR #3550): the close plan-export sweep is the
 * reaper the retention registry's `verification-receipts` row cites as its
 * keyspaceBound. It must remove published receipt bundle directories and
 * crashed-export staging trees — while preserving non-matching entries
 * (SWARM_PLAN artifacts, foreign names) and never following a planted
 * symlink at a grammar-matching name.
 */

function makeExportDir(): string {
	const dir = canonicalMkdtemp('receipt-reaper-');
	fs.mkdirSync(path.join(dir, '.swarm', 'plan-export'), { recursive: true });
	return dir;
}

function touchBundle(dir: string, name: string): string {
	const target = path.join(dir, '.swarm', 'plan-export', name);
	fs.mkdirSync(target, { recursive: true });
	fs.writeFileSync(
		path.join(target, 'receipt.json'),
		JSON.stringify({ format_version: '1.0.0' }),
	);
	return target;
}

describe('close plan-export receipt-bundle reaper (FB-003)', () => {
	test('removes published bundles and staging residue, keeps everything else', async () => {
		const dir = makeExportDir();
		const warnings: string[] = [];
		try {
			const bundle = touchBundle(dir, 'receipt-phase-1-0123456789ab');
			const taskBundle = touchBundle(dir, 'receipt-task-1.1-abcdef012345');
			const staging = touchBundle(
				dir,
				'.receipt-phase-1-0123456789ac.tmp-4242-1730000000000',
			);
			// Non-grammar entries must survive untouched.
			fs.writeFileSync(
				path.join(dir, '.swarm', 'plan-export', 'SWARM_PLAN.json'),
				'{}',
			);
			const foreign = touchBundle(dir, 'receipt-not-a-bundle');
			fs.mkdirSync(path.join(dir, '.swarm', 'plan-export', 'evidence-x'));

			const removed = await reapPlanExportReceiptBundles(dir, (m) =>
				warnings.push(m),
			);
			expect(removed).toBe(3);
			expect(fs.existsSync(bundle)).toBe(false);
			expect(fs.existsSync(taskBundle)).toBe(false);
			expect(fs.existsSync(staging)).toBe(false);
			expect(
				fs.existsSync(
					path.join(dir, '.swarm', 'plan-export', 'SWARM_PLAN.json'),
				),
			).toBe(true);
			expect(fs.existsSync(foreign)).toBe(true);
			expect(warnings).toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a planted symlink at a grammar-matching name is preserved, never followed or deleted through', async () => {
		const dir = makeExportDir();
		const outside = canonicalMkdtemp('receipt-reaper-outside-');
		const warnings: string[] = [];
		try {
			// A real directory outside the project masquerading under a
			// bundle-shaped name via symlink — deletion must refuse to recurse
			// through the link (same containment doctrine as the write sinks).
			fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep me');
			fs.symlinkSync(
				outside,
				path.join(dir, '.swarm', 'plan-export', 'receipt-phase-1-000000000000'),
				'junction',
			);
			const removed = await reapPlanExportReceiptBundles(dir, (m) =>
				warnings.push(m),
			);
			expect(removed).toBe(0);
			expect(fs.existsSync(path.join(outside, 'precious.txt'))).toBe(true);
			expect(
				warnings.some((w) => w.includes('Preserved bundle-shaped symlink')),
			).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	test('a junction planted AT .swarm/plan-export aborts the sweep; nothing outside is deleted', async () => {
		const dir = makeExportDir();
		const outside = canonicalMkdtemp('receipt-reaper-parent-');
		const warnings: string[] = [];
		try {
			// The model plants a junction over plan-export during the session;
			// close must refuse to traverse it, not reap through to outside.
			fs.rmSync(path.join(dir, '.swarm', 'plan-export'), {
				recursive: true,
				force: true,
			});
			const victim = path.join(outside, 'receipt-phase-1-000000000000');
			fs.mkdirSync(victim, { recursive: true });
			fs.writeFileSync(path.join(victim, 'receipt.json'), '{}');
			fs.symlinkSync(
				outside,
				path.join(dir, '.swarm', 'plan-export'),
				'junction',
			);
			const removed = await reapPlanExportReceiptBundles(dir, (m) =>
				warnings.push(m),
			);
			expect(removed).toBe(0);
			expect(fs.existsSync(path.join(victim, 'receipt.json'))).toBe(true);
			expect(
				warnings.some((w) => w.includes('Refusing to traverse')),
				JSON.stringify(warnings),
			).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	test('runCleanStage wires the reaper (source pin: deleting the call must go red)', () => {
		const source = fs.readFileSync(
			path.join(import.meta.dir, '../../../src/commands/close/clean-stage.ts'),
			'utf8',
		);
		const runStageStart = source.indexOf('export async function runCleanStage');
		expect(runStageStart).toBeGreaterThan(-1);
		expect(source.slice(runStageStart)).toContain(
			'reapPlanExportReceiptBundles(',
		);
	});

	test('absent plan-export directory is a silent no-op', async () => {
		const dir = canonicalMkdtemp('receipt-reaper-missing-');
		try {
			const warnings: string[] = [];
			const removed = await reapPlanExportReceiptBundles(dir, (m) =>
				warnings.push(m),
			);
			expect(removed).toBe(0);
			expect(warnings).toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * `fs.rm` got `maxRetries`, which Bun ignores: a scanner that held one file for
 * a moment made the only attempt fail and the bundle stayed until a later close.
 */
describe('receipt-bundle reaper: short Windows locks', () => {
	const saved = { ..._internals };
	const cleanup: string[] = [];

	afterEach(() => {
		_internals.platform = saved.platform;
		_internals.rmSync = saved.rmSync;
		_internals.sleep = saved.sleep;
		_internals.collectGarbageBestEffort = saved.collectGarbageBestEffort;
		for (const dir of cleanup.splice(0)) safeRmRecursive(dir);
	});

	/** The first `failures` removals fail; `onWait` runs instead of a sleep. */
	function injectLock(
		platform: string,
		failures: number,
		onWait: () => void = () => {},
	): { attempts: number; waits: number[] } {
		const seen = { attempts: 0, waits: [] as number[] };
		_internals.platform = platform;
		_internals.collectGarbageBestEffort = () => {};
		_internals.sleep = async (ms) => {
			seen.waits.push(ms);
			onWait();
		};
		_internals.rmSync = ((target, options) => {
			seen.attempts += 1;
			if (seen.attempts <= failures) {
				throw Object.assign(new Error('EBUSY: injected, rm'), {
					code: 'EBUSY',
				});
			}
			fs.rmSync(target, options);
		}) as typeof fs.rmSync;
		return seen;
	}

	function seedBundle(): { dir: string; bundle: string } {
		const dir = makeExportDir();
		cleanup.push(dir);
		return { dir, bundle: touchBundle(dir, 'receipt-phase-1-0123456789ab') };
	}

	test('waits out the lock and removes the bundle without a warning', async () => {
		const { dir, bundle } = seedBundle();
		const seen = injectLock('win32', 2);
		const warnings: string[] = [];
		expect(
			await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m)),
		).toBe(1);
		expect(seen.attempts).toBe(3);
		expect(fs.existsSync(bundle)).toBe(false);
		expect(warnings).toEqual([]);
	});

	test.each([
		['win32', 550],
		['linux', 0],
	])('a permanent lock on %s warns after %d ms of waits', async (platform, total) => {
		const { dir, bundle } = seedBundle();
		const seen = injectLock(platform, Number.POSITIVE_INFINITY);
		const warnings: string[] = [];
		expect(
			await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m)),
		).toBe(0);
		expect(seen.waits.reduce((sum, ms) => sum + ms, 0)).toBe(total);
		expect(seen.attempts).toBe(seen.waits.length + 1);
		expect(fs.existsSync(bundle)).toBe(true);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('EBUSY: injected, rm');
	});

	test.each([
		'plan-export',
		'bundle',
	])('a junction planted at the %s during the wait stops the removal', async (where) => {
		const { dir, bundle } = seedBundle();
		const outside = canonicalMkdtemp('receipt-reaper-swap-');
		cleanup.push(outside);
		const swapped = where === 'bundle' ? bundle : path.dirname(bundle);
		const victimDir =
			where === 'bundle' ? outside : path.join(outside, path.basename(bundle));
		fs.mkdirSync(victimDir, { recursive: true });
		fs.writeFileSync(path.join(victimDir, 'keep.txt'), 'keep');
		const seen = injectLock('win32', 1, () => {
			safeRmRecursive(swapped);
			fs.symlinkSync(outside, swapped, 'junction');
		});
		const warnings: string[] = [];
		expect(
			await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m)),
		).toBe(0);
		expect(seen.attempts).toBe(1);
		expect(fs.readFileSync(path.join(victimDir, 'keep.txt'), 'utf8')).toBe(
			'keep',
		);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('became a link during removal');
	});

	test('locked bundles share one wait budget, then get one attempt each', async () => {
		const { dir } = seedBundle();
		for (let i = 1; i < 10; i++) {
			touchBundle(dir, `receipt-phase-${i}-abcdef012345`);
		}
		const seen = injectLock('win32', Number.POSITIVE_INFINITY);
		const warnings: string[] = [];
		await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m));
		expect(warnings).toHaveLength(10);
		expect(seen.waits).toEqual([50, 150, 350]);
		expect(seen.attempts).toBe(10 + seen.waits.length);
	});

	test('a bundle that needs part of the budget leaves the rest for the next', async () => {
		const { dir } = seedBundle();
		touchBundle(dir, 'receipt-phase-2-0123456789ab');
		// The first bundle is free after one wait; the second stays locked.
		const seen = injectLock('win32', 0);
		const counted = _internals.rmSync;
		let first: unknown;
		_internals.rmSync = ((target, options) => {
			first ??= target;
			if (target !== first || seen.waits.length === 0) {
				seen.attempts += 1;
				throw Object.assign(new Error('EBUSY: injected, rm'), {
					code: 'EBUSY',
				});
			}
			counted(target, options);
		}) as typeof fs.rmSync;
		const warnings: string[] = [];
		expect(
			await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m)),
		).toBe(1);
		expect(seen.waits).toEqual([50, 50, 150]);
		expect(warnings).toHaveLength(1);
	});

	test('a bundle that disappears during the wait is not a failure', async () => {
		const { dir, bundle } = seedBundle();
		injectLock('win32', 1, () => safeRmRecursive(bundle));
		const warnings: string[] = [];
		await reapPlanExportReceiptBundles(dir, (m) => warnings.push(m));
		expect(warnings).toEqual([]);
	});
});
