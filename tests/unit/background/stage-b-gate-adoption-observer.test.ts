/**
 * End-to-end observer coverage for the identical-content adoption fix
 * (consumer field incident 2026-12-01, tasks 3.16.4/3.16.5).
 *
 * The field race, reproduced exactly: the reviewer settles first, THEN the
 * architect makes the release commit for the verified work (git add of the
 * exact uncommitted files the gates ran against), THEN the chronologically
 * last gate — the test_engineer — settles. Before the fix the TE's ingestion
 * compared the dispatch baseline against the post-commit tree, flipped the
 * record stale, burned its retries, and the gate receipt silently never
 * landed; the architect had to re-dispatch the gate on the now-clean tree.
 *
 * With adoption the release commit is a commit-state transition of the very
 * bytes the verdict is bound to: both gates land and the workflow reaches
 * tests_run. A commit with genuinely different in-scope content still drops
 * the verdict — and the drop is now PARENT-VISIBLE as a session advisory
 * with the re-dispatch remedy (the pre-fix silent-loss gap).
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	type BackgroundDelegationRecord,
	findByCorrelationId,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import {
	type BackgroundWorkspaceSnapshot,
	captureWorkspaceSnapshot,
} from '../../../src/background/workspace-snapshot';
import { closeProjectDb } from '../../../src/db/project-db';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const TASK = '2.6';
const PARENT = 'parent_session';
const IN_SCOPE_FILE = 'src-widget.ts';

function git(dir: string, ...args: string[]): void {
	execFileSync('git', ['-C', dir, ...args], {
		stdio: 'ignore',
		timeout: 10_000,
	});
}

function makeProject(): string {
	const dir = canonicalMkdtemp('swarm-adoption-e2e-');
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
	fs.writeFileSync(
		path.join(dir, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({ review_routing: { enforce_receipts: false } }),
	);
	git(dir, 'init', '-q');
	git(dir, 'config', 'user.email', 'reg@example.com');
	git(dir, 'config', 'user.name', 'Reg');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-qm', 'base');
	return dir;
}

function envelope(id: string): string {
	return `<task id="${id}" state="completed">\n<task_result>${
		id === 'ses_rev'
			? `[REVIEWED] | task-${TASK} | APPROVED | all spec points covered`
			: `[TESTED] | task-${TASK} | PASS | 32/32 tests passed`
	}</task_result>\n</task>`;
}

function partEvent(text: string) {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: { type: 'text', text, synthetic: true, sessionID: PARENT },
			},
		},
	};
}

type ReleaseMode = 'verbatim-release-commit' | 'foreign-content-commit';

async function runFieldRace(mode: ReleaseMode) {
	resetSwarmState();
	const dir = makeProject();
	try {
		const session = ensureAgentSession(PARENT);
		session.taskWorkflowStates.set(TASK, 'pre_check_passed');
		const generation = await seedStageAPassed(dir, TASK);
		// The task implementation exists as a commit; the verified work the
		// gates run against is UNCOMMITTED in the tree (the field shape: the
		// architect commits it only after the gates are green).
		fs.writeFileSync(path.join(dir, IN_SCOPE_FILE), 'export {}\n');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'implementation');
		session.taskWorkflowStates.set(TASK, 'pre_check_passed');
		fs.appendFileSync(path.join(dir, IN_SCOPE_FILE), '// release candidate\n');
		const workspace: BackgroundWorkspaceSnapshot = captureWorkspaceSnapshot(
			dir,
			{ scope: IN_SCOPE_FILE, captureChangedFileHashes: true },
		);
		for (const [suffix, agent] of [
			['rev', 'reviewer'],
			['tst', 'test_engineer'],
		] as const) {
			await recordPendingDelegation(dir, {
				correlationId: `ses_${suffix}`,
				jobId: `job_${suffix}`,
				subagentSessionId: `ses_${suffix}`,
				parentSessionId: PARENT,
				callID: `call_${suffix}`,
				normalizedAgent: agent,
				swarmPrefixedAgent: agent,
				planTaskId: TASK,
				evidenceTaskId: TASK,
				workflowGeneration: generation,
				workspace,
			} as Parameters<typeof recordPendingDelegation>[1]);
		}
		const obs = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory: dir,
		});
		// 1. The reviewer settles on the still-dirty tree (before any commit).
		await obs.event(partEvent(envelope('ses_rev')));
		// 2. The architect's release commit — between the two gate settlements.
		if (mode === 'foreign-content-commit') {
			fs.appendFileSync(path.join(dir, IN_SCOPE_FILE), '// foreign edit\n');
		}
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'release the verified work');
		// 3. The chronologically last gate settles on the post-commit tree.
		await obs.event(partEvent(envelope('ses_tst')));

		const evidence = await readTaskEvidence(dir, TASK);
		// Advisories are durable: each gate's record carries its own inbox
		// entry, addressed to the parent session.
		const advisoryText = (
			await Promise.all(
				['ses_rev', 'ses_tst'].map((id) => findByCorrelationId(dir, id)),
			)
		)
			.map((record) => record?.advisoryInbox?.message ?? '')
			.filter((message) => message !== '')
			.join('\n');
		return {
			gates: evidence?.gates ? Object.keys(evidence.gates).sort() : [],
			workflowState: getTaskWorkflowSnapshot(evidence ?? null).state,
			advisoryText,
		};
	} finally {
		try {
			closeProjectDb(dir);
		} catch {
			// best-effort cleanup
		}
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	}
}

describe('stage-b gate receipts — the release-commit race (field incident 2026-12-01)', () => {
	test('a verbatim release commit between the gate settlements records BOTH gates', async () => {
		const result = await runFieldRace('verbatim-release-commit');
		expect(result.gates).toContain('reviewer');
		expect(result.gates).toContain('test_engineer');
		expect(result.workflowState).toBe('tests_run');
		expect(result.advisoryText).not.toContain('verdict not recorded');
	});

	test('a foreign-content commit drops the TE verdict AND the parent session sees the advisory', async () => {
		const result = await runFieldRace('foreign-content-commit');
		expect(result.gates).toContain('reviewer');
		// The changed content genuinely invalidates the TE's observation.
		expect(result.gates).not.toContain('test_engineer');
		// The drop must be parent-visible with the remedy (pre-fix this was
		// silent — the architect learned only from check_gate_status).
		expect(result.advisoryText).toContain('verdict not recorded');
		expect(result.advisoryText).toContain('in-scope committed change');
		expect(result.advisoryText).toContain('re-dispatch the gate');
	});
});
