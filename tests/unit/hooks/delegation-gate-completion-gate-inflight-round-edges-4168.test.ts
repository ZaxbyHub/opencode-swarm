/**
 * #4168 mutation-survivor pins for the in-flight gate-round exemption:
 * prefixed ledger agent names. Sibling of delegation-gate-completion-gate-
 * inflight-round-4168.test.ts (kept separate to stay under the file cap).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { canRunWhileTaskAwaitsCompletion } from '../../../src/hooks/delegation-gate';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';
import { seedDelegationRecord } from './_inflight-round-4168-helpers';

let directory: string;

beforeEach(() => {
	directory = canonicalMkdtemp('completion-inflight-edges-4168-');
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
});

afterEach(() => {
	closeAllProjectDbs();
	fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

function decide(tool: string, opts: { sessionID?: string } = {}): boolean {
	return canRunWhileTaskAwaitsCompletion({
		directory,
		normalizedTool: tool,
		args: {},
		awaitingTaskId: '1.1',
		requestedTaskId: null,
		...(opts.sessionID !== undefined ? { sessionID: opts.sessionID } : {}),
	});
}

describe('in-flight gate-round exemption edges (#4168)', () => {
	test('a swarm-prefixed normalizedAgent still resolves to its gate role', () => {
		seedDelegationRecord(directory, {
			correlationId: 'pfx-1',
			subagentSessionId: 'ses-pfx',
			normalizedAgent: 'astra_test_engineer',
			swarmPrefixedAgent: 'astra_test_engineer',
			planTaskId: '1.1',
			status: 'running',
		});
		expect(decide('shell', { sessionID: 'ses-pfx' })).toBe(true);
	});

	test('a prefixed non-gate agent (coder) stays blocked', () => {
		seedDelegationRecord(directory, {
			correlationId: 'pfx-2',
			subagentSessionId: 'ses-pfx-coder',
			normalizedAgent: 'astra_coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: '1.1',
			status: 'running',
		});
		expect(decide('shell', { sessionID: 'ses-pfx-coder' })).toBe(false);
	});
});
