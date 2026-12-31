import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	maintainBackgroundDelegations,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { readTaskEvidence } from '../../../src/gate-evidence';
import {
	ensureAgentSession,
	getTaskState,
	resetSwarmState,
} from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		// 20s margin (#2973): windows merge-group runners push 5s git spawns past the line.
		timeout: 20_000,
		maxBuffer: 128 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(
			result.stderr || result.stdout || `git exited ${result.status}`,
		);
	}
}

function completedEvent(correlationId: string, parentSessionId = 'parent') {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: parentSessionId,
					text:
						`<task id="${correlationId}" state="completed">\n` +
						'<task_result>coder finished</task_result>\n</task>',
				},
			},
		},
	};
}

/**
 * Regression: shared-root coder settlements dead-ended when the coder's own
 * declared work product included a Git commit (consumer field wedge
 * 2026-11-29, task 3.18 round 12). The settle path's freshness guard treated
 * ANY head movement between dispatch and completion as external interference
 * ('shared-root HEAD changed before coder completion'), flipped the completed
 * record terminal→terminal to 'stale', left the settlement WAL DISPATCHED,
 * and blocked every follow-up dispatch with CODER_DISPATCH_IN_PROGRESS — for
 * a commit the task template itself had required. The guard now admits a
 * head movement whose entire committed range lies inside the task's declared
 * scope (the coder's own work) and keeps failing closed for mixed or fully
 * external commit ranges.
 */
