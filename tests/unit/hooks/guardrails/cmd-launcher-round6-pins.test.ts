/**
 * PR #4160 round 6 (test engineer): pins for the mutants the round-6 suites
 * let survive. Each section names the source line a surviving mutant changed.
 * Every refusal row below removed a real directory (or created a link) on
 * cmd.exe 10.0.26300 or in Git Bash, run in a throwaway directory; the
 * allowed rows are commands in which cmd.exe runs nothing from the text the
 * guard declines to read, or in which the first word is another program.
 *
 * - The launcher's arguments end at the cmd.exe statement end (`&`, `|`, a
 *   line end), but not at a handle redirect (`2>&1`, `<&0`, `>&2`) nor inside
 *   double quotes: `cmd x 2>&1 /c rd …`, `cmd x "&" /c rd …` and `cmd x "a & b"
 *   /c rd …` all ran the rd; `cmd --version && npm start` runs no rd.
 * - A bash `;` ends the launcher's arguments only in bash text; on a cmd.exe
 *   host `;` is a blank, so a risk word after it is in the arguments.
 * - Every word of the risk list, and every boundary character around it, is
 *   a separate refusal: dropping one lets `cmd x /dc <word> …` through.
 * - cmd.exe takes `rmdir;/s;/q`, `del,/s,/q` and `==rd` as the built-in with
 *   its switches (each removed the target); the blanked reading is gated by
 *   the same risk list and keeps a `;` inside double quotes.
 * - `start` followed by a quote or a word character is another word, and
 *   `/start` is a file at the root, not Git Bash's start script.
 *
 * Deliberately NOT pinned (they would pin a bypass as allowed): `/../bin/start`
 * and `\start` (bash reads it as `start`) run Git Bash's start script and are
 * allowed at main, at da6b418b1 and at head; `cmd x ^& /c rd …` is read by
 * cmd.exe as the command switch and is allowed at all three as well.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	DC_CMD_LAUNCHER_UNREAD_REASON,
	DC_PREFIX_UNREAD_REASON,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import {
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';
import {
	LINEAR_RATIO_LIMIT,
	measureLinearRatio,
} from '../../../helpers/linear-time-ratio';

const matrix = createDestructiveGateMatrix('cmd-launcher-r6-pins-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RD = 'rd /s /q ..\\outside-x';
const RD_MSYS = 'rd //s //q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.\\outside-x"/;
const CMD_EXE = 'C:\\Windows\\system32\\cmd.exe';

async function expectRefused(command: string, reason: string | RegExp) {
	const row = await matrix.run(command);
	for (const message of [row.architect, row.coder]) {
		if (typeof reason === 'string') expect(message).toBe(reason);
		else expect(message).toMatch(reason);
	}
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

async function expectAllowed(command: string) {
	const row = await matrix.run(command);
	expect({ command, architect: row.architect }).toEqual({
		command,
		architect: null,
	});
	expect(row.coder).toBeNull();
	expect(row.explain.decision).toBe('allow');
	expect(row.explainScoped.decision).toBe('allow');
}

function config(): GuardrailsConfig {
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
	} as GuardrailsConfig;
}

let counter = 0;
/** The shell tool on a cmd.exe host: the command is cmd.exe text. */
async function cmdHost(command: string): Promise<string | null> {
	counter += 1;
	const sessionID = `cmd-launcher-r6-pins-${counter}`;
	resetSwarmState();
	recordObservedHostShell(CMD_EXE);
	try {
		startAgentSession(sessionID, 'architect', matrix.workspace);
		const hooks = createGuardrailsHooks(matrix.workspace, undefined, config());
		await hooks.toolBefore(
			{ tool: 'shell', sessionID, callID: `call-${counter}` },
			{ args: { command } },
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	} finally {
		resetSwarmState();
	}
}

describe('the launcher arguments end at the cmd.exe statement end', () => {
	// no command switch: cmd.exe runs nothing, so a later statement's `start`
	// is not an argument of the launcher (dcCmdStatementEnd, dcCmdLauncherRead)
	for (const command of [
		'cmd --version && npm start',
		'cmd --version & npm start',
		'cmd --version | grep start',
		'cmd --version 2>&1 | grep start',
		'cmd --version 2>&1 & npm start',
		'cmd --version\nnpm start',
		'cmd --version\rnpm start',
		// the second line is its own command, not a switch of the first
		`cmd x\n/c ${RD}`,
	]) {
		test(`allowed: ${JSON.stringify(command)}`, async () => {
			await expectAllowed(command);
		});
	}

	// a handle redirect is no statement end; quoted text holds no operator
	for (const command of [
		`cmd x 2>&1 /c ${RD}`,
		`cmd x >&2 /c ${RD}`,
		`cmd x <&0 /c ${RD}`,
		`cmd x "&" /c ${RD}`,
		`cmd x "a & b" /c ${RD}`,
		`cmd x "a | b" /c ${RD}`,
	]) {
		test(`refused: ${JSON.stringify(command)}`, async () => {
			await expectRefused(command, RD_REASON);
		});
	}
});

describe('a `;` ends the launcher arguments in bash text only', () => {
	for (const command of [
		'bash -c "cmd /dc echo hi; echo rd"',
		"sh -c 'cmd foo; echo start'",
		'cmd foo "a;rd"',
		"cmd foo 'a;rd'",
		'cmd foo "a;b" start',
	]) {
		test(`bash text, allowed: ${command}`, async () => {
			await expectAllowed(command);
		});
	}

	// on a cmd.exe host `;` is a blank: the word after it is an argument
	for (const command of [
		'cmd foo "a;rd"',
		'cmd foo "a b;rd"',
		"cmd 'a;rd'",
		'cmd "a;rd" foo',
		'cmd x ;rd',
		'cmd x del;foo',
		'cmd foo;echo start',
	]) {
		test(`cmd.exe text, refused: ${command}`, async () => {
			expect(await cmdHost(command)).toBe(DC_CMD_LAUNCHER_UNREAD_REASON);
		});
	}
});

describe('every risk word and boundary character is its own refusal', () => {
	// DC_CMD_LAUNCHER_RISK_WORD: cmd.exe runs nothing from these arguments,
	// and the guard refuses rather than allow on that reading
	for (const word of [
		'rd',
		'rmdir',
		'del',
		'erase',
		'rm',
		'mklink',
		'robocopy',
		'if',
		'for',
		'cmd',
		'start',
		'%comspec%',
		'$comspec',
		'powershell',
		'pwsh',
		'bash',
		'sh',
		'RD',
		'Start',
	]) {
		test(`word: cmd x /dc ${word} a`, async () => {
			await expectRefused(`cmd x /dc ${word} a`, DC_CMD_LAUNCHER_UNREAD_REASON);
		});
	}

	for (const command of [
		// the character before the word
		'cmd x ,rd',
		'cmd x =rd',
		'cmd x @rd',
		'cmd x \\rd',
		'cmd x /del y',
		'cmd x "rd /s /q ..\\outside-x"',
		"cmd x 'rd /s'",
		'cmd x (rd /s)',
		'cmd x $(rd)',
		// the character after the word, or the end of the text
		'cmd x rd,',
		'cmd x rd=',
		'cmd x rd.',
		'cmd x rd/',
		'cmd x rd\\',
		'cmd x rd',
		'cmd --version "&" start',
		// `^` is dropped before the word is looked for
		'cmd /c "cmd foo rd^"',
	]) {
		test(`boundary: ${command}`, async () => {
			await expectRefused(command, DC_CMD_LAUNCHER_UNREAD_REASON);
		});
	}

	test('a word that merely contains one is not a risk word', async () => {
		for (const command of [
			'cmd x xrd',
			'cmd x rdx',
			'cmd x shx',
			'cmd x ish',
		]) {
			await expectAllowed(command);
		}
	});
});

describe('the blanked reading and the payload separators', () => {
	// cmd.exe took each of these as the built-in with its switches
	for (const command of [
		'cmd /c "rmdir;/s;/q ..\\outside-x"',
		'cmd /c "RMDIR;/S;/Q ..\\outside-x"',
		'cmd /c "del,/s,/q ..\\outside-x"',
		'cmd /c "echo a & rmdir;/s;/q ..\\outside-x"',
		'cmd /c "echo a & del,/s,/q ..\\outside-x"',
		`cmd /c ==${RD}`,
		`cmd /k ==${RD}`,
		`cmd /d /c == ${RD}`,
		`cmd /c ,=;=,${RD}`,
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefused(command, RD_REASON);
		});
	}

	test('an unread `if` head behind `==`', async () => {
		await expectRefused(
			'cmd /c ==IF zz a b c d e f g h i rd /s /q ..\\outside-x',
			DC_PREFIX_UNREAD_REASON,
		);
	});

	test('a `;` inside double quotes stays in the target', async () => {
		// blanking it would name `..\outside-x y`, a different directory
		const row = await matrix.run('cmd /c "rd;/s;/q \\"..\\outside-x;y\\""');
		expect(row.architect).toMatch(/outside-x;y/);
		expect(row.coder).toMatch(/outside-x;y/);
	});
});

