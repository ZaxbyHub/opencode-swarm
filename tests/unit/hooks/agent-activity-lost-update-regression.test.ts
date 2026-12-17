/**
 * Regression: issue #4209 — a concurrent host tool edit to `.swarm/context.md`
 * landing between agent-activity doFlush's read and its write is silently
 * clobbered by the flush's full-body rewrite (lost update). Field incident
 * 2026-12-16 19:36Z (l48 production): a QA-gate batch completion
 * (summaries/S717.json, 19:34:10Z) spiked tool-event density and fired a
 * fire-and-forget flush whose read predated the architect's 48s edit write
 * (19:36:09–19:36:57Z); the flush's atomicWriteFile landed seconds later and
 * rewrote the whole file from the pre-edit body, deleting the freshly
 * written W16 anchor block. The next architect edit failed with
 * `oldString not found` at 20:39:36Z.
 *
 * The guard under test: doFlush captures a stat stamp BEFORE its read and
 * re-stats after the read, before the atomic write starts; on a mismatch it
 * re-reads (fresh content including the concurrent edit) and re-applies the
 * section, bounded by MAX_FLUSH_CONFLICT_RETRIES, then skips the flush
 * entirely (fail-open) — the activity table is disposable, the concurrent
 * body is not.
 *
 * The guard NARROWS the race; it does not close it. These tests inject the
 * concurrent write through the `_internals.stat` DI seam (same pattern as
 * swarm-artifact-cache tests) at the flush's SECOND stat call, which is always
 * INSIDE the guarded window. They do not model the field incident's timing,
 * and they cannot exercise the residual window: a write that lands after the
 * final stamp (atomicWriteFile's setImmediate yield, temp write, fsync,
 * rename) is still overwritten, and a same-size rewrite within one filesystem
 * timestamp tick is invisible to the mtime/ctime/size stamp. A follow-up
 * issue tracks the residual window. Because of that tick limit, every
 * injected write here changes the file's length, so a coarse-timestamp
 * filesystem still sees a new stamp.
 *
 * The second describe block pins each stamp field, the stamp-before-read
 * ordering, and the guard's three states: absent (ENOENT, create), unreadable
 * (skip) and stat failure (skip).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	_flushForTesting,
	_internals as agentActivityInternals,
} from '../../../src/hooks/agent-activity';
import { _internals as utilsInternals } from '../../../src/hooks/utils';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const realStat = agentActivityInternals.stat;
const realReadCached = utilsInternals.readCachedTextFile;
type StatResult = Awaited<ReturnType<typeof realStat>>;

describe('agent-activity — lost-update guard on concurrent context.md edits (#4209)', () => {
	let tempDir: string;
	let contextPath: string;

	beforeEach(async () => {
		resetSwarmState();
		agentActivityInternals.stat = realStat;
		utilsInternals.readCachedTextFile = realReadCached;
		tempDir = canonicalMkdtemp('agent-activity-lost-');
		await mkdir(join(tempDir, '.swarm'), { recursive: true });
		contextPath = join(tempDir, '.swarm', 'context.md');
		swarmState.toolAggregates.set('test-tool', {
			tool: 'test-tool',
			count: 1,
			successCount: 1,
			failureCount: 0,
			totalDuration: 100,
		});
		swarmState.pendingEvents = 1;
	});

	afterEach(async () => {
		agentActivityInternals.stat = realStat;
		utilsInternals.readCachedTextFile = realReadCached;
		await rm(tempDir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	});

	test('concurrent host edit between read and write is preserved; activity section still applied', async () => {
		const originalBody =
			'# Context\n\n## Status\n\nRound W16 anchor: BEFORE-BATTERY.\n';
		await writeFile(contextPath, originalBody, 'utf-8');

		const concurrentBody =
			'# Context\n\n## Status\n\nRound W16 anchor: BEFORE-BATTERY.\n\nW16-ABSCHLUSS-COMMIT cf4b086 — anchor block written by the host edit tool.\n';

		let statCalls = 0;
		agentActivityInternals.stat = (async (p: string) => {
			statCalls++;
			// stat call #2 is the re-stamp of flush attempt 1: the host edit
			// lands after the flush's read, inside the guarded window. The
			// concurrent body is longer than the original, so the size field
			// changes even on a coarse-timestamp filesystem.
			if (statCalls === 2) {
				await writeFile(contextPath, concurrentBody, 'utf-8');
			}
			return realStat(p);
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		const content = await Bun.file(contextPath).text();
		// The concurrent host edit MUST survive the flush (pre-fix: lost).
		expect(content).toContain('W16-ABSCHLUSS-COMMIT cf4b086');
		expect(content).toContain('BEFORE-BATTERY');
		// The activity section must still be applied on the fresh body.
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
	});

	test('persistent conflict skips the flush (fail-open) instead of clobbering', async () => {
		// The file already carries an OLD activity section; when every retry
		// window sees a fresh concurrent write, the guard must exhaust its
		// retries and skip, leaving both the host content and the old
		// activity section untouched.
		const originalBody =
			'# Context\n\n## Status\n\nanchor v1\n\n## Agent Activity\n\n| old-activity-row |\n';
		await writeFile(contextPath, originalBody, 'utf-8');

		let statCalls = 0;
		let conflictVersion = 0;
		agentActivityInternals.stat = (async (p: string) => {
			statCalls++;
			// Every stat from the first re-stamp onward performs a NEW host
			// write, so every retry conflicts. Each version is one byte longer
			// than the last, so the size field moves even when consecutive
			// writes share a coarse timestamp tick. Injection stops after
			// call 12: an unbounded retry loop then stops conflicting, writes,
			// and fails the assertions below instead of hanging to a timeout.
			if (statCalls >= 2 && statCalls <= 12) {
				conflictVersion++;
				await writeFile(
					contextPath,
					`# Context\n\n## Status\n\nanchor host-v${conflictVersion} ${'x'.repeat(conflictVersion)}\n\n## Agent Activity\n\n| old-activity-row |\n`,
					'utf-8',
				);
			}
			return realStat(p);
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		const content = await Bun.file(contextPath).text();
		// Host content survives.
		expect(content).toContain('anchor host-v');
		// The old activity section was NOT replaced by a fresh flush.
		expect(content).toContain('| old-activity-row |');
		expect(content).not.toContain('test-tool');
		// Exact attempt count: 2 stamps per attempt x (MAX_FLUSH_CONFLICT_RETRIES
		// = 2, plus the first attempt) = 6. A literal, not a value derived from
		// the source constant, so retries=1 (4), retries=3 (8) and an unbounded
		// loop (14, then a write) all fail here.
		expect(statCalls).toBe(6);
		// The skip leaves pendingEvents for the next trigger.
		expect(swarmState.pendingEvents).toBe(1);
	});

	test('no conflict: flush still applies the section and preserves the body', async () => {
		const originalBody = '# Context\n\n## Status\n\nstable body\n';
		await writeFile(contextPath, originalBody, 'utf-8');

		await _flushForTesting(tempDir);

		const content = await Bun.file(contextPath).text();
		expect(content).toContain('stable body');
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});
	// --- Guard states (#4209 review K8, K10, K6, NEW-A) ---------------------

	const BASE = { mtimeMs: 1000, ctimeMs: 1000, size: 10 };
	test.each([
		['mtimeMs', { ...BASE, mtimeMs: 2000 }],
		['ctimeMs', { ...BASE, ctimeMs: 2000 }],
		['size', { ...BASE, size: 11 }],
	] as const)('a change in %s alone is a conflict: one retry, then the write lands', async (_field, changed) => {
		// Synthetic Stats-like stamps: only stat call #2 (attempt 1's
		// re-stamp) differs from the base, and only in one field. Dropping
		// that field from the compare makes attempt 1 write (2 stat calls).
		await writeFile(contextPath, '# Context\n\nfield body\n', 'utf-8');
		let statCalls = 0;
		agentActivityInternals.stat = (async () => {
			statCalls++;
			const s = statCalls === 2 ? changed : BASE;
			return { isFile: () => true, ...s } as unknown as StatResult;
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		expect(statCalls).toBe(4);
		const content = await Bun.file(contextPath).text();
		expect(content).toContain('field body');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('the first stamp is taken BEFORE the read: an edit during the read is kept', async () => {
		// The read returns the OLD content, then a host edit of a different
		// length lands before the read resolves. Stamping after the read
		// would see two identical stamps and write the old body back.
		await writeFile(contextPath, '# Context\n\nold body\n', 'utf-8');
		const hostEdit =
			'# Context\n\nold body\n\nHOST-EDIT-DURING-READ anchor block\n';
		let reads = 0;
		utilsInternals.readCachedTextFile = async (filePath, directRead) => {
			reads++;
			const value = await realReadCached(filePath, directRead);
			if (reads === 1) await writeFile(contextPath, hostEdit, 'utf-8');
			return value;
		};

		await _flushForTesting(tempDir);

		expect(reads).toBe(2);
		const content = await Bun.file(contextPath).text();
		expect(content).toContain('HOST-EDIT-DURING-READ anchor block');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('an existing file whose read fails (EIO) is not rewritten', async () => {
		// readSwarmFileAsync maps a non-ENOENT read error to null. Before the
		// fix, doFlush wrote '' + section and erased the body.
		const body = '# Context\n\n## Status\n\nbody that must survive\n';
		await writeFile(contextPath, body, 'utf-8');
		utilsInternals.readCachedTextFile = async () => {
			throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
		};

		await _flushForTesting(tempDir);

		expect(await Bun.file(contextPath).text()).toBe(body);
		expect(swarmState.pendingEvents).toBe(1);
	});

	test.each([
		1, 2,
	])('a non-ENOENT stat error (EACCES) on stat call #%d skips the flush', async (failingCall) => {
		// The read itself succeeds here, so a guard that maps the stat error
		// to null ("unchanged") would append the section and zero
		// pendingEvents; the exact-body assertion catches that.
		const body = '# Context\n\n## Status\n\nbody that must survive\n';
		await writeFile(contextPath, body, 'utf-8');
		let statCalls = 0;
		agentActivityInternals.stat = (async (p: string) => {
			statCalls++;
			if (statCalls === failingCall) {
				throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
			}
			return realStat(p);
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		expect(statCalls).toBe(failingCall);
		expect(await Bun.file(contextPath).text()).toBe(body);
		expect(swarmState.pendingEvents).toBe(1);
	});

	test('a missing context.md (stat ENOENT) is still created with the section', async () => {
		await _flushForTesting(tempDir);

		const content = await Bun.file(contextPath).text();
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('an empty context.md still flushes (only null content means unreadable)', async () => {
		await writeFile(contextPath, '', 'utf-8');

		await _flushForTesting(tempDir);

		const content = await Bun.file(contextPath).text();
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});
});
