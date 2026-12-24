import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let dir = '';
beforeEach(() => {
	dir = canonicalMkdtemp('settled-late-terminal-4233-');
});
afterEach(() => {
	removeTreeWithRetry(dir);
});

interface Wf {
	retryCount: number;
	retryProvenance?: Array<{ count: number; transitionId: string | null }>;
}

function wf(): Wf {
	return JSON.parse(
		fs.readFileSync(path.join(dir, '.swarm', 'evidence', '1.1.json'), 'utf8'),
	).workflow;
}

const t = (event: Record<string, unknown>) =>
	transitionTaskWorkflowEvidence(dir, '1.1', event as never);

// AC5: a recovered settlement and a late child failure can name the same
// coder call through different transition IDs. The late failure must not
// charge it again; a genuinely new call still charges, and exact replay is
// idempotent.
describe('#4233 settled coder round late-terminal accounting', () => {
	test('late failure for a settled call is neutral; a new call charges once', async () => {
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-recovered',
		});
		await t({
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-recovered',
		});
		expect(wf().retryCount).toBe(1);

		const lateFailure = {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'background-coder:late-child',
			context: { settlesCoderDispatchId: 'coder:call-recovered' },
		};
		await t(lateFailure);
		expect(wf().retryCount).toBe(1);
		expect(wf().retryProvenance?.map((entry) => entry.count)).toEqual([1]);

		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-next',
		});
		const nextFailure = {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'background-coder:next-child',
			context: { settlesCoderDispatchId: 'coder:call-next' },
		};
		await t(nextFailure);
		expect(wf().retryCount).toBe(2);
		await t(nextFailure);
		expect(wf().retryCount).toBe(2);
		expect(wf().retryProvenance?.map((entry) => entry.count)).toEqual([1, 2]);
	});
});
