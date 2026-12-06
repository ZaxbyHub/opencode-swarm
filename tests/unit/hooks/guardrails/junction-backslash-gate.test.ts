/**
 * Issue #4072 - a POSIX backslash escape or quote hid a link item type,
 * parameter name, or target from the link-creation check.
 *
 * Bash removes a backslash and quotes from an unquoted word before PowerShell
 * or cmd.exe sees it, and `powershell -Command` joins its arguments and parses
 * them again. So `New-Item -ItemType \Junction`, `-\ItemType Junction`,
 * `"-ItemType Junction"`, and `-Target .\./x` reach PowerShell as `Junction`,
 * `-ItemType`, `-ItemType Junction`, and `../x` (verified through Git Bash
 * with -WhatIf, and a real `.\./x` junction pointed one level up).
 * dcCheckJunctionCreation read the words as written, so the gate allowed them.
 *
 * The targets are parent-relative (`../outside-4065`) so they are outside the
 * working directory on every platform (a drive path is relative on Linux).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCheckJunctionCreation } from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-backslash-gate-');
const SESSION_ID = 'junction-backslash-gate-session';

const OUTSIDE_REASON =
	/^BLOCKED: Junction\/symlink creation targeting path outside working directory: (?:New-Item|mklink) target /;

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

/** Any link-creation block, outside or unverifiable. */
const ANY_LINK_BLOCK = /^BLOCKED: Junction\/symlink creation /;

const REASONS = {
	outside: OUTSIDE_REASON,
	unresolvable:
		/^BLOCKED: Junction\/symlink creation with an unresolvable target: mklink target /,
	unverifiable:
		/^BLOCKED: Junction\/symlink creation could not be verified: a mklink command has /,
};

/**
 * Commands that create a link to ../outside-4065 once bash drops the `\`.
 * `gateOnly`: a `cmd //c` wrapper is unwrapped by the gate, not by
 * dcCheckJunctionCreation (which checks one segment). `anyBlock`: the gate
 * may block with either link reason. `reason`: the expected block reason
 * (default `outside`). `directOnly`: cmd.exe text that bash would split.
 */
