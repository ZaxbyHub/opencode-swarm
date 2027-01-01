/**
 * Issue #4331 part B — order and delivery of background advisories.
 *
 * The host rebuilds the message array from its stored history for each request
 * and never stores inserted guidance. Each request here does the same, so an
 * inserted notice never comes back. The old code offered the oldest notice each
 * time (requests further apart than the lease) or rotated among a few (closer
 * together), and no notice was ever delivered.
 *
 * Delivery rule (maintainer): offer every notice once before any repeats; the
 * second offer marks a notice delivered.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from 'bun:test';
import {
	type BackgroundAdvisoryInboxEntry,
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	findByCorrelationId,
	putPendingBackgroundAdvisory,
	putTerminalCloseoutAdvisory,
	recordPendingDelegation,
} from '../../src/background/pending-delegations';
import { drainKnowledgeInjectionWrites } from '../../src/hooks/knowledge-injector';
import { onV2ContextEvent } from '../../src/host/v2/guidance';
import { resetSwarmState } from '../../src/state';
import {
	bootKnowledgeHost,
	createKnowledgeProject,
} from '../helpers/knowledge-real-host';
import { safeRmRecursive } from '../helpers/safe-test-dir';

type Plugin = Awaited<ReturnType<typeof bootKnowledgeHost>>;
type Message = {
	info: { role: string; agent?: string; sessionID: string };
	parts: Array<{ type: string; text: string }>;
};

const PARENT = 'offers-parent';
const START = Date.UTC(2030, 0, 1);
const RECORDS = ['lane-a', 'lane-b', 'lane-c'];
/** Longer and shorter than the 30 s delivery lease. */
const SPACINGS: Array<[string, number]> = [
	['further apart than the lease', 60_000],
	['closer together than the lease', 10_000],
];

const notice = (n: number): string => `[NOTICE ${n}] lane verdict ${n}`;
const noticesIn = (text: string): number[] =>
	[...text.matchAll(/\[NOTICE (\d+)\]/g)].map((match) => Number(match[1]));

