import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildVerificationReceipt } from '../../../src/evidence/receipt';
import {
	capturePhaseGateReport,
	_internals as storeInternals,
	writeExportBundle,
} from '../../../src/evidence/receipt-store';
import { _internals as atomicInternals } from '../../../src/utils/atomic-write';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * A failed export removes its staging tree. On Windows a scanner can hold a
 * file there for a moment. The removal passed `maxRetries` to `fs.rmSync`,
 * which Bun ignores, so the first EBUSY stranded the tree. The retry must be
 * real, bounded, and must not follow a link planted while it waits.
 */
describe('failed receipt export: staging removal on Windows', () => {
	const realDeps = storeInternals.removalDeps;
	const realCopy = storeInternals.copyFile;
	let dir: string;
	let outside: string;

	beforeEach(async () => {
		dir = canonicalMkdtemp('receipt-staging-');
		outside = canonicalMkdtemp('receipt-staging-outside-');
		fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
		fs.mkdirSync(path.join(dir, '.swarm', 'evidence'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.swarm', 'spec.md'), '# Spec\n');
		const entries = [
			{
				id: 'snapshot_identity',
				code: 'SNAP_OK',
				outcome: 'pass',
				evidenceRefs: [
					`plan-structure:${'a'.repeat(64)}`,
					`policy:${'b'.repeat(64)}`,
					`phase-evidence:${'c'.repeat(64)}`,
				],
				responsibleActor: 'architect',
				agentsDispatched: [],
				agentsMissing: [],
				warnings: [],
			},
		];
		await capturePhaseGateReport(dir, {
			schemaVersion: 1,
			phase: 1,
			outcome: 'pass',
			reportHash: createHash('sha256')
				.update(JSON.stringify({ schemaVersion: 1, phase: 1, entries }))
				.digest('hex'),
			entries,
		} as never);
		storeInternals.copyFile = async () => {
			throw new Error('INJECTED_COPY_FAILURE');
		};
	});

	afterEach(() => {
		storeInternals.removalDeps = realDeps;
		storeInternals.copyFile = realCopy;
		safeRmRecursive(dir);
		safeRmRecursive(outside);
	});

	const exportDir = () => path.join(dir, '.swarm', 'plan-export');

	/** The first `failures` removals fail; `onWait` runs instead of a sleep. */
	function injectLock(
		platform: string,
		code: string,
		failures: number,
		onWait: () => void = () => {},
	): { attempts: number; waits: number[] } {
		const seen = { attempts: 0, waits: [] as number[] };
		storeInternals.removalDeps = {
			platform,
			rmSync: ((target, options) => {
				seen.attempts += 1;
				if (seen.attempts <= failures) {
					throw Object.assign(new Error(`${code}: injected, rm`), { code });
				}
				fs.rmSync(target, options);
			}) as typeof fs.rmSync,
			collectGarbageBestEffort: () => {},
			sleep: async (ms) => {
				seen.waits.push(ms);
				onWait();
				// A macrotask, like a real timer: a cleanup that is not awaited
				// must still be unfinished when the export settles.
				await new Promise<void>((resolve) => setImmediate(resolve));
			},
		};
		return seen;
	}

	async function failedExport(): Promise<void> {
		const receipt = await buildVerificationReceipt(dir, 'phase', '1');
		// The export failure must surface, never the removal failure.
		await expect(writeExportBundle(dir, receipt, '# md')).rejects.toThrow(
			'INJECTED_COPY_FAILURE',
		);
	}

	test.each([
		'EBUSY',
		'EPERM',
		'EFAULT',
	])('a short %s lock is waited out and the staging tree is removed', async (code) => {
		const seen = injectLock('win32', code, 2);
		await failedExport();
		expect(seen.attempts).toBe(3);
		expect(fs.readdirSync(exportDir())).toEqual([]);
	});

	test('the loser of a publish race waits for its staging removal too', async () => {
		const receipt = await buildVerificationReceipt(dir, 'phase', '1');
		storeInternals.copyFile = realCopy;
		const realRename = atomicInternals.renameSync;
		atomicInternals.renameSync = (_from, to) => {
			fs.mkdirSync(to, { recursive: true });
			throw Object.assign(new Error('ENOTEMPTY: injected, rename'), {
				code: 'ENOTEMPTY',
			});
		};
		const seen = injectLock('win32', 'EBUSY', 2);
		try {
			const bundle = await writeExportBundle(dir, receipt, '# md');
			expect(seen.attempts).toBe(3);
			expect(fs.readdirSync(exportDir())).toEqual([
				path.basename(bundle.bundleDir),
			]);
		} finally {
			atomicInternals.renameSync = realRename;
		}
	});

	test('a permanent lock ends after 550 ms of waits and leaves the residue', async () => {
		const seen = injectLock('win32', 'EBUSY', Number.POSITIVE_INFINITY);
		await failedExport();
		expect(seen.waits.reduce((sum, ms) => sum + ms, 0)).toBe(550);
		expect(seen.attempts).toBe(seen.waits.length + 1);
		expect(fs.readdirSync(exportDir())).toHaveLength(1);
	});

	test('a junction planted during the wait stops the removal', async () => {
		let victim = '';
		const seen = injectLock('win32', 'EBUSY', 1, () => {
			const [staging] = fs.readdirSync(exportDir());
			victim = path.join(outside, staging, 'keep.txt');
			fs.mkdirSync(path.dirname(victim), { recursive: true });
			fs.writeFileSync(victim, 'keep');
			safeRmRecursive(exportDir());
			fs.symlinkSync(outside, exportDir(), 'junction');
		});
		await failedExport();
		expect(seen.attempts).toBe(1);
		expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
	});

	test('other platforms and other errors are not retried', async () => {
		const linux = injectLock('linux', 'EBUSY', Number.POSITIVE_INFINITY);
		await failedExport();
		expect(linux.attempts).toBe(1);
		const io = injectLock('win32', 'EIO', Number.POSITIVE_INFINITY);
		await failedExport();
		expect(io.attempts).toBe(1);
	});
});