const ESCAPED_LINKS: ReadonlyArray<{
	name: string;
	command: string;
	gateOnly?: boolean;
	directOnly?: boolean;
	anyBlock?: boolean;
	reason?: keyof typeof REASONS;
}> = [
	{
		name: 'item type \\Junction in an unquoted -Command',
		command:
			'powershell -Command New-Item -ItemType \\Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'item type Junc\\tion in an unquoted -Command',
		command:
			'powershell -Command New-Item -ItemType Junc\\tion -Path l -Target ../outside-4065',
	},
	{
		name: 'bare item type \\Junction',
		command: 'New-Item -ItemType \\Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'the -Type alias with \\Junction',
		command: 'New-Item -Type \\Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'the colon form -ItemType:\\Junction',
		command: 'New-Item -ItemType:\\Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'parameter name -\\ItemType',
		command: 'New-Item -\\ItemType Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'parameter name \\-ItemType',
		command: 'New-Item \\-ItemType Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'parameter name -T\\ype',
		command: 'New-Item -T\\ype Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'parameter name -I\\temType',
		command: 'New-Item -I\\temType Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'a double-quoted parameter name "-ItemType" in -Command',
		command:
			'powershell -Command New-Item "-ItemType" Junction -Path l -Target ../outside-4065',
	},
	{
		name: "a single-quoted parameter name '-ItemType' in -Command",
		command:
			"powershell -Command New-Item '-ItemType' Junction -Path l -Target ../outside-4065",
	},
	{
		name: 'a quoted name and value "-ItemType Junction" in -Command',
		command:
			'powershell -Command New-Item "-ItemType Junction" -Path l -Target ../outside-4065',
	},
	{
		name: 'a quote pair inside the parameter name -I"tem"Type',
		command:
			'powershell -Command New-Item -I"tem"Type Junction -Path l -Target ../outside-4065',
	},
	{
		name: 'New-Item target .\\./outside-4065',
		command: 'New-Item -ItemType Junction -Path l -Target .\\./outside-4065',
	},
	{
		name: 'mklink target .\\./outside-4065',
		command: 'mklink /J lnk .\\./outside-4065',
	},
	// A backslash-newline is a line continuation: bash removes both.
	{
		name: 'a line continuation inside -Target',
		command:
			'powershell -Command New-Item -ItemType Junction -Path l -Tar\\\nget ../outside-4065',
	},
	// Git Bash (igncr off) ends the command at the LF of `\<CR><LF>`; the gate
	// splits there and blocks the link without a target. The arm itself reads
	// it as a continuation, which can only add a block.
	{
		name: 'a CRLF line continuation inside -Target',
		command:
			'powershell -Command New-Item -ItemType Junction -Path l -Tar\\\r\nget ../outside-4065',
		anyBlock: true,
	},
	{
		name: 'a line continuation inside the item type',
		command:
			'powershell -Command New-Item -ItemType Junc\\\ntion -Path l -Target ../outside-4065',
	},
	// cmd.exe reads the mklink switch anywhere among the arguments.
	{
		name: 'mklink switch /\\J through cmd //c',
		command: 'cmd //c mklink /\\J lnk ../outside-4065',
		gateOnly: true,
	},
	{ name: 'mklink switch /\\J', command: 'mklink /\\J lnk ../outside-4065' },
	{ name: 'mklink switch /"J"', command: 'mklink /"J" lnk ../outside-4065' },
	{ name: 'mklink switch "/J"', command: 'mklink "/J" lnk ../outside-4065' },
	{
		name: 'mklink switch /\\D through cmd //c',
		command: 'cmd //c mklink /\\D lnk ../outside-4065',
		gateOnly: true,
	},
	{ name: 'mklink switch /\\D', command: 'mklink /\\D lnk ../outside-4065' },
	{ name: 'mklink verb mk"li"nk', command: 'mk"li"nk /J lnk ../outside-4065' },
	{ name: 'mklink switch last', command: 'mklink lnk ../outside-4065 /J' },
	{
		name: 'mklink switch in the middle',
		command: 'mklink lnk /J ../outside-4065',
	},
	{
		name: 'mklink with two switches',
		command: 'mklink /D /J lnk ../outside-4065',
	},
	// cmd.exe removes a caret escape: `^..` and `.^.` reach it as `..`.
	{
		name: 'mklink caret target ^../outside-4065 through cmd //c',
		command: 'cmd //c mklink /J lnk ^../outside-4065',
		gateOnly: true,
	},
	{
		name: 'mklink caret target .^./',
		command: 'mklink /J lnk .^./outside-4065',
	},
	{
		name: "mklink caret target in bash single quotes '^../'",
		command: "mklink /J lnk '^../outside-4065'",
	},
	{
		name: 'New-Item caret target through cmd //c powershell',
		command:
			'cmd //c powershell -Command New-Item -ItemType Junction -Path l -Target ^../outside-4065',
		gateOnly: true,
	},
	{
		name: 'New-Item caret target .^./',
		command: 'New-Item -ItemType Junction -Path l -Target .^./outside-4065',
	},
	// cmd.exe's own argument grammar (verified with real junctions): unquoted
	// `, ; =` split arguments, and a switch may be glued after a word.
	{
		name: 'mklink commas through cmd //c',
		command: 'cmd //c mklink /J,lnk,..\\outside-4065',
		gateOnly: true,
	},
	// Bash ends a command at an unquoted `;`, so the gate rows quote it.
	{
		name: 'mklink semicolon',
		command: 'mklink /J lnk;..\\outside-4065',
		directOnly: true,
	},
	{
		name: 'mklink semicolon through quoted cmd //c',
		command: 'cmd //c "mklink /J lnk;..\\outside-4065"',
		gateOnly: true,
	},
	{ name: 'mklink equals signs', command: 'mklink /J=lnk=..\\outside-4065' },
	{
		name: 'mklink /J;',
		command: 'mklink /J;lnk ..\\outside-4065',
		directOnly: true,
	},
	{
		name: 'mklink /J; through quoted cmd //c',
		command: 'cmd //c "mklink /J;lnk ..\\outside-4065"',
		gateOnly: true,
	},
	{ name: 'mklink lnk/J', command: 'mklink lnk/J ..\\outside-4065' },
	{ name: 'mklink lnk/j', command: 'mklink lnk/j ..\\outside-4065' },
	{ name: 'mklink target/J', command: 'mklink lnk ..\\outside-4065/J' },
	{ name: 'mklink /J/D', command: 'mklink /J/D lnk ..\\outside-4065' },
	{ name: 'mklink lnk/D', command: 'mklink lnk/D ..\\outside-4065' },
	// The last switch wins: `/H /J` creates a junction.
	{ name: 'mklink /H /J', command: 'mklink /H /J lnk ..\\outside-4065' },
	{
		name: 'mklink /H then a variable',
		command: 'mklink /H lnk %X%',
		reason: 'unresolvable',
	},
	// A quoted `/` is part of the target, not a switch.
	{
		name: 'mklink quoted slash in the target',
		command: 'mklink /J lnk "..\\outside-4065/J"',
	},
	{ name: 'mklink/J glued verb', command: 'mklink/J lnk ..\\outside-4065' },
	{ name: 'mklink, glued verb', command: 'mklink,/J,lnk,..\\outside-4065' },
	{
		name: 'mklink redirect first',
		command: 'mklink >nul /J lnk ..\\outside-4065',
	},
	{ name: 'mklink target>nul', command: 'mklink /J lnk ..\\outside-4065>nul' },
	// mklink runs only under cmd.exe, so its paths use Windows rules on every
	// host: a drive path is absolute, and `/` cuts the token (`../x` is `..`).
	{ name: 'mklink drive target', command: 'mklink /J lnk C:\\outside-4065' },
	{ name: 'mklink root target', command: 'mklink /J lnk \\outside-4065' },
	// A variable can supply the switch, so it fails closed without one.
	{
		name: 'mklink %SW% switch through cmd //c',
		command: 'cmd //c mklink %SW% lnk ..\\outside-4065',
		gateOnly: true,
		reason: 'unresolvable',
	},
	{
		name: 'mklink %SW% switch',
		command: 'mklink %SW% lnk ..\\outside-4065',
		reason: 'unresolvable',
	},
	{
		name: 'mklink !SW! switch under delayed expansion',
		command: 'cmd //v:on //c "set SW=/J&& mklink !SW! lnk ..\\outside-4065"',
		gateOnly: true,
		reason: 'unresolvable',
	},
	{
		name: 'mklink switch letter /%L%',
		command: 'mklink /%L% lnk ..\\outside-4065',
		reason: 'unresolvable',
	},
	{
		name: 'mklink bash $SW switch',
		command: 'mklink $SW lnk ..\\outside-4065',
		reason: 'unresolvable',
	},
	{
		name: 'mklink with more positionals than the cap',
		command: 'mklink /J a b c d ..\\outside-4065',
		reason: 'unverifiable',
	},
	// A double quote bash keeps reaches cmd.exe as `\"`, so mklink reads a
	// path from the drive root (verified: `cmd //c 'mklink /J l "sub"'` and
	// `cmd //c "mklink /J l \"sub\""` link to `C:\sub\` from Git Bash).
	{
		name: 'a single-quoted cmd body with a quoted target',
		gateOnly: true,
		command: `cmd //c 'mklink /J lnk "Windows"'`,
	},
	// The body switches between double and single quotes, so the quote bash
	// keeps is in the single-quoted part (verified: each created a junction
	// from the drive root on real cmd.exe).
	{
		name: 'a kept quote after a double-quoted cmd body opens single quotes',
		command: `cmd //c "mklink /J lnk"' "Windows"'`,
		gateOnly: true,
	},
	{
		name: 'a kept quote with the switch in the single-quoted part',
		command: `cmd //c "mklink"' /J lnk "Windows"'`,
		gateOnly: true,
	},
	{
		name: 'a kept quote spliced between double and single quotes',
		command: `cmd //c "mklink /J lnk "'"'Windows'"'`,
		gateOnly: true,
	},
	{
		name: 'a kept quote escaped with carets',
		command: `cmd //c 'mklink /J lnk ^"Windows^"'`,
		gateOnly: true,
	},
	// A cmd.exe chain, a deep launcher, and a quoted launcher path (verified:
	// `&`, `|`, and five launchers created a drive-root junction).
	...['&', '&&', '|', '||'].map((sep) => ({
		name: `a kept quote after a cmd.exe ${sep} chain`,
		command: `cmd //c "echo a ${sep} mklink /J lnk"' "Windows"'`,
		gateOnly: true,
	})),
	{
		name: 'a kept quote spliced after a cmd.exe chain',
		command: `cmd //c "echo a & mklink /J lnk "'"Windows"'`,
		gateOnly: true,
	},
	{
		name: 'a kept quote behind six cmd launchers',
		command: `${'cmd //c '.repeat(6)}"mklink /J lnk"' "Windows"'`,
		gateOnly: true,
	},
	{
		name: 'a kept quote behind a quoted cmd.exe path',
		command: `"C:/Program Files/x/cmd.exe" //c "mklink /J lnk"' "Windows"'`,
		gateOnly: true,
	},
	// Already blocked before the kept-quote form; kept as pins.
	{
		name: 'an escaped quote in a double-quoted cmd body',
		gateOnly: true,
		command: 'cmd //c "mklink /J lnk \\"sub\\""',
	},
	{
		name: 'an escaped quote in a bare cmd argument',
		gateOnly: true,
		command: 'cmd //c mklink /J lnk \\"sub\\"',
	},
	{
		name: 'a quoted slash target in a single-quoted cmd body',
		gateOnly: true,
		command: `cmd //c 'mklink /D lnk "/opt/x"'`,
	},
];

