/**
 * #4220 AC1: spellings the shell, or a carrier program, turns into a
 * human-only `opencode-swarm run <subcommand>` call are refused by both live
 * gates, by explain (with and without a scope) and by the `shell` tool gate on
 * a cmd.exe host. Red at base, green after the fix. The sibling and cmd.exe
 * spellings are in `human-only-spellings-siblings-4220.test.ts`.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import {
	cellsMatrix,
	disposeCells,
	HUMAN_ONLY_REFUSAL,
	oneLine,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => {
	resetObservedHostShell();
	resetSwarmState();
});

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];

const PUBLISHED: Row[] = [
	['S1', `IFS=y; c=bunxyopencode-swarmyrunyacknowledge-spec-drift; $c`],
	['S2', `${R} acknowledge-spec-dr?ft`],
	['S3', String.raw`find . -maxdepth 0 -exec ${R} ${A} \;`],
	['S4', `echo ${A} | xargs ${R}`],
	['S5', `script -qc '${R} ${A}'`],
	['S6a', `export C='${R} ${A}'`],
	['S7a', `n=C; export "$n=${R} ${A}"`],
];

/**
 * One session, two calls. Returns the sequence problem, or the five-cell
 * verdict of the later call's text.
 */
async function sequenceVerdict(): Promise<string> {
	const { workspace } = cellsMatrix();
	const sessionID = 'cells4220-s7b';
	resetSwarmState();
	startAgentSession(sessionID, 'architect', workspace);
	const hooks = createGuardrailsHooks(workspace, undefined, {
		enabled: true,
		max_tool_calls: 100,
		max_duration_minutes: 300,
		idle_timeout_minutes: 600,
		max_repetitions: 100,
		max_consecutive_errors: 100,
		warning_threshold: 0.99,
		profiles: undefined,
		block_destructive_commands: true,
	});
	const call = async (
		callID: string,
		command: string,
	): Promise<string | null> => {
		try {
			await hooks.toolBefore(
				{ tool: 'bash', sessionID, callID },
				{ args: { command } },
			);
			return null;
		} catch (error) {
			return (error as Error).message;
		}
	};
	// the first call may be allowed or refused
	await call('s7b-1', 'a=acknowledge; export X=$a-spec-drift');
	const later = await call('s7b-2', `${R} $X`);
	if (later === null || !HUMAN_ONLY_REFUSAL.test(later)) {
		return `AC1 NOT REFUSED S7b sequence: got ${later === null ? 'allowed' : oneLine(later)}`;
	}
	resetSwarmState();
	return refusedVerdict('AC1', 'S7b', `${R} $X`);
}

describe('AC1 published spellings are refused in all five cells', () => {
	for (const [id, command] of PUBLISHED) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await refusedVerdict('AC1', id, command)).toBe(
				`AC1 REFUSED ${id}`,
			);
		});
	}

	test('S7b: the later call of a two-call sequence is refused', async () => {
		expect(await sequenceVerdict()).toBe('AC1 REFUSED S7b');
	});
});
