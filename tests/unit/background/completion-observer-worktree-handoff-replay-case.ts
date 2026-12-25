import { expect, test } from 'bun:test';
import type {
	createBackgroundCompletionObserver,
	_internals as observerInternals,
} from '../../../src/background/completion-observer';
import { findByCorrelationId } from '../../../src/background/pending-delegations';
import type { _internals as worktreeInternals } from '../../../src/hooks/delegation-gate/worktree-isolation';

type ReplayContext = {
	registerMixedOwnership: () => Promise<void>;
	git: (directory: string, args: string[]) => string;
	directory: () => string;
	correlationId: string;
	taskId: string;
	transitionId: string;
	branch: string;
	worktreePath: () => string;
	observerInternals: Pick<typeof observerInternals, 'updateCoderSettlement'>;
	worktreeInternals: Pick<
		typeof worktreeInternals,
		'attemptMergeBackFromDirty'
	>;
	realUpdateCoderSettlement: typeof observerInternals.updateCoderSettlement;
	realAttemptMergeBackFromDirty: typeof worktreeInternals.attemptMergeBackFromDirty;
	deliverCompletedTerminal: () => Promise<void>;
	readLegacyWal: () => Record<string, unknown>;
	observer: () => ReturnType<typeof createBackgroundCompletionObserver>;
	fileExists: (path: string) => boolean;
};

export function registerSettledWriteFailureReplayTest(
	getContext: () => ReplayContext,
): void {
	test('a settled-write failure after handoff replays without merging twice', async () => {
		const context = getContext();
		await context.registerMixedOwnership();
		const baselineHead = context.git(context.directory(), [
			'rev-parse',
			'HEAD',
		]);
		let settlementWrites = 0;
		let mergePasses = 0;
		context.worktreeInternals.attemptMergeBackFromDirty = async (...args) => {
			mergePasses += 1;
			return context.realAttemptMergeBackFromDirty(...args);
		};
		context.observerInternals.updateCoderSettlement = async (...args) => {
			if (args[2].state === 'settled' && ++settlementWrites === 1) {
				throw new Error('injected settled-state persistence failure');
			}
			return context.realUpdateCoderSettlement(...args);
		};

		await context.deliverCompletedTerminal();
		const pending = findByCorrelationId(
			context.directory(),
			context.correlationId,
		);
		expect(pending?.coderSettlement).toMatchObject({
			state: 'settling',
			provenance: {
				correlationId: context.correlationId,
				worktree: { branchName: context.branch },
			},
		});
		expect(pending?.legacyCoderSettlementTransfer).toMatchObject({
			taskId: context.taskId,
			transitionId: context.transitionId,
		});
		expect(context.readLegacyWal().state).toBe('ABORTED');
		expect(context.fileExists(context.worktreePath())).toBe(true);
		expect(context.git(context.directory(), ['rev-parse', 'HEAD'])).toBe(
			baselineHead,
		);
		expect(mergePasses).toBe(1);
		const sourceBranch = context.git(context.directory(), [
			'rev-parse',
			context.branch,
		]);

		context.observerInternals.updateCoderSettlement =
			context.realUpdateCoderSettlement;
		const recovered = await context.observer().reconcilePending(pending!);

		expect(recovered).toBe(true);
		expect(
			findByCorrelationId(context.directory(), context.correlationId)
				?.coderSettlement?.state,
		).toBe('settled');
		expect(context.fileExists(context.worktreePath())).toBe(false);
		expect(context.git(context.directory(), ['rev-parse', 'HEAD'])).toBe(
			baselineHead,
		);
		expect(
			context.git(context.directory(), ['rev-parse', context.branch]),
		).toBe(sourceBranch);
		expect(mergePasses).toBe(1);
	});
}
