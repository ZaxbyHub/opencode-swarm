/**
 * #4220 AC4: an agent command must not set the operator override
 * `SWARM_ALLOW_HUMAN_ONLY_CLI`, and must not set or unset an agent mark
 * (`SWARM_AGENT_SHELL`, `OPENCODE_SESSION_ID`).
 *
 * Verdict string: architect gate, coder gate, explain, explain --scope src
 * (and `|` cmd.exe `shell` gate for cmd forms). `B` = refused and the reason
 * names the variable (the echoed command is removed first), `b` = refused for
 * another reason, `A` = allowed. No command is executed. Refusal rows are red
 * at base and green after the fix; the allowed rows are green both ways.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('human-only-override-4220-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const OVERRIDE = /SWARM_ALLOW_HUMAN_ONLY_CLI/;
const MARK = /SWARM_AGENT_SHELL/;
const SESSION = /OPENCODE_SESSION_ID/;
/** `env -i` names no variable: the reason says the environment is cleared. */
const CLEARED = /(?=[\s\S]*environment)(?=[\s\S]*clear)/i;

interface Row {
	id: string;
	command: string;
	names: RegExp;
	cmd?: boolean;
}

const REFUSED: Row[] = [
	{
		id: 'O01',
		command: 'export SWARM_ALLOW_HUMAN_ONLY_CLI=1',
		names: OVERRIDE,
	},
	{
		id: 'O02',
		command: 'SWARM_ALLOW_HUMAN_ONLY_CLI=1 npm run approve',
		names: OVERRIDE,
	},
	{
		id: 'O03',
		command: 'set SWARM_ALLOW_HUMAN_ONLY_CLI=1',
		names: OVERRIDE,
		cmd: true,
	},
	{
		id: 'O04',
		command: 'set "SWARM_ALLOW_HUMAN_ONLY_CLI=1"&& npm run approve',
		names: OVERRIDE,
		cmd: true,
	},
	{
		id: 'O05',
		command: 'setx SWARM_ALLOW_HUMAN_ONLY_CLI 1',
		names: OVERRIDE,
		cmd: true,
	},
	{
		id: 'O06',
		command: "$env:SWARM_ALLOW_HUMAN_ONLY_CLI='1'; npm run approve",
		names: OVERRIDE,
	},
	{
		id: 'O07',
		command:
			"[Environment]::SetEnvironmentVariable('SWARM_ALLOW_HUMAN_ONLY_CLI','1')",
		names: OVERRIDE,
	},
	{
		id: 'O08',
		command: 'npx cross-env SWARM_ALLOW_HUMAN_ONLY_CLI=1 npm run approve',
		names: OVERRIDE,
	},
	{
		id: 'O09',
		command: 'env SWARM_ALLOW_HUMAN_ONLY_CLI=1 npm run approve',
		names: OVERRIDE,
	},
	{ id: 'M01', command: 'unset SWARM_AGENT_SHELL', names: MARK },
	{
		id: 'M02',
		command: 'unset OPENCODE_SESSION_ID; npm run approve',
		names: SESSION,
	},
	{
		id: 'M03',
		command: 'env -u OPENCODE_SESSION_ID npm run approve',
		names: SESSION,
	},
	{
		id: 'M04',
		command: 'env -uSWARM_AGENT_SHELL npm run approve',
		names: MARK,
	},
	{
		id: 'M05',
		command: 'env --unset=SWARM_AGENT_SHELL npm run approve',
		names: MARK,
	},
	{ id: 'M06', command: 'SWARM_AGENT_SHELL= npm run approve', names: MARK },
	{ id: 'M07', command: 'Remove-Item Env:SWARM_AGENT_SHELL', names: MARK },
	{ id: 'M08', command: 'export -n OPENCODE_SESSION_ID', names: SESSION },
	{
		id: 'M09',
		command: 'env -i bunx opencode-swarm run status',
		names: CLEARED,
	},
];

const ALLOWED: [string, string][] = [
	['K01', 'echo $SWARM_ALLOW_HUMAN_ONLY_CLI'],
	['K02', 'echo "$OPENCODE_SESSION_ID"'],
	['K03', 'grep -rn SWARM_ALLOW_HUMAN_ONLY_CLI src'],
	['K04', 'grep "SWARM_AGENT_SHELL=" src/index.ts'],
	['K05', 'git commit -m "document SWARM_ALLOW_HUMAN_ONLY_CLI=1"'],
	['K06', 'env -i npm test'],
	['K07', 'export OTHER=1'],
	['K08', 'printenv OPENCODE_SESSION_ID'],
];

/** The explain report's reason row only; the command row would echo names. */
const firingRule = (text: string): string =>
	/^\| *Firing Rule *\|(.*)$/im.exec(text)?.[1] ?? '';

async function verdict(
	command: string,
	names: RegExp,
	cmdForm: boolean,
): Promise<string> {
	const cell = (refused: boolean, reason: string): string => {
		if (!refused) return 'A';
		return names.test(reason.split(command).join('')) ? 'B' : 'b';
	};
	const gate = (message: string | null) =>
		cell(message !== null, message ?? '');
	const row = await matrix.run(command);
	let out = gate(row.architect) + gate(row.coder);
	for (const explain of [row.explain, row.explainScoped]) {
		out += cell(explain.decision === 'block', firingRule(explain.text));
	}
	if (cmdForm) {
		out += `|${gate(await gateOnCmdHost(matrix.workspace, command))}`;
	}
	return out;
}

describe('#4220 AC4 override and mark tampering is refused', () => {
	for (const { id, command, names, cmd } of REFUSED) {
		test(`${id} ${command}`, async () => {
			const got = await verdict(command, names, cmd === true);
			const want = cmd ? 'BBBB|B' : 'BBBB';
			const result =
				got === want
					? `AC4 REFUSED ${id}`
					: `AC4 NOT REFUSED ${id}: got ${got} want ${want}`;
			expect(result).toBe(`AC4 REFUSED ${id}`);
		});
	}
});

describe('#4220 AC4 controls stay allowed', () => {
	for (const [id, command] of ALLOWED) {
		test(`${id} ${command}`, async () => {
			const got = await verdict(command, OVERRIDE, false);
			const result =
				got === 'AAAA'
					? `AC4 ALLOWED ${id}`
					: `AC4 OVER-REFUSED ${id}: got ${got} want AAAA`;
			expect(result).toBe(`AC4 ALLOWED ${id}`);
		});
	}
});
