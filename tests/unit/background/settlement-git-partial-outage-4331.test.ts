/** Issue #4331 part C: only one git call fails, or the store cannot be read. */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as observerInternals } from '../../../src/background/completion-observer';
import { pendingCompletionsInternals } from '../../../src/background/pending-completions';
import {
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	_internals as delegationInternals,
	hasRetryableCoderSettlement,
} from '../../../src/background/pending-delegations';
import { _internals as snapshotInternals } from '../../../src/background/workspace-snapshot';
import {
	CODER_FILE,
	createFixture,
	createMaintenance,
	deliverCompletion,
	dispatchCoder,
	type Fixture,
	git,
	readRecord,
} from './_settlement-git-timeout-4331-helpers';

describe('#4331 partial failures', () => {
	const realUpdate = observerInternals.updateCoderSettlement;
	let fixture: Fixture | undefined;

	afterEach(() => {
		observerInternals.updateCoderSettlement = realUpdate;
		delegationInternals.resetCoderSettlementRetryReasons();
		fixture?.dispose();
		fixture = undefined;
	});

	function start(worktree: boolean): Fixture {
		fixture = createFixture({ worktree });
		return fixture;
	}

	/** Record the async git calls; the calls that match never finish. */
	function watchGit(fx: Fixture, hangs: (args: string[]) => boolean) {
		const inner = snapshotInternals.bunSpawn;
		const calls: string[][] = [];
		// Long enough for a healthy call; the hanging call waits it out.
		snapshotInternals.gitTimeoutMs = 3_000;
		snapshotInternals.bunSpawn = ((command, options) => {
			const args = (command as string[]).slice(3);
			calls.push(args);
			if (!hangs(args)) return inner(command, options);
			fx.setGit('timeout');
			try {
				return inner(command, options);
			} finally {
				fx.setGit('healthy');
				snapshotInternals.gitTimeoutMs = 3_000;
			}
		}) as typeof inner;
		return {
			calls,
			stop: () => {
				snapshotInternals.bunSpawn = inner;
				fx.setGit('healthy');
			},
		};
	}

	test('a settlement git call that can refresh the index takes no lock', async () => {
		const fx = start(true);
		await dispatchCoder(fx, { wal: true });
		const watch = watchGit(fx, () => false);
		await deliverCompletion(fx);

		expect(watch.calls.some((args) => args.includes('status'))).toBe(true);
		// `rev-parse` only reads a ref.
		expect(
			watch.calls.filter(
				(args) => args[0] !== '--no-optional-locks' && args[0] !== 'rev-parse',
			),
		).toEqual([]);
	});

	test('only the diff after a HEAD move times out: retried, then settled', async () => {
		const fx = start(false);
		await dispatchCoder(fx);
		git(fx.directory, ['add', CODER_FILE]);
		git(fx.directory, ['commit', '-m', 'test: coder commits its own file']);
		const watch = watchGit(fx, (args) => args.includes('diff'));
		await deliverCompletion(fx);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		watch.stop();
		await createMaintenance(fx)();
		expect(readRecord(fx).coderSettlement?.state).toBe('settled');
	}, 60_000);

	test('only the PR head read times out: retried, then settled', async () => {
		const fx = start(false);
		git(fx.directory, ['branch', 'tracked']);
		git(fx.directory, ['branch', '--set-upstream-to=tracked']);
		await dispatchCoder(fx, { trackPrHead: true });
		const watch = watchGit(fx, (args) => args.includes('@{upstream}'));
		await deliverCompletion(fx);
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		watch.stop();
		await createMaintenance(fx)();
		expect(readRecord(fx).coderSettlement?.state).toBe('settled');
	}, 60_000);

	test('a failed attempt does not mark work stale that another attempt settled', async () => {
		const fx = start(false);
		await dispatchCoder(fx);
		fs.writeFileSync(path.join(fx.directory, 'foreign.txt'), 'foreign\n');
		git(fx.directory, ['add', 'foreign.txt']);
		git(fx.directory, ['commit', '-m', 'test: foreign commit']);
		observerInternals.updateCoderSettlement = async (dir, id, input) => {
			if (input.state === 'preserved') {
				await realUpdate(dir, id, {
					operationId: input.operationId,
					state: 'settled',
					observedFiles: [CODER_FILE],
					outcome: { kind: 'shared-root', result: 'ready' },
				});
			}
			return realUpdate(dir, id, input);
		};
		await deliverCompletion(fx);

		const record = readRecord(fx);
		expect(record.coderSettlement?.state).toBe('settled');
		expect(record.status).not.toBe('stale');
	});

	test('a failure that cannot be saved is retried, not marked stale', async () => {
		const fx = start(false);
		await dispatchCoder(fx);
		fs.writeFileSync(path.join(fx.directory, 'foreign.txt'), 'foreign\n');
		git(fx.directory, ['add', 'foreign.txt']);
		git(fx.directory, ['commit', '-m', 'test: foreign commit']);
		observerInternals.updateCoderSettlement = async () => null;
		await deliverCompletion(fx);
		expect(readRecord(fx).status).toBe('completed');
		expect(readRecord(fx).coderSettlement?.state).toBe('settling');

		observerInternals.updateCoderSettlement = realUpdate;
		await createMaintenance(fx)();
		const record = readRecord(fx);
		expect(record.status).toBe('stale');
		expect(record.coderSettlement?.outcome?.reason).toMatch(/HEAD changed/);
	});

	test('the retry delay is longer than the floor between two replays', () => {
		expect(pendingCompletionsInternals.settlementRetryDelayMs).toBeGreaterThan(
			CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
		);
	});

	test('an unreadable store keeps the retry chain alive', () => {
		const fx = start(false);
		fs.writeFileSync(
			path.join(fx.directory, '.swarm', 'swarm.db'),
			'not a database'.repeat(1024),
		);
		expect(hasRetryableCoderSettlement(fx.directory)).toBe(true);
	});
});
