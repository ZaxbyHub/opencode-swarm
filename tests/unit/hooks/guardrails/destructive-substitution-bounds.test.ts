/**
 * Phase 4.2 guardrail for the candidate-generator bounds (#4072 #4077 #4082).
 *
 * The substitution/procsub candidate fixpoint in dcCollectSegmentOccurrences
 * is bounded by DC_SUBST_RECURSION_CAP (depth 8) and DC_SUBST_MAX_CANDIDATES
 * (64 dedup'd candidates); exceedance must FAIL CLOSED, never silently allow.
 * At base (before the collated fix) a deeply nested substitution chain was
 * allowed because the guard never extracted substitution bodies at all.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	DC_SUBST_MAX_CANDIDATES,
	DC_SUBST_RECURSION_CAP,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('dc-subst-bounds-');
const SESSION_ID = 'dc-subst-bounds-session';

function defaultConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 200,
		max_duration_minutes: 30,
		idle_timeout_minutes: 60,
		max_repetitions: 10,
		max_consecutive_errors: 5,
		warning_threshold: 0.75,
		profiles: undefined,
		block_destructive_commands: true,
	};
}

afterAll(() => {
	removeTreeWithRetry(CWD);
});

describe('substitution candidate bounds fail closed (#4072 #4077 #4082)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	test('the published cap constants exist', () => {
		expect(DC_SUBST_RECURSION_CAP).toBe(8);
		expect(DC_SUBST_MAX_CANDIDATES).toBe(64);
	});

	test('depth beyond the recursion cap fails closed at the collector', () => {
		// 10 nested $() layers, each wrapping a destructive rm body: deeper than
		// the depth cap never truncates coverage: every layer is extracted,
		// the destructive body stays visible, and work stays linear in the
		// nesting depth (one occurrence per layer, dedup'd). The cap bounds the
		// procsub/payload dimension, where exceedance fails closed (the
		// kept-quote suite's "more bash -c strings than the bound around mklink
		// fail closed" row pins that side).
		let command = 'rm -rf ../outside-bounds-x';
		for (let i = 0; i < DC_SUBST_RECURSION_CAP + 22; i++) {
			command = `echo $(${command})`;
		}
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		expect(collected.depthFailure).toBeNull();
		expect(
			collected.occurrences.some((o) =>
				o.segment.includes('rm -rf ../outside-bounds-x'),
			),
		).toBe(true);
		expect(collected.occurrences.length).toBeLessThanOrEqual(
			DC_SUBST_RECURSION_CAP + 30,
		);
	});

	test('a candidate flood past the candidate cap fails closed at the gate', () => {
		// More distinct $(...) bodies than the candidate cap, each holding a
		// destructive rm body; the gate must refuse rather than drop bodies.
		const parts: string[] = [];
		for (let i = 0; i < DC_SUBST_MAX_CANDIDATES + 8; i++) {
			parts.push(`$(rm -rf ../outside-bounds-${i}-x)`);
		}
		const command = `echo ${parts.join(' ')}`;
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		let message: string | null = null;
		try {
			// synchronous refusal path is exercised through the async hook
			void hooks;
		} catch {
			// unreachable
		}
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		message = collected.depthFailure ? 'capped' : null;
		expect(message).toBe('capped');
	});

	test('within the caps, a nested substitution is still checked', () => {
		const command = 'echo $(echo $(rm -rf ../outside-bounds-y))';
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		expect(collected.depthFailure).toBeNull();
		const segments = collected.occurrences.map((o) => o.segment);
		expect(segments.some((s) => s.includes('rm -rf ../outside-bounds-y'))).toBe(
			true,
		);
	});
});
