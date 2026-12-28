/**
 * The knowledge injector starts bookkeeping writes that it does not await.
 * They must not delay the hook, and `drainKnowledgeInjectionWrites` must wait
 * for all of them: a write that outlives its caller is lost when the process
 * exits, and it re-creates `.swarm/` (or holds the `.swarm` lock directory,
 * EBUSY on Windows) while the caller removes the project folder.
 *
 * Each write is held on a gate, so no assertion depends on timing.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { KnowledgeConfigSchema } from '../../../src/config/schema';
import { injectDelegateDirectivesBefore } from '../../../src/hooks/delegate-directive-injection';
import { readKnowledgeEvents } from '../../../src/hooks/knowledge-events';
import {
	_internals,
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
	injectForDelegate,
	trackInjectionWrite,
} from '../../../src/hooks/knowledge-injector';
import type { RankedEntry } from '../../../src/hooks/knowledge-reader';
import type { MessageWithParts } from '../../../src/hooks/knowledge-types';
import { resetSwarmState, swarmState } from '../../../src/state';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SESSION = 'write-drain-session';
const WRITES = [
	'recordKnowledgeShown',
	'recordLessonsShown',
	'confirmEntriesPhase',
] as const;
const config = KnowledgeConfigSchema.parse({ hive_enabled: false });
const original = { ..._internals };

let dir: string;
let openGate: () => void;
let releaseHung = () => {};
let started: string[];
let writes: Promise<void>[];

const entry = {
	id: 'K-drain',
	tier: 'swarm',
	lesson: 'drain bookkeeping before teardown',
	category: 'process',
	tags: [],
	scope: 'global',
	confidence: 0.9,
	status: 'established',
	confirmed_by: [],
	project_name: 'p',
	retrieval_outcomes: {
		applied_count: 0,
		succeeded_after_count: 0,
		failed_after_count: 0,
	},
	schema_version: 2,
	created_at: '2024-01-01T00:00:00.000Z',
	updated_at: '2024-01-01T00:00:00.000Z',
	relevanceScore: { category: 0.5, confidence: 0.9, keywords: 0 },
	finalScore: 0.9,
} as RankedEntry;

/** Hold the real write `name` until the gate opens. */
function hold(name: (typeof WRITES)[number], gate: Promise<void>): void {
	const real = original[name] as (...args: unknown[]) => Promise<void>;
	(_internals as Record<string, unknown>)[name] = (...args: unknown[]) => {
		started.push(name);
		const write = gate.then(() => real(...args));
		writes.push(write);
		return write;
	};
}

beforeEach(() => {
	resetSwarmState();
	dir = canonicalMkdtemp('injector-write-drain-');
	mkdirSync(path.join(dir, '.swarm'));
	started = [];
	writes = [];
	const gate = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	for (const name of WRITES) hold(name, gate);
	_internals.searchKnowledge = async () => ({
		trace_id: 'trace-drain',
		results: [entry],
	});
	swarmState.activeAgent.set(SESSION, 'architect');
});

afterEach(async () => {
	openGate();
	releaseHung();
	await drainKnowledgeInjectionWrites(dir);
	Object.assign(_internals, original);
	resetSwarmState();
	safeRmRecursive(dir);
});

async function injectAsArchitect(): Promise<void> {
	const output: { messages?: MessageWithParts[] } = {
		messages: [
			{
				info: { role: 'user', sessionID: SESSION },
				parts: [{ type: 'text', text: 'please continue' }],
			},
		],
	};
	await createKnowledgeInjectorHook(dir, config)({}, output);
}

async function injectAsDelegate(): Promise<void> {
	await injectForDelegate({
		directory: dir,
		agent: 'coder',
		phase: 'Phase 1',
		sessionId: SESSION,
		taskId: '1.1',
		config,
	});
}

