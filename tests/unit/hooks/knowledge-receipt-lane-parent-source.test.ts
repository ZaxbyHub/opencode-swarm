import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recordPendingDelegation } from '../../../src/background/pending-delegations.js';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { closeAllProjectDbs } from '../../../src/db/project-db.js';
import {
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
	injectForDelegate,
} from '../../../src/hooks/knowledge-injector.js';
import { commitDisplayedMembership } from '../../../src/hooks/knowledge-receipt-ledger.js';
import {
	createPrWorkflowSessionResolver,
	_internals as resolverInternals,
} from '../../../src/hooks/pr-workflow-session-resolver.js';
import { resetSwarmState, swarmState } from '../../../src/state.js';
import { knowledge_recall } from '../../../src/tools/knowledge-recall.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	bootKnowledgeHost,
	createKnowledgeProject,
} from '../../helpers/knowledge-real-host.js';
import {
	closePhase,
	journalRecords,
	liveTraces,
	settle,
} from '../../helpers/receipt-lane-child-4364.js';
import {
	resetReceiptFixture,
	unwrap,
} from '../../helpers/receipt-ledger-4328.js';

import { PHASE, writePlan } from '../../helpers/receipt-repair-4364.js';

const resolverDefaults = { ...resolverInternals };
const config = KnowledgeConfigSchema.parse({});
const CHILD = 'lane-child';
let directory: string;
let cleanupEnv: () => void;

beforeEach(() => {
	cleanupEnv = createIsolatedTestEnv().cleanup;
	resetSwarmState();
	directory = createKnowledgeProject();
	writePlan(directory, 'Lane plan');
	swarmState.activeAgent.set(CHILD, 'coder');
});

afterEach(async () => {
	Object.assign(resolverInternals, resolverDefaults);
	resetReceiptFixture();
	await drainKnowledgeInjectionWrites(directory);
	closeAllProjectDbs();
	resetSwarmState();
	try {
		fs.rmSync(directory, { recursive: true, force: true });
	} catch {
		// Windows can hold a file of the plugin for a moment.
	}
	cleanupEnv();
});

type SessionGet = (args: {
	path: { id: string };
	signal?: AbortSignal;
}) => Promise<{ data?: unknown; error?: unknown }>;

const host = (parents: Record<string, string>) =>
	mock<SessionGet>(async ({ path: { id } }) => ({
		data: { id, parentID: parents[id] },
	}));

const resolverFor = (get?: SessionGet) =>
	createPrWorkflowSessionResolver({
		directory,
		client: get ? { session: { get } } : undefined,
	});

const created = (id: string, parentID: string) => ({
	event: { type: 'session.created', properties: { info: { id, parentID } } },
});

const recordDelegation = (child: string, parentSessionId: string) =>
	recordPendingDelegation(directory, {
		correlationId: child,
		jobId: null,
		subagentSessionId: child,
		parentSessionId,
		callID: `${child}-call`,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: null,
		evidenceTaskId: null,
	});

