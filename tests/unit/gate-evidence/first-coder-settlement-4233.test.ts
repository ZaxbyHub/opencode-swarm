import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { transitionTaskWorkflowEvidenceWithStatus } from '../../../src/gate-evidence';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';
import { resealEvidence } from './_audit-fixtures-4233';

const taskId = '1.1';
type Event = Parameters<typeof transitionTaskWorkflowEvidenceWithStatus>[2];
let directory: string;

beforeEach(() => {
	directory = canonicalMkdtemp('first-coder-settlement-4233-');
});

afterEach(() => {
	removeTreeWithRetry(directory);
});

function apply(event: Event) {
	return transitionTaskWorkflowEvidenceWithStatus(directory, taskId, event);
}

function start(dispatchId: string, generation = 0) {
	return apply({
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: generation,
		transitionId: dispatchId,
	});
}

function outcome(
	dispatchId: string,
	transitionId: string,
	infraFailure: boolean,
	generation = 0,
): Event {
	return {
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		expectedGeneration: generation,
		transitionId,
		context: { settlesCoderDispatchId: dispatchId, infraFailure },
	};
}

function durableBytes() {
	return readFileSync(
		join(directory, '.swarm', 'evidence', taskId + '.json'),
		'utf8',
	);
}

describe('first durable coder settlement', () => {
	for (const infraFailure of [true, false]) {
		test(
			'retains the first accounting outcome when the later result conflicts: ' +
				infraFailure,
			async () => {
				const dispatchId = 'coder:original';
				await start(dispatchId);
				const first = await apply(
					outcome(dispatchId, 'first-result', infraFailure),
				);
				const original = durableBytes();

				expect(first.evidence.workflow?.retryCount).toBe(infraFailure ? 0 : 1);
				expect(first.evidence.workflow?.settledCoderDispatchIds).toEqual([
					dispatchId,
				]);
				const repeat = await apply(
					outcome(dispatchId, 'later-result', !infraFailure),
				);
				expect(repeat.duplicated).toBe(true);
				expect(durableBytes()).toBe(original);
			},
		);
	}

	test('a named coder settlement stays neutral without the exact transition key', async () => {
		const dispatchId = 'coder:durable';
		await start(dispatchId);
		const first = outcome(dispatchId, 'durable-result', false);
		await apply(first);
		const stored = JSON.parse(durableBytes());
		delete stored.workflow.settledTransitionKeys;
		writeFileSync(
			join(directory, '.swarm', 'evidence', taskId + '.json'),
			JSON.stringify(stored, null, 2),
		);
		// #4240: re-seal the patched evidence pair so the reader accepts it.
		resealEvidence(directory, taskId);
		const before = durableBytes();

		const replayed = await apply(outcome(dispatchId, 'later-terminal', true));
		expect(replayed.duplicated).toBe(true);
		expect(replayed.evidence.workflow?.retryCount).toBe(1);
		expect(durableBytes()).toBe(before);
	});

	test('repair advances the generation before accepting a new coder round', async () => {
		const dispatchId = 'coder:before-repair';
		await start(dispatchId);
		await apply(outcome(dispatchId, 'pre-repair-result', true));
		const repaired = await apply({
			type: 'repair_idle',
			expectedGeneration: 0,
		});
		expect(repaired.evidence.workflow?.generation).toBe(1);
		expect(repaired.evidence.workflow?.settledCoderDispatchIds).toBeUndefined();

		const original = durableBytes();
		await expect(
			apply(outcome(dispatchId, 'delayed-terminal', false)),
		).rejects.toThrow(/generation/i);
		expect(durableBytes()).toBe(original);
		const nextId = 'coder:after-repair';
		await start(nextId, 1);
		const next = await apply(outcome(nextId, 'new-terminal', false, 1));
		expect(next.evidence.workflow?.retryCount).toBe(1);
	});

	test('eviction keeps an unknown late result neutral and accepts an exact open round', async () => {
		for (let index = 0; index < 65; index += 1) {
			const dispatchId = 'coder:completed-' + index;
			await start(dispatchId);
			await apply(outcome(dispatchId, 'terminal-' + index, false));
		}
		const openId = 'coder:current';
		const opened = await start(openId);
		expect(opened.evidence.workflow?.settledCoderDispatchIds).toHaveLength(64);
		expect(opened.evidence.workflow?.settledCoderDispatchIds).not.toContain(
			'coder:completed-0',
		);
		expect(opened.evidence.workflow?.settledCoderDispatchIdsEvicted).toBe(true);
		const original = durableBytes();

		const late = await apply(
			outcome('coder:completed-0', 'evicted-terminal', true),
		);
		expect(late.duplicated).toBe(true);
		expect(late.evidence.workflow?.openCoderDispatchId).toBe(openId);
		expect(durableBytes()).toBe(original);

		const fresh = await apply(outcome(openId, 'current-terminal', true));
		expect(fresh.duplicated).toBe(false);
		expect(fresh.evidence.workflow?.infraExemptStreak).toBe(1);
		expect(fresh.evidence.workflow?.settledCoderDispatchIds).toContain(openId);
	});

	test('an interrupted publication leaves neither accounting nor identity and a replay settles once', async () => {
		const dispatchId = 'coder:interrupted';
		await start(dispatchId);
		const event = outcome(dispatchId, 'original-terminal', false);
		const original = durableBytes();

		await expect(
			transitionTaskWorkflowEvidenceWithStatus(directory, taskId, event, {
				beforeCommit() {
					throw new Error('fixture interruption before publication');
				},
			}),
		).rejects.toThrow('fixture interruption before publication');
		expect(durableBytes()).toBe(original);

		const applied = await apply(event);
		expect(applied.evidence.workflow?.retryCount).toBe(1);
		expect(applied.evidence.workflow?.settledCoderDispatchIds).toEqual([
			dispatchId,
		]);
		const published = durableBytes();
		const late = await apply(outcome(dispatchId, 'alternate-terminal', true));
		expect(late.duplicated).toBe(true);
		expect(durableBytes()).toBe(published);
	});
});
