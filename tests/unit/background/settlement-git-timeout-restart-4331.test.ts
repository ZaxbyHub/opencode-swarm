/** Issue #4331 part C: a restart inside the replay floor arms the retry timer again. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	clearParkedCompletionReconcileStateForTests,
	parkedCompletionReconcileTimerCountForTests,
} from '../../../src/background/pending-completions';
import {
	_internals as delegationInternals,
	maintainBackgroundDelegations,
} from '../../../src/background/pending-delegations';
import OpenCodeSwarm, {
	overrideIndexInternalsForTest,
} from '../../../src/index';
import { _snapshotCoordinationInternals } from '../../../src/session/snapshot-coordination-init';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import {
	createFixture,
	deliverCompletion,
	dispatchCoder,
	type Fixture,
	readRecord,
} from './_settlement-git-timeout-4331-helpers';

let isolated: ReturnType<typeof createIsolatedTestEnv> | undefined;
let fixture: Fixture | undefined;

beforeEach(() => {
	isolated = createIsolatedTestEnv();
});

afterEach(() => {
	clearParkedCompletionReconcileStateForTests();
	delegationInternals.resetCoderSettlementRetryReasons();
	_snapshotCoordinationInternals.entries.clear();
	fixture?.dispose();
	fixture = undefined;
	isolated?.cleanup();
	isolated = undefined;
});

test('the first maintenance pass after a restart arms the retry timer', async () => {
	const fx = createFixture({ worktree: true });
	fixture = fx;
	await dispatchCoder(fx, { wal: true });
	fx.setGit('timeout');
	await deliverCompletion(fx);
	// One charged replay now, so the next pass is inside the 60 s floor.
	await maintainBackgroundDelegations(fx.directory, {});
	expect(readRecord(fx).closeout?.redriveAttempts).toBe(1);
	clearParkedCompletionReconcileStateForTests();

	fs.mkdirSync(path.join(fx.directory, '.opencode'), { recursive: true });
	fs.writeFileSync(
		path.join(fx.directory, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({
			quiet: true,
			version_check: false,
			hooks: { background_subagents: true },
		}),
	);
	const tasks: Array<() => void | Promise<void>> = [];
	const restore = overrideIndexInternalsForTest({
		schedulePostResolutionTasks: (scheduled) => {
			tasks.push(...scheduled);
		},
	});
	try {
		await OpenCodeSwarm.server({
			client: {} as never,
			project: {} as never,
			directory: fx.directory,
			worktree: fx.directory,
			serverUrl: new URL('http://localhost:3000'),
			$: {} as never,
		});
	} finally {
		restore();
	}
	expect(parkedCompletionReconcileTimerCountForTests()).toBe(0);

	await tasks.find(
		(task) => task.name === 'backgroundMaintenancePostInitTask',
	)?.();

	expect(readRecord(fx).closeout?.redriveAttempts).toBe(1);
	expect(parkedCompletionReconcileTimerCountForTests()).toBe(1);
}, 60_000);
