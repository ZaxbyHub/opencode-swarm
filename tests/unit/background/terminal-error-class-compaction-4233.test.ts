import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	compactBackgroundDelegations,
	findByCorrelationId,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

const FIXED_NOW = '2026-01-01T00:00:00.000Z';

test('the delegation store retains a transient provider class through compaction', async () => {
	const { dir, cleanup } = createSafeTestDir('terminal-class-compaction-4233-');
	const restoreClock = freezeClock({
		fixedNow: Date.parse(FIXED_NOW),
		isoNow: FIXED_NOW,
	});
	try {
		fs.mkdirSync(path.join(dir, '.git'));
		const correlationId = 'ses_terminal_class_4233';
		const jobId = 'provider-class-control';
		await recordPendingDelegation(dir, {
			correlationId,
			jobId,
			subagentSessionId: correlationId,
			parentSessionId: 'ses_terminal_class_parent_4233',
			callID: 'terminal-class-control',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: '1.1',
			evidenceTaskId: '1.1',
		});
		const error = 'Service Unavailable';
		const result = {
			error,
			chars: error.length,
			truncated: false,
			digest: createHash('sha256').update(error).digest('hex'),
			terminalErrorClass: {
				kind: 'provider' as const,
				category: 'provider.transient',
			},
		};
		const terminal = {
			eventId: buildBackgroundCompletionEventId({
				correlationId,
				jobId,
				status: 'error',
				resultDigest: result.digest,
			}),
			recordedAt: Date.parse(FIXED_NOW),
			status: 'error' as const,
			result,
		};
		expect(
			await claimTerminalResult(dir, correlationId, terminal),
		).not.toBeNull();
		expect(
			findByCorrelationId(dir, correlationId)?.terminalResult?.result,
		).toMatchObject({
			terminalErrorClass: result.terminalErrorClass,
		});

		const compaction = await compactBackgroundDelegations(dir, { force: true });
		expect(compaction.status).not.toBe('skipped');
		expect(
			findByCorrelationId(dir, correlationId)?.terminalResult,
		).toMatchObject({
			eventId: terminal.eventId,
			result: { terminalErrorClass: result.terminalErrorClass },
		});
	} finally {
		restoreClock();
		cleanup();
	}
});