describe('background advisory offers (#4331)', () => {
	let directory = '';
	let plugin: Plugin;
	let clock = START;
	let history: Message[] = [];

	beforeEach(async () => {
		resetSwarmState();
		clock = START;
		setSystemTime(new Date(clock));
		directory = createKnowledgeProject();
		plugin = await bootKnowledgeHost(directory, {
			hooks: { background_subagents: true },
		});
		history = [];
	});

	afterEach(async () => {
		setSystemTime();
		await drainKnowledgeInjectionWrites(directory);
		resetSwarmState();
		safeRmRecursive(directory);
	});

	function advance(milliseconds: number): void {
		clock += milliseconds;
		setSystemTime(new Date(clock));
	}

	async function completedRecord(correlationId: string): Promise<string> {
		await recordPendingDelegation(directory, {
			correlationId,
			jobId: null,
			subagentSessionId: correlationId,
			parentSessionId: PARENT,
			callID: `call-${correlationId}`,
			normalizedAgent: 'explorer',
			swarmPrefixedAgent: 'explorer',
			planTaskId: null,
			evidenceTaskId: null,
		});
		advance(1);
		const eventId = buildBackgroundCompletionEventId({
			correlationId,
			jobId: null,
			status: 'completed',
			resultDigest: 'done',
		});
		const claim = await claimTerminalResult(directory, correlationId, {
			eventId,
			status: 'completed',
			recordedAt: clock,
			result: { text: 'done', chars: 4, truncated: false, digest: 'done' },
		});
		expect(claim?.disposition).toBe('claimed');
		return eventId;
	}

	/** Notices 1-5 on three records: 1 and 4 share one, 2 and 5 share another. */
	async function storeFiveNotices(): Promise<void> {
		const eventIds: string[] = [];
		for (const correlationId of RECORDS) {
			eventIds.push(await completedRecord(correlationId));
			advance(1);
		}
		for (const [index, correlationId] of RECORDS.entries()) {
			advance(1);
			const stored = await putPendingBackgroundAdvisory(
				directory,
				correlationId,
				{
					eventId: eventIds[index],
					parentSessionId: PARENT,
					message: notice(index + 1),
				},
			);
			expect(stored?.state).toBe('pending');
		}
		for (const [index, correlationId] of ['lane-a', 'lane-b'].entries()) {
			advance(1);
			const stored = await putTerminalCloseoutAdvisory(
				directory,
				correlationId,
				{
					eventId: `closeout-${index + 4}`,
					parentSessionId: PARENT,
					message: notice(index + 4),
				},
			);
			expect(stored?.state).toBe('pending');
		}
	}

	function entries(): BackgroundAdvisoryInboxEntry[] {
		return RECORDS.flatMap((correlationId) => {
			const record = findByCorrelationId(directory, correlationId);
			return [
				...(record?.advisoryInbox ? [record.advisoryInbox] : []),
				...(record?.closeoutAdvisories ?? []),
			];
		});
	}

	const stateOf = (n: number) =>
		entries().find((entry) => entry.message === notice(n))?.state;

	/** One request on the v1 path; returns the notices that the model sees. */
	async function requestV1(
		change: (messages: Message[]) => void = () => {},
	): Promise<number[]> {
		history.push({
			info: { role: 'user', agent: 'architect', sessionID: PARENT },
			parts: [{ type: 'text', text: `turn ${history.length}` }],
		});
		const output = { messages: structuredClone(history) };
		change(output.messages);
		await plugin.hooks['experimental.chat.messages.transform']({}, output);
		return noticesIn(
			output.messages
				.flatMap((message) => message.parts)
				.map((part) => part.text ?? '')
				.join('\n'),
		);
	}

	/** One request on the v2 path: guidance leaves in `event.system`. */
	async function requestV2(): Promise<number[]> {
		history.push({
			info: { role: 'user', sessionID: PARENT },
			parts: [{ type: 'text', text: `turn ${history.length}` }],
		});
		const event = {
			sessionID: PARENT,
			agent: { id: 'architect' },
			system: [] as Array<{ type: string; text: string }>,
			messages: history.map((message) => ({
				role: message.info.role,
				content: structuredClone(message.parts),
			})),
			options: {},
			tools: {},
		};
		await onV2ContextEvent(event as never, plugin.hooks as never, directory);
		expect(noticesIn(JSON.stringify(event.messages))).toEqual([]);
		return noticesIn(event.system.map((part) => part.text).join('\n'));
	}

	for (const [host, request] of [
		['v1', () => requestV1()],
		['v2', () => requestV2()],
	] as const) {
		for (const [label, spacing] of SPACINGS) {
			test(`${host}, requests ${label}: every notice is offered once, then again, then leaves pending`, async () => {
				await storeFiveNotices();
				const offered: number[][] = [];
				for (let turn = 0; turn < 5; turn += 1) {
					advance(spacing);
					offered.push(await request());
				}
				// Bounded: five notices, five requests, oldest notice first.
				expect(offered).toEqual([[1], [2], [3], [4], [5]]);
				expect(entries().map((entry) => entry.state)).toEqual(
					Array(5).fill('pending'),
				);

				for (let turn = 0; turn < 5; turn += 1) {
					advance(spacing);
					offered.push(await request());
				}
				expect(offered.slice(5)).toEqual([[1], [2], [3], [4], [5]]);
				expect(entries().map((entry) => entry.state)).toEqual(
					Array(5).fill('delivered'),
				);

				advance(spacing);
				expect(await request()).toEqual([]);
			});
		}
	}

	test('a notice that arrives late goes before any repeat', async () => {
		await storeFiveNotices();
		for (let turn = 0; turn < 5; turn += 1) {
			advance(10_000);
			await requestV1();
		}
		advance(1);
		await putTerminalCloseoutAdvisory(directory, 'lane-c', {
			eventId: 'closeout-6',
			parentSessionId: PARENT,
			message: notice(6),
		});
		advance(10_000);
		expect(await requestV1()).toEqual([6]);
		advance(10_000);
		expect(await requestV1()).toEqual([1]);
	});

	test('an insertion that is rolled back does not count as an offer', async () => {
		await storeFiveNotices();
		const loseCarrier = (messages: Message[]): void => {
			Object.defineProperty(messages, 'unshift', { value: () => 0 });
		};
		for (let turn = 0; turn < 3; turn += 1) {
			advance(10_000); // inside the lease, so the rollback must end it
			expect(await requestV1(loseCarrier)).toEqual([]);
		}
		expect(stateOf(1)).toBe('pending');
		expect(entries().some((entry) => entry.deliveredAt !== undefined)).toBe(
			false,
		);

		advance(10_000);
		expect(await requestV1()).toEqual([1]);
		expect(stateOf(1)).toBe('pending');
	});
});
