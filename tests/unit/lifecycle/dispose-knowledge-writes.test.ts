/** dispose() must not strand the knowledge bookkeeping of the last chat turn. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { failScheduledBundledSkillsSync } from '../../../src/config/bundled-skills';
import { KnowledgeConfigSchema } from '../../../src/config/schema';
import { getProjectDb } from '../../../src/db/project-db';
import { injectDelegateDirectivesBefore } from '../../../src/hooks/delegate-directive-injection';
import { readKnowledgeEvents } from '../../../src/hooks/knowledge-events';
import {
	drainKnowledgeInjectionWrites,
	_internals as injectorInternals,
	trackInjectionWrite,
} from '../../../src/hooks/knowledge-injector';
import { overrideIndexInternalsForTest } from '../../../src/index';
import {
	ensureSnapshotCoordinationReady,
	getSnapshotCoordinationStatus,
} from '../../../src/session/snapshot-coordination-init';
import { resetSwarmState } from '../../../src/state';
import { _internals as timeoutInternals } from '../../../src/utils/timeout';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import {
	bootSwarmPluginHost,
	createPluginHostProject,
} from '../../helpers/plugin-host';
import { safeRmRecursive } from '../../helpers/safe-test-dir';

const SESSION = 'dispose-knowledge-writes';
const LESSON_ID = 'a1b2c3d4-e2e5-4184-9abc-def012345678';
const realInternals = { ...injectorInternals };
const realSetTimeout = globalThis.setTimeout;

let directory: string;
let cleanupEnv: () => void;
let restoreIndex: () => void;
let openGate: () => void;
let gate: Promise<void>;

beforeEach(() => {
	cleanupEnv = createIsolatedTestEnv().cleanup;
	resetSwarmState();
	restoreIndex = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: () => {},
	});
	directory = createPluginHostProject('dispose-knowledge-');
	gate = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	injectorInternals.recordLessonsShown = async (...args) => {
		await gate;
		await realInternals.recordLessonsShown(...args);
	};
});

afterEach(async () => {
	openGate();
	await drainKnowledgeInjectionWrites(directory);
	Object.assign(injectorInternals, realInternals);
	restoreIndex();
	resetSwarmState();
	safeRmRecursive(directory);
	cleanupEnv();
});

/**
 * Keep dispose's 2 s deadline from firing, so a slow machine cannot end a wait
 * that a test expects. `armed` resolves when dispose starts that wait.
 */
function postponeDisposeDeadline() {
	let arm = () => {};
	const armed = new Promise<void>((resolve) => {
		arm = resolve;
	});
	const spy = spyOn(timeoutInternals, 'setTimeout').mockImplementation(((
		run: () => void,
		ms?: number,
	) => {
		if (ms !== 2_000) return realSetTimeout(run, ms);
		arm();
		return realSetTimeout(run, 60_000);
	}) as typeof setTimeout);
	return { armed, restore: () => spy.mockRestore() };
}