describe('the direct parent of a session (#4364)', () => {
	test('comes from the host event, then the delegation record, then the host', async () => {
		const get = host({ asked: 'from-host' });
		const resolver = resolverFor(get);
		resolver.observeEvent(created('seen', 'from-event'));
		await recordDelegation('recorded', 'from-record');

		expect(await resolver.resolveParent('seen')).toBe('from-event');
		expect(await resolver.resolveParent('recorded')).toBe('from-record');
		expect(get).not.toHaveBeenCalled();
		expect(await resolver.resolveParent('asked')).toBe('from-host');
		// A parent never changes, so the host is asked once.
		expect(await resolver.resolveParent('asked')).toBe('from-host');
		expect(get).toHaveBeenCalledTimes(1);
	});

	test('is one hop, never the top session', async () => {
		const resolver = resolverFor();
		resolver.observeEvent(created('grandchild', 'child'));
		resolver.observeEvent(created('child', 'architect'));
		expect(await resolver.resolveParent('grandchild')).toBe('child');
	});

	test('is contradictory when two sources disagree, and unknown for a loop', async () => {
		const resolver = resolverFor(host({ loop: 'loop' }));
		resolver.observeEvent(created('disputed', 'architect'));
		await recordDelegation('disputed', 'architect-2');
		expect(await resolver.resolveParent('disputed')).toBeNull();
		expect(await resolver.resolveParent('loop')).toBeUndefined();
		expect(await resolver.resolveParent(' ')).toBeUndefined();
	});

	test.each<[string, SessionGet]>([
		['a host error', async () => ({ error: new Error('down') })],
		[
			'a host exception',
			async () => {
				throw new Error('down');
			},
		],
		['no parent', async ({ path: { id } }) => ({ data: { id } })],
		['no answer in time', () => new Promise(() => {})],
	])('%s gives no parent and is remembered for a short time', async (_name, answer) => {
		let now = 1_000_000;
		resolverInternals.now = () => now;
		resolverInternals.parentLookupTimeoutMs = 20;
		const get = mock<SessionGet>(answer);
		const resolver = resolverFor(get);
		expect(await resolver.resolveParent(CHILD)).toBeUndefined();
		now += 59_000;
		expect(await resolver.resolveParent(CHILD)).toBeUndefined();
		expect(get).toHaveBeenCalledTimes(1);

		// An event that arrives meanwhile counts at once.
		resolver.observeEvent(created('other', 'architect'));
		expect(await resolver.resolveParent('other')).toBe('architect');

		now += 2_000;
		get.mockImplementation(async () => ({ data: { parentID: 'architect' } }));
		expect(await resolver.resolveParent(CHILD)).toBe('architect');
		expect(get).toHaveBeenCalledTimes(2);
	});

	test('the delegation store is read once in five seconds for a known parent', async () => {
		let now = 1_000_000;
		resolverInternals.now = () => now;
		const read = mock(resolverDefaults.recordedParent);
		resolverInternals.recordedParent = read;
		const resolver = resolverFor();
		// No event names the parent of this one.
		await recordDelegation('recorded', 'architect');
		for (let count = 0; count < 3; count++) {
			expect(await resolver.resolveParent('recorded')).toBe('architect');
		}
		expect(read).toHaveBeenCalledTimes(1);

		// A parent that only an event names can still get another one in a record.
		resolver.observeEvent(created('seen', 'architect'));
		expect(await resolver.resolveParent('seen')).toBe('architect');
		await recordDelegation('seen', 'architect-2');
		now += 5_000;
		expect(await resolver.resolveParent('seen')).toBeNull();
		// A contradiction is not kept: each call checks it.
		expect(await resolver.resolveParent('seen')).toBeNull();
		expect(read).toHaveBeenCalledTimes(4);

		// An event with another parent counts at once.
		expect(await resolver.resolveParent('recorded')).toBe('architect');
		resolver.observeEvent(created('recorded', 'architect-2'));
		expect(await resolver.resolveParent('recorded')).toBeNull();
		expect(read).toHaveBeenCalledTimes(6);
	});

	test('the delegation store is not read for an unknown parent before the host is asked again', async () => {
		let now = 1_000_000;
		resolverInternals.now = () => now;
		const read = mock(() => undefined);
		resolverInternals.recordedParent = read;
		const resolver = resolverFor(host({}));
		for (let step = 0; step < 6; step++) {
			expect(await resolver.resolveParent(CHILD)).toBeUndefined();
			now += 9_000;
		}
		expect(read).toHaveBeenCalledTimes(1);
		// An event names the parent, so the check against the record comes back.
		resolver.observeEvent(created(CHILD, 'architect'));
		expect(await resolver.resolveParent(CHILD)).toBe('architect');
		expect(read).toHaveBeenCalledTimes(2);
	});

	test('an event during the host lookup counts: another parent is a contradiction', async () => {
		const resolver = resolverFor(async () => {
			resolver.observeEvent(created(CHILD, 'architect-2'));
			return { data: { parentID: 'architect' } };
		});
		expect(await resolver.resolveParent(CHILD)).toBeNull();
	});

	test('the walk to the gate owner keeps an event that came during its lookup', async () => {
		const resolver = resolverFor(async ({ path: { id } }) => {
			if (id !== CHILD) return { data: { id } };
			resolver.observeEvent(created(CHILD, 'architect-2'));
			return { data: { parentID: 'architect' } };
		});
		await resolver.resolve(CHILD);
		expect(await resolver.resolveParent(CHILD)).toBe('architect-2');
	});

	test('an event during a lookup that gets no answer names the parent', async () => {
		resolverInternals.parentLookupTimeoutMs = 20;
		const resolver = resolverFor(() => {
			resolver.observeEvent(created(CHILD, 'architect'));
			return new Promise(() => {});
		});
		expect(await resolver.resolveParent(CHILD)).toBe('architect');
	});

	test('calls at the same time share one host lookup, and the deadline cancels it', async () => {
		resolverInternals.parentLookupTimeoutMs = 20;
		const signals: Array<AbortSignal | undefined> = [];
		const resolver = resolverFor(({ signal }) => {
			signals.push(signal);
			return new Promise(() => {});
		});
		const calls = Array.from({ length: 20 }, () =>
			resolver.resolveParent(CHILD),
		);
		await resolver.resolveParent('other');
		expect(await Promise.all(calls)).toEqual(Array(20).fill(undefined));
		expect(signals).toHaveLength(2);
		expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
	});

	test('at most 512 lookups are shared, and the oldest goes first', async () => {
		resolverInternals.parentLookupTimeoutMs = 20;
		resolverInternals.recordedParent = () => undefined;
		const asked: string[] = [];
		const resolver = resolverFor(({ path: { id } }) => {
			asked.push(id);
			return new Promise(() => {});
		});
		const children = Array.from({ length: 513 }, (_, index) => `c-${index}`);
		await Promise.all(
			[...children, 'c-1', 'c-0'].map((child) => resolver.resolveParent(child)),
		);
		expect(asked).toEqual([...children, 'c-0']);
	});

	test('the host gets one second at most', () => {
		expect(resolverDefaults.parentLookupTimeoutMs).toBe(1_000);
	});
});