describe('shared-root coder settlement — own in-scope commit (regression)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		const safe = createSafeTestDir('swarm-bg-coder-owncommit-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
		git(directory, ['add', 'base.txt']);
		git(directory, ['commit', '-m', 'test: seed repository']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n',
		);
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	async function dispatchCoder(options: {
		correlationId: string;
		callID: string;
		taskId: string;
		declaredFiles: string[];
		baselineGitHead?: string;
	}) {
		const session = ensureAgentSession('parent', 'architect');
		session.currentTaskId = options.taskId;
		session.lastCoderDelegationTaskId = options.taskId;
		const baseline = captureWorkspaceSnapshot(directory);
		if (options.baselineGitHead !== undefined) {
			// Test-only corruption: replace the recorded dispatch baseline head
			// with a treeish that does not resolve in the repository, making the
			// committed-range diff between dispatch and completion unprovable
			// (committedFilesBetween → null).
			baseline.gitHead = options.baselineGitHead;
		}
		await recordPendingDelegation(directory, {
			correlationId: options.correlationId,
			jobId: null,
			subagentSessionId: options.correlationId,
			parentSessionId: 'parent',
			callID: options.callID,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: options.taskId,
			evidenceTaskId: options.taskId,
			workspace: baseline,
			taskChangeContext: {
				declaredFiles: options.declaredFiles,
				baseline,
			},
		});
		return session;
	}

	test("the coder's own in-scope commit settles instead of dead-ending the settlement", async () => {
		const session = await dispatchCoder({
			correlationId: 'own-commit-coder',
			callID: 'own-commit-call',
			taskId: '1.1',
			declaredFiles: ['src/feature.ts'],
		});
		// The declared work product: author AND commit the in-scope file, so
		// the shared-root HEAD moves by the coder itself (the field shape:
		// a report task whose template requires the coder to commit).
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		git(directory, ['add', 'src/feature.ts']);
		git(directory, ['commit', '-m', 'test: coder commits its declared work']);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('own-commit-coder'));

		// Previous code flipped this record to 'stale' here and the task state
		// stayed 'idle' with no evidence — the CODER_DISPATCH_IN_PROGRESS wedge.
		expect(findByCorrelationId(directory, 'own-commit-coder')?.status).toBe(
			'consumed',
		);
		expect(getTaskState(session, '1.1')).toBe('coder_delegated');
		expect(session.modifiedFilesThisCoderTask).toEqual(['src/feature.ts']);
		expect((await readTaskEvidence(directory, '1.1'))?.required_gates).toEqual([
			'reviewer',
			'test_engineer',
		]);
		// The advisory is durable on the coder's own record.
		const advisory = (await findByCorrelationId(directory, 'own-commit-coder'))
			?.advisoryInbox?.message;
		expect(advisory).toBeDefined();
		expect(advisory).toContain('coder');
		expect(advisory).not.toContain('stale');
	});

	test('a mixed commit range (in-scope plus out-of-scope file) still fails closed as stale', async () => {
		const session = await dispatchCoder({
			correlationId: 'mixed-commit-coder',
			callID: 'mixed-commit-call',
			taskId: '2.1',
			declaredFiles: ['src/feature.ts'],
		});
		// The coder commits its declared file, but the same commit range also
		// carries an external out-of-scope file: attribution cannot prove the
		// head movement is the coder's own work, so the settlement must keep
		// the historical fail-closed disposition.
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		fs.writeFileSync(path.join(directory, 'external.txt'), 'external\n');
		git(directory, ['add', 'src/feature.ts', 'external.txt']);
		git(directory, ['commit', '-m', 'test: mixed commit range']);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('mixed-commit-coder'));

		expect(findByCorrelationId(directory, 'mixed-commit-coder')?.status).toBe(
			'stale',
		);
		expect(getTaskState(session, '2.1')).toBe('idle');
		expect(session.modifiedFilesThisCoderTask).toEqual([]);
		expect(await readTaskEvidence(directory, '2.1')).toBeNull();
		// The advisory is durable on the coder's own record.
		const advisory = (
			await findByCorrelationId(directory, 'mixed-commit-coder')
		)?.advisoryInbox?.message;
		expect(advisory).toBeDefined();
		expect(advisory).toContain('stale');
	});

	test('own in-scope commit plus unrelated uncommitted dirt settles with scoped attribution', async () => {
		const session = await dispatchCoder({
			correlationId: 'commit-plus-dirt-coder',
			callID: 'commit-plus-dirt-call',
			taskId: '3.1',
			declaredFiles: ['src/feature.ts'],
		});
		// Field shape variant: the coder commits its declared file AND leaves
		// unrelated scratch dirt behind (verification artifacts outside the
		// declared scope). The commit is fully in-scope; the dirt is filtered
		// by the declared-scope attribution, not by tree cleanliness.
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		git(directory, ['add', 'src/feature.ts']);
		git(directory, ['commit', '-m', 'test: coder commits its declared work']);
		fs.writeFileSync(
			path.join(directory, 'scratch-verification.txt'),
			'scratch\n',
		);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('commit-plus-dirt-coder'));

		expect(
			findByCorrelationId(directory, 'commit-plus-dirt-coder')?.status,
		).toBe('consumed');
		expect(getTaskState(session, '3.1')).toBe('coder_delegated');
		expect(session.modifiedFilesThisCoderTask).toEqual(['src/feature.ts']);
	});

	test('a fully external committed range (only out-of-scope files) still fails closed as stale', async () => {
		const session = await dispatchCoder({
			correlationId: 'external-commit-coder',
			callID: 'external-commit-call',
			taskId: '4.1',
			declaredFiles: ['src/feature.ts'],
		});
		// Nothing declared is committed: the entire committed range is
		// out-of-scope, so the head movement cannot be attributed to the
		// coder's own declared work and the fail-closed disposition holds.
		fs.writeFileSync(path.join(directory, 'external.txt'), 'external\n');
		git(directory, ['add', 'external.txt']);
		git(directory, ['commit', '-m', 'test: fully external commit range']);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('external-commit-coder'));

		const record = findByCorrelationId(directory, 'external-commit-coder');
		expect(record?.status).toBe('stale');
		expect(record?.coderSettlement?.outcome).toMatchObject({
			kind: 'shared-root',
			result: 'failed',
			reason: 'shared-root HEAD changed before coder completion',
		});
		expect(getTaskState(session, '4.1')).toBe('idle');
		expect(session.modifiedFilesThisCoderTask).toEqual([]);
		expect(await readTaskEvidence(directory, '4.1')).toBeNull();
		// The advisory is durable on the coder's own record.
		const advisory = (
			await findByCorrelationId(directory, 'external-commit-coder')
		)?.advisoryInbox?.message;
		expect(advisory).toBeDefined();
		expect(advisory).toContain('stale');
	});

	test('an empty declared scope fails closed as stale even for a committed file that would otherwise look in scope', async () => {
		const session = await dispatchCoder({
			correlationId: 'empty-scope-coder',
			callID: 'empty-scope-call',
			taskId: '5.1',
			// Production's declared-scope producer (getPlanTaskDeclaredFiles →
			// [...task.files_touched]) expresses "task declared no files" as an
			// empty list; the settle predicate treats [] and null identically.
			declaredFiles: [],
		});
		// The committed file matches what a non-empty scope would declare, but
		// the task declared NOTHING: an empty declared scope can never prove
		// ownership of a head movement, so the settlement must keep stale —
		// with the freshness predicate as the failing leg, not the later
		// observed-files attribution step.
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		git(directory, ['add', 'src/feature.ts']);
		git(directory, [
			'commit',
			'-m',
			'test: commit under an empty declared scope',
		]);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('empty-scope-coder'));

		const record = findByCorrelationId(directory, 'empty-scope-coder');
		expect(record?.status).toBe('stale');
		expect(record?.coderSettlement?.outcome).toMatchObject({
			kind: 'shared-root',
			result: 'failed',
			reason: 'shared-root HEAD changed before coder completion',
		});
		expect(getTaskState(session, '5.1')).toBe('idle');
	});

	test('an unprovable committed range (unresolvable baseline head) fails closed as stale after the last retry', async () => {
		const session = await dispatchCoder({
			correlationId: 'unprovable-diff-coder',
			callID: 'unprovable-diff-call',
			taskId: '6.1',
			declaredFiles: ['src/feature.ts'],
			// Real unprovable-diff cause: the recorded dispatch baseline head
			// does not resolve in the repository, so the committed-range diff
			// between dispatch and completion cannot be proven (null) and the
			// head movement must keep failing closed.
			baselineGitHead: '1'.repeat(40),
		});
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		git(directory, ['add', 'src/feature.ts']);
		git(directory, [
			'commit',
			'-m',
			'test: commit with unprovable baseline diff',
		]);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('unprovable-diff-coder'));

		// The failed diff is a git failure, so it is retried first (#4331).
		const open = findByCorrelationId(directory, 'unprovable-diff-coder');
		expect(open?.status).toBe('completed');
		expect(open?.coderSettlement?.state).toBe('settling');
		expect(getTaskState(session, '6.1')).toBe('idle');

		// More passes than the 5 replays, each past the 60 s floor.
		let now = open?.updatedAt ?? 0;
		for (let pass = 0; pass < 8; pass++) {
			now += 61_000;
			await maintainBackgroundDelegations(directory, { now });
		}
		const record = findByCorrelationId(directory, 'unprovable-diff-coder');
		expect(record?.status).toBe('stale');
		expect(record?.coderSettlement).toMatchObject({
			state: 'preserved',
			outcome: { kind: 'shared-root', result: 'failed' },
		});
		expect(record?.coderSettlement?.outcome?.reason).toContain(
			'shared-root HEAD changed before coder completion',
		);
		expect(getTaskState(session, '6.1')).toBe('idle');
	});

	test('a committed .swarm runtime data file beside the in-scope commit settles like the plain in-scope commit', async () => {
		const session = await dispatchCoder({
			correlationId: 'swarm-runtime-commit-coder',
			callID: 'swarm-runtime-commit-call',
			taskId: '7.1',
			declaredFiles: ['src/feature.ts'],
		});
		// The commit range carries the declared file PLUS a plugin-owned
		// .swarm runtime data file (telemetry.jsonl is not a visible code
		// extension, so isSwarmRuntimePath strips it before the scope check):
		// ownership still resolves to the coder's own in-scope commit.
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = true;\n',
		);
		fs.writeFileSync(
			path.join(directory, '.swarm', 'telemetry.jsonl'),
			'{"event":"runtime"}\n',
		);
		git(directory, ['add', 'src/feature.ts']);
		// The fixture lists .swarm/ in .git/info/exclude, so the runtime data
		// file needs a forced add to appear in the committed range at all.
		git(directory, ['add', '-f', '.swarm/telemetry.jsonl']);
		git(directory, [
			'commit',
			'-m',
			'test: in-scope commit plus committed .swarm runtime data',
		]);

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event(completedEvent('swarm-runtime-commit-coder'));

		const record = findByCorrelationId(directory, 'swarm-runtime-commit-coder');
		expect(record?.status).toBe('consumed');
		expect(record?.coderSettlement?.outcome).toMatchObject({
			kind: 'shared-root',
			result: 'ready',
		});
		expect(getTaskState(session, '7.1')).toBe('coder_delegated');
		expect(session.modifiedFilesThisCoderTask).toEqual(['src/feature.ts']);
	});
});
