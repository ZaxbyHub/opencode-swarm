import { expect, test } from 'bun:test';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';

type Fixture = { repo: string; worktree: string };

type RecoveryTestContext<T extends Fixture> = {
	createFixture: (name: string) => T;
	begin: (fixture: T) => Promise<void>;
	readWal: (fixture: T) => unknown;
	walPath: (fixture: T) => string;
	liveDispatches: { clear: () => void };
	recoverCoderSettlement: (repo: string, taskId: string) => Promise<unknown>;
	taskId: string;
	writeFileSync: (path: string, data: string) => void;
	fileExists: (path: string) => boolean;
};

export function registerDoomedBaselineWorktreeRecoveryTest<T extends Fixture>(
	context: RecoveryTestContext<T>,
): void {
	test('a worktree WAL with a doomed baseline fails closed in the worktree branch, never the doomed-abort', async () => {
		const fixture = context.createFixture('doomed-worktree');
		await context.begin(fixture);
		const wal = context.readWal(fixture) as {
			context: { baseline: { changedFiles: string[] } };
		};
		wal.context.baseline.changedFiles = ['src/untracked-wip.ts'];
		const serialized = `${JSON.stringify(wal, null, 2)}\n`;
		context.writeFileSync(context.walPath(fixture), serialized);
		// #4240: re-seal the head over the patched WAL bytes.
		commitWorkflowWalHead(
			'coder-settlement',
			context.walPath(fixture),
			context.taskId,
			Buffer.from(serialized),
		);
		context.liveDispatches.clear();

		// #2202 enriched the message with transition/task/WAL-path/recovery
		// command; pin the worktree-branch-specific attribution-uncertain text
		// (the non-worktree doomed-abort never emits it).
		await expect(
			context.recoverCoderSettlement(fixture.repo, context.taskId),
		).rejects.toThrow(
			'CODER_SETTLEMENT_RECOVERY_UNCERTAIN: transition coder:doomed-worktree for isolated task 1.1 could not attribute worktree changes to the declared scope',
		);
		// Fail-closed: the WAL was NOT aborted (no silent worktree abandonment)
		// and the worktree is still there for manual reconciliation.
		expect(context.readWal(fixture)).toMatchObject({ state: 'DISPATCHED' });
		expect(context.fileExists(fixture.worktree)).toBe(true);
	});
}
