/**
 * The dispatch's own knowledge trace id is recorded EXPLICITLY on the
 * background delegation record (PR #4062 review D01b). Production ordering:
 * the injector runs in tool.execute.before and mutates output.args.prompt;
 * the delegation record is written later in tool.execute.after from args that
 * may not carry the injected prompt at all. The trace id must therefore travel
 * from the injector to the record by call id, never via the prompt text.
 *
 * This drives the REAL injector then the REAL gate toolAfter (real record
 * store), with an after-hook args snapshot that has NO prompt.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { findByCorrelationId } from '../../../src/background/pending-delegations.js';
import type { PluginConfig } from '../../../src/config';
import {
	getDispatchTraceForCorrelation,
	injectDelegateDirectivesBefore,
} from '../../../src/hooks/delegate-directive-injection.js';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { parseDelegateDirectiveTraceId } from '../../../src/hooks/knowledge-injector.js';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { installKnowledgeReceiptAuthorityStub } from '../../helpers/knowledge-receipt-authority.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	makeConfig,
	makeEntry,
} from './delegate-directive-injection.fixtures.js';

describe('injector -> background record trace wiring', () => {
	let restoreAuthority = () => {};
	let original: typeof import('../../../src/hooks/knowledge-injector.js')._internals.searchKnowledge;
	let originalEvent: typeof import('../../../src/hooks/knowledge-injector.js')._internals.recordKnowledgeEvent;

	beforeEach(async () => {
		const ki = await import('../../../src/hooks/knowledge-injector.js');
		restoreAuthority = installKnowledgeReceiptAuthorityStub(ki._internals);
		original = ki._internals.searchKnowledge;
		originalEvent = ki._internals.recordKnowledgeEvent;
		ki._internals.recordKnowledgeEvent = mock(async () => {});
		ki._internals.searchKnowledge = mock(async () => ({
			results: [makeEntry({ id: 'k-1', directive_priority: 'high' })],
			trace_id: 'trace-from-injector',
		}));
	});

	afterEach(async () => {
		const ki = await import('../../../src/hooks/knowledge-injector.js');
		ki._internals.searchKnowledge = original;
		ki._internals.recordKnowledgeEvent = originalEvent;
		restoreAuthority();
		resetSwarmState();
		mock.restore();
	});

	it('record carries the injector trace even when the after-hook args have no prompt', async () => {
		const { dir, cleanup } = createSafeTestDir('swarm-trace-wiring-');
		try {
			const session = ensureAgentSession('parent', 'architect', dir);
			session.currentTaskId = '7.1';
			const callID = 'call-trace-wiring';
			const args: Record<string, unknown> = {
				subagent_type: 'coder',
				prompt: 'Do the thing',
				background: true,
				task_id: '7.1',
			};

			const injected = await injectDelegateDirectivesBefore(
				dir,
				{ tool: 'Task', callID, agent: 'architect', sessionID: 'parent', args },
				makeConfig(),
			);
			expect(injected).toBeGreaterThan(0);
			expect(parseDelegateDirectiveTraceId(String(args.prompt))).toBe(
				'trace-from-injector',
			);

			const hook = createDelegationGateHook(
				{
					max_iterations: 5,
					qa_retry_limit: 3,
					inject_phase_reminders: true,
					hooks: { delegation_gate: true, background_subagents: true },
				} as PluginConfig,
				dir,
			);
			// Host after-hook args: the dispatch args WITHOUT the injected prompt.
			await hook.toolAfter(
				{
					tool: 'Task',
					sessionID: 'parent',
					callID,
					args: { subagent_type: 'coder', background: true, task_id: '7.1' },
				},
				{
					state: 'running',
					output:
						'<task id="child-session" state="running">Background task started</task>',
					metadata: { background: true, jobId: 'child-job' },
				},
			);

			const record = findByCorrelationId(dir, 'child-session');
			expect(record).not.toBeNull();
			expect(record?.prompt).toBeUndefined();
			// No stored field: the trace is bound in memory by child correlation id.
			expect(getDispatchTraceForCorrelation('child-session')).toBe(
				'trace-from-injector',
			);
		} finally {
			cleanup();
		}
	});
});
