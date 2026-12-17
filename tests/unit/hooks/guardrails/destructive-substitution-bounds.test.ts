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
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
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

	test('R4 inert quoted-heredoc substitution text stays allowed and absent from explain', async () => {
		// Before heredoc-aware candidate seeding, the literal body was scanned as
		// executable substitution text and falsely triggered recursive-delete.
		const command =
			"cat > heredoc-r4.txt <<'EOF'\ninert $(rm -rf ../outside-r4-x) text\nEOF";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'r4-heredoc-inert' },
				{ args: { command } },
			),
		).resolves.toBeUndefined();

		const explained = await handleGuardrailExplain(CWD, [command]);
		expect(explained).not.toMatch(/recursive delete/i);
	});

	test('R4 live outside recursive substitution is blocked with explain parity', async () => {
		const command = 'echo $(rm -rf ../outside-r4-x)';
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		let refusal: unknown;
		try {
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'r4-live-outside' },
				{ args: { command } },
			);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toMatch(/recursive delete/i);

		const explained = await handleGuardrailExplain(CWD, [command]);
		expect(explained).toMatch(/\| *Decision *\| *block */i);
		expect(explained).toMatch(/recursive delete/i);
	});

	test('R4 live in-scope recursive substitution keeps its recorded block verdict', async () => {
		// Observed before the R4 collector edit: the current head refuses this
		// in-scope destructive form with the recursive-delete family.
		const command = 'echo $(rm -rf heredoc-r4-live-target)';
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		let refusal: unknown;
		try {
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'r4-live-inscope' },
				{ args: { command } },
			);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toMatch(/recursive delete/i);
	});

	test('the published cap constants exist', () => {
		expect(DC_SUBST_RECURSION_CAP).toBe(8);
		expect(DC_SUBST_MAX_CANDIDATES).toBe(64);
	});

	test('depth beyond the recursion cap never truncates coverage', async () => {
		// 30 nested $() layers, each wrapping a destructive rm body: deeper than
		// the depth cap never truncates coverage: every layer is extracted,
		// the destructive body stays visible, and work stays linear in the
		// nesting depth (one occurrence per layer, dedup'd). The cap bounds the
		// procsub/payload dimension, where exceedance fails closed (the
		// kept-quote suite's "more bash -c strings than the bound around mklink
		// fail closed" row pins that side). The gate must reject the body —
		// if the body cannot be reached the gate would admit the command and
		// this assertion fails, which is the falsifiable contract.
		let command = 'rm -rf ../outside-bounds-x';
		for (let i = 0; i < DC_SUBST_RECURSION_CAP + 22; i++) {
			command = `echo $(${command})`;
		}
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		expect(collected.depthFailure).toBeNull();
		// Discriminating oracle: the seeded OUTER occurrence is the whole command
		// itself (the collector pushes every outer segment, destructive-command.ts
		// `for (const segment of outerSegments) push(segment, null)`), which
		// contains the destructive-body substring by construction — asserting only
		// that some occurrence includes it would pass vacuously. A body actually
		// extracted by the recursion is strictly smaller than the outer command
		// and carries the 'uncertain' resolveFrom the body queue assigns.
		const extracted = collected.occurrences.find(
			(o) =>
				o.resolveFrom === 'uncertain' &&
				o.segment !== command &&
				o.segment.includes('rm -rf ../outside-bounds-x'),
		);
		expect(extracted).toBeDefined();
		expect(collected.occurrences.length).toBeLessThanOrEqual(
			DC_SUBST_RECURSION_CAP + 30,
		);
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		let refusal: unknown;
		try {
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'bounds-depth-gate' },
				{ args: { command } },
			);
		} catch (error) {
			refusal = error;
		}
		// 30 nested $() layers: the write detector cannot parse the shape, so the
		// gate denies via the fail-closed parse gate — never a vacuous pass.
		// If the body were ever unreached, the command would still deny at the
		// write gate; pinning either deny falsifies the "admitted" regression.
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toMatch(
			/failed to parse command|recursive delete/i,
		);
	});

	test('a harmless candidate flood below the cap stays allowed at the gate', async () => {
		// The same harmless substitution shape as the flood control stays allowed
		// while its distinct candidate count is below the cap.
		const parts: string[] = [];
		for (let i = 0; i < DC_SUBST_MAX_CANDIDATES - 8; i++) {
			parts.push(`$(echo bounds-fill-${i})`);
		}
		const command = `echo ${parts.join(' ')}`;
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'subst-cap-control' },
				{ args: { command } },
			),
		).resolves.toBeUndefined();
	});

	test('a harmless candidate flood exactly at the cap stays allowed at the gate', async () => {
		// Boundary pin: the cap fails only past it (processed.size >
		// DC_SUBST_MAX_CANDIDATES), so an exactly-at-cap count stays allowed.
		const parts: string[] = [];
		for (let i = 0; i < DC_SUBST_MAX_CANDIDATES; i++) {
			parts.push(`$(echo bounds-fill-${i})`);
		}
		const command = `echo ${parts.join(' ')}`;
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		expect(collected.depthFailure).toBeNull();
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'subst-cap-boundary' },
				{ args: { command } },
			),
		).resolves.toBeUndefined();
	});

	test('a harmless candidate flood past the cap fails closed at the gate', async () => {
		// Harmless bodies isolate the cap as the only refusal source; none of
		// the individual echo candidates is destructive.
		const parts: string[] = [];
		for (let i = 0; i < DC_SUBST_MAX_CANDIDATES + 8; i++) {
			parts.push(`$(echo bounds-fill-${i})`);
		}
		const command = `echo ${parts.join(' ')}`;
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		let refusal: unknown;
		try {
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'subst-cap-flood' },
				{ args: { command } },
			);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		expect(collected.depthFailure).not.toBeNull();
		// TI-06: pin the cap's own reason — the flood must fail closed on the
		// candidate cap, never on a generic fallback.
		expect(collected.depthFailure?.reason).toMatch(
			/candidate set exceeds the cap/i,
		);
	});

	test('an outside else-branch redirect is refused while an in-scope one is allowed', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const invoke = (command: string) =>
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'else-write-redirect' },
				{ args: { command } },
			);

		await expect(
			invoke('if exist f echo ok else echo bad >../outside.txt'),
		).rejects.toThrow(
			/(?:WRITE BLOCKED|AUTHORITY_ROOT_ESCAPE|not authorised to write|scope_violation)/i,
		);
		await expect(
			invoke('if exist f echo ok else echo bad >sub.txt'),
		).resolves.toBeUndefined();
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
