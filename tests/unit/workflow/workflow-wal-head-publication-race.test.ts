import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	readWorkflowWalFile,
	writeWorkflowWalFile,
} from '../../../src/workflow/workflow-wal-file.js';
import type { TaskTerminalWal } from '../../../src/workflow/workflow-wal-schema.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { waitFor } from '../../helpers/stage-b-lock-fixtures.js';

// #4240 R52: the workflow WAL writer must publish the workspace bytes AND commit
// the authenticated head as ONE serialized per-record operation. If the two are
// separate, two writers to the same binding can publish in one order and commit
// heads in another, leaving the final bytes and the head describing different
// records — the reader then quarantines a record both writers "successfully"
// wrote. This regression pauses writer A after its workspace publish (via the
// afterWorkspaceWrite seam), lets B attempt the same binding, and asserts B is
// held out until A commits, so the final bytes match the final head.

function terminalWal(generation: number): TaskTerminalWal {
	return {
		version: 2,
		state: 'PREPARED',
		taskId: '1.1',
		transitionId: 'close-terminal:1.1',
		actor: 'architect',
		oldPlanStatus: 'in_progress',
		newPlanStatus: 'closed',
		oldWorkflowState: 'tests_run',
		newWorkflowState: 'closed',
		generation,
		qaExempt: false,
		recordedAt: '2026-08-15T00:00:00.000Z',
		planIdentityHash: 'a'.repeat(64),
		planEpoch: '11111111-1111-4111-8111-111111111111',
	};
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	_internals.afterWorkspaceWrite = null;
	while (cleanups.length > 0) cleanups.pop()!();
});

describe('#4240 R52 — WAL publication and head commit are one critical section', () => {
	test('a paused writer is not overtaken; final bytes match the committed head', async () => {
		const { configDir, cleanup } = createIsolatedTestEnv();
		cleanups.push(cleanup);
		const projectDir = path.join(configDir, 'project');
		const filePath = path.join(
			projectDir,
			'.swarm',
			'task-terminal',
			'terminal.json',
		);

		const walA = terminalWal(3);
		const walB = terminalWal(4);
		const bytesA = Buffer.from(`${JSON.stringify(walA, null, 2)}\n`);
		const bytesB = Buffer.from(`${JSON.stringify(walB, null, 2)}\n`);

		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let aPaused = false;
		_internals.afterWorkspaceWrite = async (info) => {
			if (info.filePath === filePath && !aPaused) {
				aPaused = true;
				await gate;
			}
		};

		// R53: every started writer is settled in the finally, on success AND on any
		// failure path, so no paused/blocked writer outlives the isolated env.
		let pA: Promise<void> | null = null;
		let pB: Promise<void> | null = null;
		try {
			// Writer A publishes its bytes, then pauses before committing its head.
			pA = writeWorkflowWalFile('task-terminal', filePath, walA);
			await waitFor(() => aPaused);
			expect(fs.readFileSync(filePath)).toEqual(bytesA);

			// Writer B targets the SAME binding. It must be held out by the lock until
			// A commits — the file still holds A's bytes while B is blocked.
			pB = writeWorkflowWalFile('task-terminal', filePath, walB);
			await new Promise((resolve) => setTimeout(resolve, 75));
			expect(fs.readFileSync(filePath)).toEqual(bytesA);

			// Release A: it commits its head and releases the lock; B then publishes
			// and commits. The final bytes are B's and the head authenticates B.
			release();
			await pA;
			await pB;
			expect(fs.readFileSync(filePath)).toEqual(bytesB);

			// The production reader trusts the record: bytes and head agree.
			const parsed = await readWorkflowWalFile(
				'task-terminal',
				filePath,
				'1.1',
			);
			expect(parsed?.generation).toBe(4);
		} finally {
			// Idempotent: unblock A if it is still paused, then conclusively settle
			// every started writer (allSettled swallows rejections so cleanup cannot
			// mask the original assertion failure).
			release();
			await Promise.allSettled([pA, pB].filter((p) => p !== null));
		}
	});
});