describe('dcCheckJunctionCreation - regression: backslash escapes (#4072)', () => {
	for (const { name, command, reason } of ESCAPED_LINKS.filter(
		(c) => !c.gateOnly,
	)) {
		test(`${name} is blocked`, () => {
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				REASONS[reason ?? 'outside'],
			);
		});
	}

	// Bash keeps `\` inside double quotes, then cmd.exe drops the caret, so the
	// target is the root-relative `\x\..\..\outside-4065`. Only that caret-only
	// form is outside (the bash forms read `x....outside-4065`).
	test('a caret before a backslash kept by bash quotes is blocked', () => {
		expect(
			dcCheckJunctionCreation(
				'mklink /J lnk "^\\x\\..\\..\\outside-4065"',
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
	});

	// The kept-quote scan is one pass: a long run of `(` or `/` before a cmd
	// launcher once took seconds per 20k characters.
	test('a long prefix before a kept quote is read in linear time', () => {
		const started = performance.now();
		dcCheckJunctionCreation(
			`${'('.repeat(100_000)}${'a/'.repeat(50_000)} cmd //c 'mklink /J l "x"'`,
			CWD,
		);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	// Linear in the command length: a long argument list fails closed.
	test('a long mklink argument list fails closed', () => {
		const command = `mklink /J lnk ./sub ${'x '.repeat(100_000)}`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			REASONS.unverifiable,
		);
	});
});

describe('backslash-escaped link creation through the gate and explain (#4072)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { name, command, anyBlock, reason } of ESCAPED_LINKS.filter(
		(c) => !c.directOnly,
	)) {
		test(`the gate and explain block ${name}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-bs' },
					{ args: { command } },
				),
			).rejects.toThrow(
				anyBlock ? ANY_LINK_BLOCK : REASONS[reason ?? 'outside'],
			);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toContain('destructive_block: junction creation');
		});
	}

	// Preserving: in-cwd targets written with a backslash or quotes, and a
	// directory (`Dir\ectory` is `Directory` once bash drops the backslash, and
	// PowerShell rejects it otherwise), stay allowed.
	for (const command of [
		'New-Item -ItemType Directory -Path d',
		'New-Item -ItemType Dir\\ectory -Path d',
		'powershell -Command New-Item "-ItemType" Directory -Path d',
		'powershell -Command New-Item -ItemType Junction -Path l -Target "./a b"',
		'New-Item -ItemType Junction -Path l -Target ./sub',
		'New-Item -ItemType Junction -Path l -Target .\\sub',
		'mklink /J lnk .\\sub',
		'mklink lnk ./sub /J',
		'cmd //c mklink /J lnk ./a^b',
		'mklink /J lnk',
		'mklink lnk ..\\outside-4065',
		'mklink /J lnk ./dir',
		'mklink /J,lnk,.\\sub',
		'mklink /J lnk sub\\..\\inner',
		'mklink /J lnk ./sub>nul',
		// A handle duplication names no path, so it does not reach the cap.
		'cmd //c mklink /J lnk sub >nul 2>&1',
		// Quotes bash removes itself never reach cmd.exe, and a quoted link
		// name is not a target.
		'cmd //c mklink /J lnk "sub"',
		`cmd //c 'mklink /J lnk sub'`,
		`cmd //c 'mklink /J "my link" sub'`,
		`cmd //c "mklink /J"' "my link" sub'`,
		`cmd //c "mklink /J lnk"' sub'`,
		// Only cmd.exe runs mklink, so text that names it without a cmd
		// launcher is not a link command.
		`echo 'mklink /J lnk "sub"'`,
		`git commit -m 'mklink /J lnk "sub"'`,
		'mklink /J lnk "sub"',
	]) {
		test(`the gate allows ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-ok' },
				{ args: { command } },
			);
		});
	}

	test('many handle duplications still reach the raw argument bound', () => {
		const command = `mklink /J lnk sub ${'2>&1 '.repeat(10)}`;
		expect(dcCheckJunctionCreation(command, CWD)).toMatch(
			/could not be verified: a mklink command has \d+ path arguments/,
		);
	});

	// cmd.exe's command boundaries in the kept-quote form: an unquoted `&`
	// ends the mklink command, a quoted `&` and a caret-escaped `^&` do not.
	test('a kept quote after an unquoted & is a separate command', () => {
		expect(
			dcCheckJunctionCreation(`cmd //c 'mklink /J lnk sub & echo "x"'`, CWD) ??
				'',
		).not.toMatch(/outside working directory/);
	});

	test('a quoted & does not end the mklink command', () => {
		expect(
			dcCheckJunctionCreation(`cmd //c 'mklink /J "l&x" "Windows"'`, CWD) ?? '',
		).toMatch(OUTSIDE_REASON);
	});

	test('a caret-escaped & does not end the mklink command', () => {
		expect(
			dcCheckJunctionCreation(
				`cmd //c 'mklink /J lnk sub ^& "Windows"'`,
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
	});

	test('more kept-quote mklink commands than the bound fail closed', () => {
		const command = `cmd //c "${'mklink & '.repeat(9)}mklink /J lnk"' "sub"'`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			/names mklink more than \d+ times/,
		);
	});

	test('a handle duplication does not hide an outside mklink target', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-dup' },
				{
					args: { command: 'cmd //c mklink /J lnk ..\\outside-4065 >nul 2>&1' },
				},
			),
		).rejects.toThrow(/outside working directory: mklink target/);
	});
});
