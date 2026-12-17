/**
 * Guard states of agent-activity doFlush's lost-update guard (issue #4209;
 * review findings K6, K8, K10, NEW-A, F1, F2, F5). The race itself (a
 * concurrent host edit inside the guarded window, the exact retry bound) is
 * pinned in agent-activity-lost-update-regression.test.ts.
 *
 * `statStampOrNull` has three outcomes and every one is pinned here:
 * - a stamp (regular file): each field (mtimeMs, ctimeMs, size) is pinned
 *   separately with synthetic stamps through `_internals.stat`;
 * - `null` only for a stat error whose code is exactly ENOENT (absent: the
 *   flush creates the file);
 * - STAT_FAILED for any other stat error and for a non-regular file (skip).
 * When the stamps match on an existing file but the read returned null
 * (readSwarmFileAsync maps non-ENOENT read errors to null), the flush skips
 * instead of writing '' + section over the body. That check runs AFTER the
 * stamp compare, so a delete between stat and read retries instead. Every
 * skip leaves pendingEvents for the next trigger and emits a warning that is
 * visible only under OPENCODE_SWARM_DEBUG=1.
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

const nonRegularStat = (async () =>
	({
		isFile: () => false,
		mtimeMs: 1,
		ctimeMs: 1,
		size: 0,
	}) as unknown as StatResult) as typeof realStat;

const failingStat = (error: Error) =>
	(async () => {
		throw error;
	}) as typeof realStat;

const coded = (message: string, code: string) =>
	Object.assign(new Error(message), { code });

describe('agent-activity — lost-update guard states (#4209)', () => {
	let tempDir: string;
	let contextPath: string;

	beforeEach(async () => {
		resetSwarmState();
		agentActivityInternals.stat = realStat;
		utilsInternals.readCachedTextFile = realReadCached;
		tempDir = canonicalMkdtemp('agent-activity-guard-');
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

	test('a delete between the first stamp and the read retries, then creates the file (F1)', async () => {
		// The first stamp sees the file, then it is deleted before the read,
		// so the read returns null. The stamps differ (stamp vs absent), so
		// the flush must retry and create the file. Running the unreadable
		// check BEFORE the stamp compare would skip here instead.
		await writeFile(contextPath, '# Context\n\nbody to be deleted\n', 'utf-8');
		let statCalls = 0;
		agentActivityInternals.stat = (async (p: string) => {
			// Count BEFORE the stat: calls 2-4 throw ENOENT and must count too.
			const call = ++statCalls;
			const s = await realStat(p);
			if (call === 1) await rm(contextPath, { force: true });
			return s;
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		expect(statCalls).toBe(4);
		const content = await Bun.file(contextPath).text();
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('a non-regular file skips the flush instead of counting as absent (F2)', async () => {
		const body = '# Context\n\nbody that must survive\n';
		await writeFile(contextPath, body, 'utf-8');
		agentActivityInternals.stat = nonRegularStat;

		await _flushForTesting(tempDir);

		expect(await Bun.file(contextPath).text()).toBe(body);
		expect(swarmState.pendingEvents).toBe(1);
	});

	test.each([
		['a code-less error', new Error('boom')],
		['EIO', coded('injected EIO', 'EIO')],
		['ENOMEM (ENO prefix, not ENOENT)', coded('injected ENOMEM', 'ENOMEM')],
		[
			'EACCES whose message mentions ENOENT',
			coded('ENOENT: no such file or directory (wrapped)', 'EACCES'),
		],
	] as const)('only code === ENOENT means absent: %s skips the flush', async (_name, error) => {
		const body = '# Context\n\nbody that must survive\n';
		await writeFile(contextPath, body, 'utf-8');
		agentActivityInternals.stat = failingStat(error);

		await _flushForTesting(tempDir);

		expect(await Bun.file(contextPath).text()).toBe(body);
		expect(swarmState.pendingEvents).toBe(1);
	});

	test('a host that creates context.md mid-flush (absent, then a stamp) is a conflict: one retry keeps its content', async () => {
		const hostBody = '# Context\n\nHOST-CREATED-DURING-FLUSH anchor\n';
		let statCalls = 0;
		agentActivityInternals.stat = (async (p: string) => {
			statCalls++;
			if (statCalls === 2) await writeFile(contextPath, hostBody, 'utf-8');
			return realStat(p);
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		expect(statCalls).toBe(4);
		const content = await Bun.file(contextPath).text();
		expect(content).toContain('HOST-CREATED-DURING-FLUSH anchor');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('a host that deletes context.md mid-flush (a stamp, then absent) is a conflict: one retry recreates it', async () => {
		await writeFile(contextPath, '# Context\n\nto be deleted\n', 'utf-8');
		let statCalls = 0;
		agentActivityInternals.stat = (async (p: string) => {
			statCalls++;
			if (statCalls === 2) await rm(contextPath, { force: true });
			return realStat(p);
		}) as typeof realStat;

		await _flushForTesting(tempDir);

		expect(statCalls).toBe(4);
		const content = await Bun.file(contextPath).text();
		expect(content).toContain('## Agent Activity');
		expect(content).toContain('test-tool');
		expect(swarmState.pendingEvents).toBe(0);
	});

	describe('skip warnings are observable under OPENCODE_SWARM_DEBUG=1 (F5)', () => {
		// warn() emits only when OPENCODE_SWARM_DEBUG=1 (src/utils/logger.ts),
		// so these tests enable it and collect console.warn output.
		const KEYS = [
			'context.md stat failed',
			'exists but could not be read',
			'changed concurrently',
			'is not a regular file',
		] as const;
		let warns: string[];
		let realWarn: typeof console.warn;
		let realDebug: string | undefined;

		beforeEach(() => {
			realDebug = process.env.OPENCODE_SWARM_DEBUG;
			process.env.OPENCODE_SWARM_DEBUG = '1';
			warns = [];
			realWarn = console.warn;
			console.warn = (...args: unknown[]) => {
				warns.push(args.map(String).join(' '));
			};
		});

		afterEach(() => {
			console.warn = realWarn;
			if (realDebug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = realDebug;
		});

		// Exactly one warning carries `key`, and none carries another key.
		const expectOnlyWarning = (key: (typeof KEYS)[number]) => {
			for (const k of KEYS) {
				const n = warns.filter((w) => w.includes(k)).length;
				expect({ k, n }).toEqual({ k, n: k === key ? 1 : 0 });
			}
		};

		test('a stat failure warns "context.md stat failed"', async () => {
			await writeFile(contextPath, 'body\n', 'utf-8');
			agentActivityInternals.stat = failingStat(coded('injected', 'EACCES'));

			await _flushForTesting(tempDir);

			expectOnlyWarning('context.md stat failed');
		});

		test('an unreadable file warns "exists but could not be read"', async () => {
			await writeFile(contextPath, 'body\n', 'utf-8');
			utilsInternals.readCachedTextFile = async () => {
				throw coded('injected', 'EIO');
			};

			await _flushForTesting(tempDir);

			expectOnlyWarning('exists but could not be read');
		});

		test('exhausted retries warn "changed concurrently"', async () => {
			await writeFile(contextPath, 'body\n', 'utf-8');
			let statCalls = 0;
			agentActivityInternals.stat = (async (p: string) => {
				statCalls++;
				// Distinct lengths; bounded so a regression cannot loop forever.
				if (statCalls >= 2 && statCalls <= 12) {
					await writeFile(
						contextPath,
						`body${'x'.repeat(statCalls)}\n`,
						'utf-8',
					);
				}
				return realStat(p);
			}) as typeof realStat;

			await _flushForTesting(tempDir);

			expectOnlyWarning('changed concurrently');
		});

		test('a non-regular file warns "is not a regular file"', async () => {
			await writeFile(contextPath, 'body\n', 'utf-8');
			agentActivityInternals.stat = nonRegularStat;

			await _flushForTesting(tempDir);

			expectOnlyWarning('is not a regular file');
		});
	});
});
