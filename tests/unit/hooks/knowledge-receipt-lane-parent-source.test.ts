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
import {
	createPrWorkflowSessionResolver,
	_internals as resolverInternals,
} from '../../../src/hooks/pr-workflow-session-resolver.js';
import { resetSwarmState } from '../../../src/state.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import {
	bootKnowledgeHost,
	createKnowledgeProject,
} from '../../helpers/knowledge-real-host.js';
import { journalRecords } from '../../helpers/receipt-lane-child-4364.js';

const resolverDefaults = { ...resolverInternals };
const config = KnowledgeConfigSchema.parse({});
const CHILD = 'lane-child';
let directory: string;
let cleanupEnv: () => void;

beforeEach(() => {
	cleanupEnv = createIsolatedTestEnv().cleanup;
	resetSwarmState();
	directory = createKnowledgeProject();
});

afterEach(async () => {
	Object.assign(resolverInternals, resolverDefaults);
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

	test('is unknown when two sources disagree or a session names itself', async () => {
		const resolver = resolverFor(host({ loop: 'loop' }));
		resolver.observeEvent(created('disputed', 'architect'));
		await recordDelegation('disputed', 'architect-2');
		expect(await resolver.resolveParent('disputed')).toBeNull();
		expect(await resolver.resolveParent('loop')).toBeNull();
		expect(await resolver.resolveParent(' ')).toBeNull();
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
		expect(await resolver.resolveParent(CHILD)).toBeNull();
		now += 59_000;
		expect(await resolver.resolveParent(CHILD)).toBeNull();
		expect(get).toHaveBeenCalledTimes(1);

		// An event that arrives meanwhile counts at once.
		resolver.observeEvent(created('other', 'architect'));
		expect(await resolver.resolveParent('other')).toBe('architect');

		now += 2_000;
		get.mockImplementation(async () => ({ data: { parentID: 'architect' } }));
		expect(await resolver.resolveParent(CHILD)).toBe('architect');
		expect(get).toHaveBeenCalledTimes(2);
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

	test.each<[string, () => Promise<string | null>]>([
		['an unknown parent', async () => null],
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
