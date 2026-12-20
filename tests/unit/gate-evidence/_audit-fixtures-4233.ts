/**
 * Shared fixtures for the #4233 / #4202 reducer-level audit suites
 * (retry-provenance-dedup-4233, round-supersession-reducer-4202).
 */
import { afterEach, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	reduceTaskWorkflowSnapshot,
	TASK_WORKFLOW_SCHEMA_MARKER,
	type TaskWorkflowSnapshot,
	type TaskWorkflowState,
	transitionTaskWorkflowEvidence,
	transitionTaskWorkflowEvidenceWithStatus,
} from '../../../src/gate-evidence';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

export const NOW = '2026-12-20T00:00:00.000Z';

export type Event = Parameters<typeof reduceTaskWorkflowSnapshot>[1];

/** An authoritative generation-1 snapshot. */
export function snap(
	state: TaskWorkflowState,
	overrides: Partial<TaskWorkflowSnapshot> = {},
): TaskWorkflowSnapshot {
	return {
		schema: TASK_WORKFLOW_SCHEMA_MARKER,
		generation: 1,
		state,
		retryCount: 0,
		retryHistory: [],
		retryEpoch: 0,
		lastOutcome: 'dispatch_attempted',
		lastTransitionId: null,
		updatedAt: NOW,
		authoritative: true,
		...overrides,
	};
}

/**
 * Pure reducer step. The reducer has NO duplicate handling (that lives in
 * transitionTaskWorkflowEvidence), so calling it twice charges twice.
 */
export function step(
	current: TaskWorkflowSnapshot,
	event: Event,
): TaskWorkflowSnapshot {
	return {
		...reduceTaskWorkflowSnapshot(current, event, {
			requiredGates: [],
			gates: {},
			nowIso: NOW,
		}),
		authoritative: true,
	};
}

/** An event at `generation` (default 1); `id` omitted means id-less. */
export const ev = (
	event: Record<string, unknown>,
	id?: string,
	generation = 1,
): Event =>
	({
		expectedGeneration: generation,
		...event,
		...(id === undefined ? {} : { transitionId: id }),
	}) as Event;

/** Per-test temp project plus evidence-file accessors for task 1.1. */
export function useEvidenceDir(prefix: string) {
	let dir = '';
	beforeEach(() => {
		dir = canonicalMkdtemp(prefix);
	});
	afterEach(() => {
		removeTreeWithRetry(dir);
	});
	const file = () => path.join(dir, '.swarm', 'evidence', '1.1.json');
	return {
		dir: () => dir,
		file,
		bytes: () => fs.readFileSync(file()),
		raw: (): Record<string, any> => JSON.parse(fs.readFileSync(file(), 'utf8')),
		wf: (): Record<string, any> =>
			JSON.parse(fs.readFileSync(file(), 'utf8')).workflow,
		t: (event: object) =>
			transitionTaskWorkflowEvidence(dir, '1.1', event as never),
		tStatus: (event: object) =>
			transitionTaskWorkflowEvidenceWithStatus(dir, '1.1', event as never),
	};
}

/** The error `fn` throws; fails the test when it does not throw. */
export function thrown(fn: () => unknown): Error {
	try {
		fn();
	} catch (error) {
		return error as Error;
	}
	throw new Error('expected the call to throw');
}

/** A hand-written COMMITTED accepted:false empty-scope coder WAL for task 1.1. */
export function writeEmptyScopeWal(dir: string, transitionId: string): void {
	const walDir = path.join(dir, '.swarm', 'coder-settlements');
	fs.mkdirSync(walDir, { recursive: true });
	const baseline = {
		directory: dir,
		gitHead: null,
		dirtyHash: null,
		prHeadSha: null,
		scope: null,
		changedFiles: [],
	};
	fs.writeFileSync(
		path.join(walDir, '1.1.json'),
		JSON.stringify({
			version: 1,
			state: 'COMMITTED',
			taskId: '1.1',
			transitionId,
			actor: 'architect',
			processId: 4242,
			runtimeId: 'runtime-4233',
			expectedGeneration: 0,
			context: { declaredFiles: [], baseline },
			accepted: false,
			recordedAt: NOW,
		}),
	);
}