/** True when `promise` settles before the pending I/O callbacks have run. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	return settled;
}

const shownFile = () => path.join(dir, '.swarm', '.knowledge-shown.json');

describe('knowledge injector bookkeeping writes', () => {
	for (const [surface, inject] of [
		['architect', injectAsArchitect],
		['delegate', injectAsDelegate],
	] as const) {
		// One held write per test: several held together would hide that one of
		// them is not tracked.
		for (const name of WRITES) {
			test(`${surface}: the injection returns first and the drain waits for ${name}`, async () => {
				for (const other of WRITES) {
					if (other !== name) _internals[other] = async () => {};
				}
				// Completes only because the hook does not await the held write.
				await inject();
				expect(started).toEqual([name]);
				let finished = false;
				void writes[0].then(() => {
					finished = true;
				});

				const drained = drainKnowledgeInjectionWrites(dir);
				expect(await isSettled(drained)).toBe(false);
				openGate();
				await drained;
				expect(finished).toBe(true);
			});
		}
	}

	test('after the drain the shown record exists and the store lock is free', async () => {
		await injectAsArchitect();
		expect(existsSync(shownFile())).toBe(false);
		openGate();
		await drainKnowledgeInjectionWrites(dir);
		expect(JSON.parse(readFileSync(shownFile(), 'utf-8'))).toEqual({
			'Phase 1': ['K-drain'],
		});
		expect(existsSync(`${path.join(dir, '.swarm')}.lock`)).toBe(false);
	});

	test('a project folder removed after the drain is not re-created', async () => {
		await injectAsArchitect();
		// The writes only start their I/O in a later event-loop turn.
		setImmediate(openGate);
		await drainKnowledgeInjectionWrites(dir);
		safeRmRecursive(dir);
		// A write that the drain missed would mkdir `.swarm/` again by now.
		await Promise.allSettled(writes);
		expect(writes).toHaveLength(WRITES.length);
		expect(existsSync(dir)).toBe(false);
	});

	test('a failed write reaches neither the hook nor the drain', async () => {
		_internals.recordLessonsShown = async () => {
			throw new Error('disk full');
		};
		await injectAsArchitect();
		openGate();
		await expect(drainKnowledgeInjectionWrites(dir)).resolves.toBeUndefined();
	});

	test('the drain of one project does not wait for another project', async () => {
		await injectAsArchitect();
		expect(started).toHaveLength(WRITES.length);
		const other = drainKnowledgeInjectionWrites(path.join(dir, 'other'));
		expect(await isSettled(other)).toBe(true);
	});

	test('a trailing separator names the same project on both sides', async () => {
		for (const [writtenFor, drainedFor] of [
			[dir + path.sep, dir],
			[dir, dir + path.sep],
		]) {
			let finish = () => {};
			trackInjectionWrite(
				writtenFor,
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
			);
			const drained = drainKnowledgeInjectionWrites(drainedFor);
			const early = await isSettled(drained);
			finish();
			await drained;
			expect(early).toBe(false);
		}
	});

	test('a write that starts during the drain is awaited', async () => {
		let finishSecond = () => {};
		const second = new Promise<void>((resolve) => {
			finishSecond = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		trackInjectionWrite(
			dir,
			gate.then(() => trackInjectionWrite(dir, second)),
		);
		const drained = drainKnowledgeInjectionWrites(dir);
		openGate();
		const early = await isSettled(drained);
		finishSecond();
		await drained;
		expect(early).toBe(false);
	});

	test('the skip event of an injection that finds nothing is drained too', async () => {
		let finishEvent = () => {};
		const events: string[] = [];
		_internals.recordKnowledgeEvent = async (_directory, event) => {
			if (event.type === 'injection_skip') {
				await new Promise<void>((resolve) => {
					finishEvent = resolve;
				});
				events.push(event.type);
			}
			return null;
		};
		// No session identity: the hook skips and records why.
		await createKnowledgeInjectorHook(dir, config)(
			{},
			{ messages: [{ info: { role: 'user' }, parts: [] }] },
		);
		const drained = drainKnowledgeInjectionWrites(dir);
		expect(await isSettled(drained)).toBe(false);
		finishEvent();
		await drained;
		expect(events).toEqual(['injection_skip']);
	});

	test('the skip event of a Task dispatch is drained too', async () => {
		const swarmDir = path.join(dir, '.swarm');
		// The event append needs this lock, so it cannot finish before release.
		const release = await lockfile.lock(swarmDir);
		await injectDelegateDirectivesBefore(
			dir,
			{
				tool: 'Task',
				agent: 'architect',
				sessionID: SESSION,
				args: { subagent_type: 'not-an-agent', prompt: 'map the repo' },
			},
			config,
		);
		const drained = drainKnowledgeInjectionWrites(dir);
		expect(await isSettled(drained)).toBe(false);
		await release();
		await drained;
		expect((await readKnowledgeEvents(dir)).map((e) => e.type)).toEqual([
			'injection_skip',
		]);
	});

	test('the cap drops the oldest write of the same project only, and says so once', async () => {
		const other = path.join(dir, 'other');
		const hung = new Promise<void>((resolve) => {
			releaseHung = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		trackInjectionWrite(other, gate);
		trackInjectionWrite(dir, hung);
		for (let i = 0; i < 511; i++) trackInjectionWrite(dir, gate);

		const debug = process.env.OPENCODE_SWARM_DEBUG;
		process.env.OPENCODE_SWARM_DEBUG = '1';
		const warned = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// 512 are tracked. The next one drops `hung`, the one after a gated one.
			trackInjectionWrite(dir, gate);
			trackInjectionWrite(dir, gate);
			const drops = warned.mock.calls.filter((call) =>
				String(call[0]).includes('no longer waited for'),
			);
			expect(drops).toHaveLength(1);
		} finally {
			warned.mockRestore();
			if (debug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = debug;
		}

		const drained = drainKnowledgeInjectionWrites(dir);
		const otherDrained = drainKnowledgeInjectionWrites(other);
		expect(await isSettled(drained)).toBe(false);
		expect(await isSettled(otherDrained)).toBe(false);
		openGate();
		// Settles only because `hung` was dropped.
		expect(await isSettled(drained)).toBe(true);
		await otherDrained;
	});

	test('a drained project starts again: a second overflow is logged again', async () => {
		const debug = process.env.OPENCODE_SWARM_DEBUG;
		process.env.OPENCODE_SWARM_DEBUG = '1';
		const warned = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			for (const expected of [1, 2]) {
				for (let i = 0; i < 513; i++) {
					trackInjectionWrite(dir, Promise.resolve());
				}
				await drainKnowledgeInjectionWrites(dir);
				const drops = warned.mock.calls.filter((call) =>
					String(call[0]).includes('no longer waited for'),
				);
				expect(drops).toHaveLength(expected);
			}
		} finally {
			warned.mockRestore();
			if (debug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = debug;
		}
	});
});