/** Dispose, and report whether it is still waiting once its wait has started. */
async function disposeWhileHeld(
	dispose: () => Promise<void>,
	armed: Promise<void>,
) {
	let disposed = false;
	const done = dispose().then(() => {
		disposed = true;
	});
	await Promise.race([armed, done]);
	for (let turn = 0; turn < 50; turn++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	return { done, pending: !disposed };
}

/** Hold the awaited `retrieved` event, which precedes the tracked writes. */
function holdRetrievedEvent(): Promise<void> {
	let enter = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	injectorInternals.recordKnowledgeEvent = async (root, event) => {
		if (event.type === 'retrieved') {
			enter();
			await gate;
		}
		return realInternals.recordKnowledgeEvent(root, event);
	};
	return entered;
}

async function bootWithLesson() {
	const host = await bootSwarmPluginHost(directory, {
		quiet: true,
		knowledge: { enabled: true, hive_enabled: false },
	});
	// The suppressed queue never runs the skill sync; without this the first
	// chat transform waits 15 s for it.
	failScheduledBundledSkillsSync(directory);
	writeFileSync(
		path.join(directory, '.swarm', 'knowledge.jsonl'),
		`${JSON.stringify({
			id: LESSON_ID,
			tier: 'swarm',
			lesson: 'Always run tests before merging',
			category: 'process',
			tags: ['test'],
			scope: 'global',
			confidence: 0.9,
			status: 'established',
			confirmed_by: [],
			retrieval_outcomes: {
				applied_count: 0,
				succeeded_after_count: 0,
				failed_after_count: 0,
			},
			schema_version: 2,
			created_at: '2026-01-01T00:00:00.000Z',
			updated_at: '2026-01-01T00:00:00.000Z',
		})}\n`,
	);
	return host;
}

async function runChatTurn(
	host: Awaited<ReturnType<typeof bootSwarmPluginHost>>,
): Promise<void> {
	await host.hooks['chat.message'](
		{ sessionID: SESSION, agent: 'architect' },
		{ message: { role: 'user' }, parts: [] },
	);
	await host.hooks['experimental.chat.messages.transform'](
		{},
		{
			messages: [
				{
					info: {
						id: 'm1',
						role: 'user',
						agent: 'architect',
						sessionID: SESSION,
					},
					parts: [{ type: 'text', text: 'run the tests before merging' }],
				},
			],
		},
	);
}

const shownFile = () => path.join(directory, '.swarm', '.knowledge-shown.json');
const shownIds = () =>
	existsSync(shownFile())
		? Object.values(JSON.parse(readFileSync(shownFile(), 'utf-8'))).flat()
		: [];

test('dispose waits for the bookkeeping that the registered chat hook started', async () => {
	// The sibling writers would contend for the store lock with the held one.
	injectorInternals.recordKnowledgeShown = async () => {};
	injectorInternals.confirmEntriesPhase = async () => {};
	const host = await bootWithLesson();
	await runChatTurn(host);
	// The hook chain returned while the write was held.
	expect(existsSync(shownFile())).toBe(false);

	const deadline = postponeDisposeDeadline();
	try {
		const disposed = host.hooks.dispose();
		openGate();
		await disposed;
	} finally {
		deadline.restore();
	}

	expect(shownIds()).toEqual([LESSON_ID]);
}, 30_000);

test('dispose waits for a chat injection that has not started its writes yet', async () => {
	const entered = holdRetrievedEvent();
	const host = await bootWithLesson();
	const turn = runChatTurn(host);
	await Promise.race([entered, turn]);

	const deadline = postponeDisposeDeadline();
	try {
		const held = await disposeWhileHeld(
			() => host.hooks.dispose(),
			deadline.armed,
		);
		expect(held.pending).toBe(true);
		openGate();
		await held.done;
	} finally {
		deadline.restore();
	}
	expect(shownIds()).toEqual([LESSON_ID]);
	await turn;
}, 30_000);

test('dispose waits for a Task dispatch injection that is still running', async () => {
	const entered = holdRetrievedEvent();
	const host = await bootWithLesson();
	const dispatch = injectDelegateDirectivesBefore(
		directory,
		{
			tool: 'Task',
			agent: 'architect',
			sessionID: SESSION,
			args: { subagent_type: 'coder', prompt: 'run the tests' },
		},
		KnowledgeConfigSchema.parse({ hive_enabled: false }),
	);
	await Promise.race([entered, dispatch]);

	const deadline = postponeDisposeDeadline();
	try {
		const held = await disposeWhileHeld(
			() => host.hooks.dispose(),
			deadline.armed,
		);
		expect(held.pending).toBe(true);
		openGate();
		await held.done;
	} finally {
		deadline.restore();
	}
	const events = await readKnowledgeEvents(directory);
	expect(events.map((event) => event.type)).toContain('retrieved');
	await dispatch;
}, 30_000);

test('a second dispose waits for writes that started after the first one', async () => {
	const host = await bootSwarmPluginHost(directory, { quiet: true });
	await host.hooks.dispose();
	trackInjectionWrite(directory, gate);

	const deadline = postponeDisposeDeadline();
	try {
		const held = await disposeWhileHeld(
			() => host.hooks.dispose(),
			deadline.armed,
		);
		expect(held.pending).toBe(true);
		openGate();
		await held.done;
	} finally {
		deadline.restore();
	}
}, 30_000);

test('a new instance of the project can start while dispose still waits', async () => {
	const config = { quiet: true, knowledge: { enabled: true } };
	const first = await bootSwarmPluginHost(directory, config);
	await ensureSnapshotCoordinationReady(directory);
	const held = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	trackInjectionWrite(directory, held);

	const deadline = postponeDisposeDeadline();
	try {
		let disposed = false;
		const disposing = first.hooks.dispose().then(() => {
			disposed = true;
		});
		// Give the durable close its event-loop turns; the held write needs none.
		for (let turn = 0; turn < 50; turn++) {
			if (getSnapshotCoordinationStatus(directory).state === 'idle') break;
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		const second = await bootSwarmPluginHost(directory, config);
		// Rejects with "closing for reset-session" while the old guard is installed.
		await ensureSnapshotCoordinationReady(directory);
		const db = getProjectDb(directory);
		expect(disposed).toBe(false);

		openGate();
		await disposing;
		// The old instance must not close the database of the new one.
		expect(db.query('SELECT 1 AS one').get()).toEqual({ one: 1 });
		expect(getSnapshotCoordinationStatus(directory).state).toBe('succeeded');
		await second.hooks.dispose();
	} finally {
		deadline.restore();
	}
});

test('dispose gives up on a write that never settles after 2 s, and only once', async () => {
	const host = await bootSwarmPluginHost(directory, { quiet: true });
	const held = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	trackInjectionWrite(directory, held);

	// Fire the 2 s deadline at once, so the test does not wait for it.
	let deadlines = 0;
	const timers = spyOn(timeoutInternals, 'setTimeout').mockImplementation(((
		run: () => void,
		ms?: number,
	) => {
		if (ms === 2_000) deadlines++;
		return realSetTimeout(run, ms === 2_000 ? 0 : ms);
	}) as typeof setTimeout);
	try {
		// The guard timer only fires when dispose has no deadline of its own.
		let guardTimer: ReturnType<typeof setTimeout> | undefined;
		const guard = new Promise<string>((resolve) => {
			guardTimer = realSetTimeout(() => resolve('still waiting'), 5_000);
		});
		const disposed = host.hooks.dispose().then(() => 'disposed');
		const outcome = await Promise.race([disposed, guard]);
		clearTimeout(guardTimer);
		expect(outcome).toBe('disposed');
		expect(deadlines).toBe(1);
		await host.hooks.dispose();
		expect(deadlines).toBe(1);
	} finally {
		timers.mockRestore();
	}
	// A timeout per test, so that the 5 s guard can report first.
}, 30_000);

test('an endless chain of writes ends at the limit, and the drain stops with it', async () => {
	const host = await bootSwarmPluginHost(directory, { quiet: true });
	const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
	let running = true;
	let links = 0;
	// Each write starts the next one before it settles, one per event-loop turn.
	const link = async (): Promise<void> => {
		await turn();
		links++;
		if (running) trackInjectionWrite(directory, link());
	};

	let fireDeadline: (() => void) | undefined;
	const timers = spyOn(timeoutInternals, 'setTimeout').mockImplementation(((
		run: () => void,
		ms?: number,
	) => {
		if (ms === 2_000) fireDeadline = run;
		return realSetTimeout(run, ms);
	}) as typeof setTimeout);
	// Only the drain waits for a Set, so these calls count its passes.
	const waits = spyOn(Promise, 'all');
	const passes = () =>
		waits.mock.calls.filter(([values]) => (values as unknown) instanceof Set)
			.length;
	try {
		trackInjectionWrite(directory, link());
		let disposed = false;
		const disposing = host.hooks.dispose().then(() => {
			disposed = true;
		});
		for (let i = 0; i < 500 && passes() < 5; i++) await turn();
		expect(passes()).toBeGreaterThanOrEqual(5);
		expect(disposed).toBe(false);

		fireDeadline?.();
		await disposing;
		const atLimit = passes();
		const until = links + 20;
		while (links < until) await turn();
		expect(passes()).toBe(atLimit);
	} finally {
		running = false;
		waits.mockRestore();
		timers.mockRestore();
	}
});
