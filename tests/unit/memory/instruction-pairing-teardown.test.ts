/**
 * The pairing run drives the real injector hook on throwaway roots. The hook
 * does not await its bookkeeping writes, so the run must wait for them before
 * it removes a root: a later write creates the folder again.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
	_internals,
	drainKnowledgeInjectionWrites,
	trackInjectionWrite,
} from '../../../src/hooks/knowledge-injector';
import { runInstructionSelectionPairing } from '../../../src/memory/instruction-pairing';
import { swarmState } from '../../../src/state';
import { _internals as timeoutInternals } from '../../../src/utils/timeout';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const WRITERS = [
	'recordKnowledgeEvent',
	'recordKnowledgeShown',
	'recordLessonsShown',
	'confirmEntriesPhase',
] as const;
const DRAIN_TIMEOUT_MS = 2_000;
const original = { ..._internals };
const realSetTimeout = timeoutInternals.setTimeout;
let project: string | undefined;

afterEach(() => {
	Object.assign(_internals, original);
	swarmState.activeAgent.clear();
	if (project) safeRmRecursive(project);
	project = undefined;
});

/** Replace the delay of the pairing drain deadline; leave other timers alone. */
function drainDeadline(delayMs: number) {
	return spyOn(timeoutInternals, 'setTimeout').mockImplementation(((
		run: () => void,
		ms?: number,
	) =>
		realSetTimeout(
			run,
			ms === DRAIN_TIMEOUT_MS ? delayMs : ms,
		)) as typeof setTimeout);
}

describe('instruction pairing teardown', () => {
	test('every write finds its temporary root, and no root comes back', async () => {
		const roots = new Set<string>();
		const late: string[] = [];
		const writes: Promise<unknown>[] = [];
		for (const name of WRITERS) {
			const real = original[name] as (...args: unknown[]) => Promise<unknown>;
			(_internals as Record<string, unknown>)[name] = (...args: unknown[]) => {
				const root = args[0] as string;
				const { type } = args[1] as { type?: string };
				// The hook awaits these events itself; only the rest can be late.
				if (type === 'retrieved' || type === 'no_relevant')
					return real(...args);
				roots.add(root);
				// Longer than the rest of the hook call, so teardown meets it.
				const write = Bun.sleep(500).then(() => {
					if (!existsSync(root)) late.push(`${type ?? name} ${root}`);
					return real(...args);
				});
				writes.push(write);
				return write;
			};
		}
		const timers = drainDeadline(60_000);
		project = canonicalMkdtemp('pairing-teardown-');
		try {
			await runInstructionSelectionPairing({
				directory: project,
				writeReport: false,
			});
			await Promise.allSettled(writes);
		} finally {
			timers.mockRestore();
		}

		// Both teardown sites are exercised.
		expect([...roots].some((r) => r.includes('pairing-invalidation-'))).toBe(
			true,
		);
		expect(roots.size).toBeGreaterThan(1);
		expect(late).toEqual([]);
		expect([...roots].filter((r) => existsSync(r))).toEqual([]);
	}, 30_000);

	test('a write that never settles neither holds nor fails the run', async () => {
		const roots = new Set<string>();
		let release = () => {};
		const hung = new Promise<void>((resolve) => {
			release = resolve;
		});
		_internals.recordKnowledgeEvent = ((...args) => {
			const root = args[0];
			if (!roots.has(root)) {
				roots.add(root);
				trackInjectionWrite(root, hung);
			}
			return original.recordKnowledgeEvent(...args);
		}) as typeof original.recordKnowledgeEvent;
		const timers = drainDeadline(0);
		project = canonicalMkdtemp('pairing-teardown-');
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			const report = await Promise.race([
				runInstructionSelectionPairing({
					directory: project,
					writeReport: false,
				}),
				new Promise<never>((_, reject) => {
					guard = realSetTimeout(
						() => reject(new Error('the run is still waiting')),
						20_000,
					);
				}),
			]);
			expect(report.cache_invalidation.verified).toBe(true);
			expect(roots.size).toBeGreaterThan(1);
			expect(
				timers.mock.calls.filter(([, ms]) => ms === DRAIN_TIMEOUT_MS).length,
			).toBeGreaterThanOrEqual(roots.size);
		} finally {
			clearTimeout(guard);
			release();
			timers.mockRestore();
			// The run did not wait here, so late writes can create a root again.
			for (const root of roots) {
				await drainKnowledgeInjectionWrites(root);
				safeRmRecursive(root);
			}
		}
	}, 30_000);
});