function writeDirective(priority: 'critical' | 'high'): void {
	fs.writeFileSync(
		path.join(directory, '.swarm', 'knowledge.jsonl'),
		`${JSON.stringify({
			id: 'a1b2c3d4-e2e5-4184-9abc-def012345678',
			tier: 'swarm',
			lesson: 'receipt lane lesson',
			category: 'process',
			tags: [],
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
			applies_to_agents: ['coder'],
			directive_priority: priority,
		})}\n`,
	);
}

const childMessages = () => ({
	messages: [
		{
			info: { role: 'user', agent: 'coder', sessionID: CHILD },
			parts: [{ type: 'text', text: 'Implement the receipt lane lesson' }],
		},
	],
});

/** The committed rows of the child session and the parents on that record. */
const childRecord = () =>
	journalRecords(directory).find(
		(record) =>
			record.kind === 'membership_committed' &&
			JSON.stringify(record.payload).includes(`"session_id":"${CHILD}"`),
	);

describe('the injector records the parent of a delegate session (#4364)', () => {
	test('for a critical directive', async () => {
		writeDirective('critical');
		const resolve = mock(async () => 'architect');
		const hook = createKnowledgeInjectorHook(
			directory,
			config,
			{},
			undefined,
			resolve,
		);
		await hook({}, childMessages());
		expect(resolve).toHaveBeenCalledWith(CHILD);
		expect(childRecord()?.session_parents).toEqual({ [CHILD]: 'architect' });
		expect(await liveTraces(directory, CHILD)).toHaveLength(1);
		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, CHILD)).toEqual([]);
	});

	test('the parent is not looked up for a directive that blocks no gate', async () => {
		writeDirective('high');
		const resolve = mock(async () => 'architect');
		const hook = createKnowledgeInjectorHook(
			directory,
			config,
			{},
			undefined,
			resolve,
		);
		await hook({}, childMessages());
		expect(resolve).not.toHaveBeenCalled();
		expect(childRecord()).toBeDefined();
		expect(childRecord()?.session_parents).toBeUndefined();
	});

	test.each<[string, () => Promise<string | undefined>]>([
		['an unknown parent', async () => undefined],
		[
			'a failed lookup',
			async () => {
				throw new Error('down');
			},
		],
	])('%s does not stop the directive', async (_name, resolve) => {
		writeDirective('critical');
		const hook = createKnowledgeInjectorHook(
			directory,
			config,
			{},
			undefined,
			resolve,
		);
		const output = childMessages();
		await hook({}, output);
		expect(JSON.stringify(output)).toContain('receipt lane lesson');
		expect(childRecord()).toBeDefined();
		expect(childRecord()?.session_parents).toBeUndefined();
	});

	test('a contradiction that shows up later stays recorded', async () => {
		writeDirective('critical');
		let parent: string | null = 'architect';
		const hook = createKnowledgeInjectorHook(
			directory,
			config,
			{},
			undefined,
			async () => parent,
		);
		await hook({}, childMessages());
		parent = null;
		await hook({}, childMessages());
		parent = 'architect';
		await hook({}, childMessages());
		await closePhase(directory);
		await settle(directory, 400);
		expect(journalRecords(directory)[0]?.session_parents).toEqual({
			[CHILD]: null,
		});
		expect(await liveTraces(directory, CHILD)).toHaveLength(3);
	});

	test('a recall in the child session does not make it an architect', async () => {
		writeDirective('critical');
		unwrap(
			await commitDisplayedMembership(directory, {
				trace_id: 'shown',
				session_id: CHILD,
				parent_session_id: 'architect',
				exposure_kind: 'delegate_directive',
				phase: PHASE,
				entries: [{ entry_id: 'entry', critical: true }],
			}),
		);
		const recalled = JSON.parse(
			String(
				await knowledge_recall.execute({ query: 'receipt lane lesson' }, {
					directory,
					sessionID: CHILD,
					agent: 'coder',
				} as never),
			),
		);
		expect(recalled.total).toBe(1);
		await closePhase(directory);
		await settle(directory, 8);
		expect(await liveTraces(directory, CHILD)).not.toContain('shown');
	});

	test('a directive that the architect shows a delegate has no parent', async () => {
		writeDirective('critical');
		const { entries } = await injectForDelegate({
			directory,
			agent: 'coder',
			taskTitle: 'Implement the receipt lane lesson',
			sessionId: 'architect',
			config,
		});
		expect(entries).toHaveLength(1);
		expect(
			fs.readFileSync(
				path.join(directory, '.swarm', 'knowledge-receipts-v2.jsonl'),
				'utf8',
			),
		).not.toContain('session_parents');
	});

	test('the plugin connects the injector to its session resolver', async () => {
		writeDirective('critical');
		const plugin = await bootKnowledgeHost(directory);
		await plugin.hooks.event?.(created(CHILD, 'architect'));
		await plugin.hooks['chat.message']?.(
			{ sessionID: CHILD, agent: 'coder' },
			{ message: {}, parts: [] },
		);
		await plugin.hooks['experimental.chat.messages.transform']?.(
			{},
			childMessages(),
		);
		expect(childRecord()?.session_parents).toEqual({ [CHILD]: 'architect' });
	});
});
