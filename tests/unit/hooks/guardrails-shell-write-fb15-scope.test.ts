/**
 * FB-15 declared-scope coverage for shell writes (PR #4160 re-gate).
 *
 * Split out of the over-cap `guardrails-shell-write.test.ts` per the FR-006
 * ratchet (that file must not grow; 1064 lines at the reviewed head). The
 * row below is the discriminating declared-scope assertion the Stage B
 * review required: the symlink-containment arm stays quiet (target in cwd),
 * and the link path at the workspace root — outside the declared scope —
 * must be rejected by the scope layer specifically.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import type { GuardrailsConfig } from '../../../src/config/schema';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { resetSwarmState, startAgentSession } from '../../../src/state';
import { installActiveScopeBinding } from '../../helpers/active-scope-binding';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const TEST_DIR = canonicalMkdtemp('guardrails-shell-write-fb15-');
const OUTSIDE_DENIAL = /AUTHORITY_ROOT_ESCAPE|SCOPE_VIOLATION/;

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

function makeBashInput(sessionID: string, callID: string) {
	return { tool: 'bash' as const, sessionID, callID };
}

function makeOutput(command: string) {
	return { args: { command } };
}

function coderSession(id: string): void {
	startAgentSession(id, 'coder');
}

function setDeclaredScope(sessionId: string, scope: string[]): void {
	if (scope.length === 0) return;
	installActiveScopeBinding({
		directory: TEST_DIR,
		childSessionId: sessionId,
		taskId: '1.1',
		files: scope,
		dispatchCallId: 'call-1',
	});
}

describe('guardrails shell write scope enforcement (FB-15 sibling)', () => {
	afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));

	beforeEach(() => {
		resetSwarmState();
	});

	it('blocks an outside link path under a declared scope', async () => {
		const hooks = createGuardrailsHooks(TEST_DIR, undefined, defaultConfig());
		coderSession('fb15s');
		setDeclaredScope('fb15s', ['src/']);

		// The target itself is in cwd, so the symlink-containment arm stays
		// quiet; the link path at the workspace root is outside src/ and must
		// be rejected by the scope layer (FB-15).
		await expect(
			hooks.toolBefore(
				makeBashInput('fb15s', 'fb15s-1'),
				makeOutput('ln -s target.txt link.txt'),
			),
		).rejects.toThrow(OUTSIDE_DENIAL);
	});
});
