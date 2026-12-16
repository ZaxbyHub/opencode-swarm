/**
 * Four-cell verdict harness for the destructive/shell-write gate (PR #4160).
 *
 * Every command is judged by:
 * - the live gate (`createGuardrailsHooks(...).toolBefore`, bash tool) in an
 *   architect session;
 * - the live gate in a coder session with an active scope binding on `src/`;
 * - `/swarm guardrail explain` without a scope;
 * - `/swarm guardrail explain --scope <workspace>/src`.
 *
 * One temp workspace (with a `src/` directory) is shared by a test file; each
 * gate call uses fresh session and call identifiers and resets swarm state.
 *
 * Every coder cell also starts from an empty durable store: after the call the
 * workspace's `.swarm/` is removed. Without that, the shared workspace hosts
 * one more scope binding per coder cell. `installActiveScopeBinding` writes
 * each one as a legacy `binding-*.json` file. Once the first imported row is
 * retired, the scope store archives and re-writes every such file on each
 * read, so `.swarm/scopes` grows quadratically. Past 10,000 entries (about 80
 * coder cells) the gate answers SCOPE_BINDING_STORE_UNREADABLE instead of a
 * verdict. The workspace path itself is kept, because several files compare
 * a coder message against the coder message of a bare command.
 */
import { existsSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import type { GuardrailsConfig } from '../../src/config/schema';
import { closeProjectDb } from '../../src/db/project-db';
import { createGuardrailsHooks } from '../../src/hooks/guardrails';
import { flushScopeBindingMaintenance } from '../../src/scope/scope-persistence';
import { handleGuardrailExplain } from '../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../src/state';
import { installActiveScopeBinding } from './active-scope-binding';
import { canonicalMkdtemp, removeTreeWithRetry } from './tmpdir';

/** A gate refusal message, or null when the gate allowed the command. */
export type GateMessage = string | null;

/** The explain decision and its full text. */
export interface ExplainVerdict {
	decision: 'block' | 'allow' | 'unknown';
	text: string;
}

/** The four verdicts for one command. */
export interface GateMatrixRow {
	architect: GateMessage;
	coder: GateMessage;
	explain: ExplainVerdict;
	explainScoped: ExplainVerdict;
}

function gateConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 100_000,
		max_duration_minutes: 300,
		idle_timeout_minutes: 600,
		max_repetitions: 100_000,
		max_consecutive_errors: 100_000,
		warning_threshold: 0.99,
		profiles: undefined,
		block_destructive_commands: true,
	};
}

/**
 * A scope-store refusal (`SCOPE_BINDING_…:`) is a fixture failure, not a
 * verdict: two cells failing the same way would otherwise pass a parity
 * assertion. Throws for one; returns every other message unchanged.
 */
export function requireGateVerdict(
	role: 'architect' | 'coder',
	message: GateMessage,
): GateMessage {
	if (message !== null && /^SCOPE_BINDING_[A-Z_]+:/.test(message)) {
		throw new Error(`fixture: the ${role} cell got no verdict: ${message}`);
	}
	return message;
}

export interface DestructiveGateMatrix {
	workspace: string;
	gate(command: string, role: 'architect' | 'coder'): Promise<GateMessage>;
	explain(command: string, scoped: boolean): Promise<ExplainVerdict>;
	run(command: string): Promise<GateMatrixRow>;
	dispose(): void;
}

export function createDestructiveGateMatrix(
	prefix: string,
): DestructiveGateMatrix {
	const workspace = canonicalMkdtemp(prefix);
	mkdirSync(path.join(workspace, 'src'), { recursive: true });
	let counter = 0;

	/** Drop the durable store a coder cell wrote (see the file header). */
	async function resetDurableStore(): Promise<void> {
		await flushScopeBindingMaintenance(workspace);
		closeProjectDb(workspace);
		const swarmDir = path.join(workspace, '.swarm');
		removeTreeWithRetry(swarmDir);
		if (existsSync(swarmDir)) {
			throw new Error(`fixture: ${swarmDir} survived the coder-cell reset`);
		}
	}

	async function gate(
		command: string,
		role: 'architect' | 'coder',
	): Promise<GateMessage> {
		const message = await gateOnce(command, role);
		if (role === 'coder') await resetDurableStore();
		return requireGateVerdict(role, message);
	}

	async function gateOnce(
		command: string,
		role: 'architect' | 'coder',
	): Promise<GateMessage> {
		counter += 1;
		const sessionID = `${prefix}${role}-${counter}`;
		const callID = `${prefix}call-${counter}`;
		resetSwarmState();
		try {
			if (role === 'architect') {
				startAgentSession(sessionID, 'architect', workspace);
			} else {
				startAgentSession(sessionID, 'coder');
				installActiveScopeBinding({
					directory: workspace,
					childSessionId: sessionID,
					taskId: '1.1',
					files: ['src/'],
					dispatchCallId: callID,
				});
			}
			const hooks = createGuardrailsHooks(workspace, undefined, gateConfig());
			await hooks.toolBefore(
				{ tool: 'bash', sessionID, callID },
				{ args: { command } },
			);
			return null;
		} catch (error) {
			return (error as Error).message;
		} finally {
			resetSwarmState();
		}
	}

	async function explain(
		command: string,
		scoped: boolean,
	): Promise<ExplainVerdict> {
		resetSwarmState();
		const text = await handleGuardrailExplain(
			workspace,
			scoped ? ['--scope', path.join(workspace, 'src'), command] : [command],
		);
		const decision = /\| *Decision *\| *(block|allow) *\|/i
			.exec(text)?.[1]
			?.toLowerCase();
		return {
			decision:
				decision === 'block' || decision === 'allow' ? decision : 'unknown',
			text,
		};
	}

	async function run(command: string): Promise<GateMatrixRow> {
		return {
			architect: await gate(command, 'architect'),
			coder: await gate(command, 'coder'),
			explain: await explain(command, false),
			explainScoped: await explain(command, true),
		};
	}

	return {
		workspace,
		gate,
		explain,
		run,
		dispose: () => removeTreeWithRetry(workspace),
	};
}