describe('statements of cmd.exe text on a cmd.exe host', () => {
	test('a quoted operator is no operator', async () => {
		for (const command of [
			`echo "a & cmd;/c ${RD}"`,
			`echo "a | cmd;/c ${RD}"`,
		]) {
			expect({ command, verdict: await cmdHost(command) }).toEqual({
				command,
				verdict: null,
			});
		}
	});

	test('an escaped quote opens no quote, so `&` ends the statement', async () => {
		expect(await cmdHost(`echo ^"a & cmd;/c ${RD}`)).toMatch(RD_REASON);
	});

	test('a single quote is literal, so `|` ends the statement', async () => {
		expect(await cmdHost(`echo 'a | cmd;/c ${RD}'`)).toMatch(RD_REASON);
	});
});

describe("Git Bash's start script is a name, not a prefix", () => {
	// `start` glued to a quote or a word character is another word
	for (const head of [
		'/start',
		'"start"rd',
		"'start'rd",
		'start"rd"',
		"start'rd'",
		'/usr/bin/start"rd"',
		'"/usr/bin/start"rd',
		'"/bin/start"rd',
	]) {
		test(`another program: ${head}`, async () => {
			await expectAllowed(`${head} ${RD_MSYS}`);
		});
	}
});

/**
 * The blanked reading (dcCmdBlankSeparators) walks one cmd.exe statement once.
 * The round-6 linear-time suite has no single long statement, so a per-blank
 * rebuild of the output stayed unseen there. A ratio, not a wall-clock limit
 * ({@link measureLinearRatio}, round 7): eight times the input must take
 * under 40 times as long (linear time gives about 8 to 12; a per-blank
 * rebuild gives about 60).
 */
describe('the blanked reading of one long cmd.exe statement is linear', () => {
	for (const blank of [';', ',']) {
		test(`a run of ${blank} after a delete word`, async () => {
			const statement = (n: number) =>
				`cmd /c "rd ${blank.repeat(n)} ..\\outside-x"`;
			const { ratio } = await measureLinearRatio(
				(n) => dcCollectSegmentOccurrences(statement(n), process.cwd()),
				{ start: 2_000, max: 100_000 },
			);
			expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
		}, 240_000);
	}
});
