/**
 * Issue #4072 - a double quote that bash keeps literally reaches cmd.exe
 * escaped as `\"` from Git Bash, so mklink reads `\X\`, a path from the drive
 * root (verified on real cmd.exe: `cmd //c 'mklink /J l "sub"'` linked to
 * `C:\sub\`). When the command's first word is a cmd launcher, the mklink
 * arm reads every mklink command in that form, with the quotes MSYS adds,
 * up to cmd.exe's next unquoted `&`, `|`, or newline.
 *
 * Split from junction-backslash-gate.test.ts to keep each file under the
 * test-file cap.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCheckJunctionCreation } from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-kept-quote-gate-');
const SESSION_ID = 'junction-kept-quote-gate-session';

const OUTSIDE_REASON =
	/^BLOCKED: Junction\/symlink creation targeting path outside working directory: mklink target /;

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

/**
 * Commands that link outside the working directory from Git Bash. A `cmd //c`
 * wrapper is unwrapped by the gate, not by dcCheckJunctionCreation, so these
 * are checked through the gate and explain.
 */
const KEPT_QUOTE_LINKS: ReadonlyArray<{ name: string; command: string }> = [
	{
		name: 'a single-quoted cmd body with a quoted target',
		command: `cmd //c 'mklink /J lnk "Windows"'`,
	},
	// The body switches between double and single quotes, so the quote bash
	// keeps is in the single-quoted part (verified: each created a junction
	// from the drive root on real cmd.exe).
	{
		name: 'a kept quote after a double-quoted cmd body opens single quotes',
		command: `cmd //c "mklink /J lnk"' "Windows"'`,
	},
	{
		name: 'a kept quote with the switch in the single-quoted part',
		command: `cmd //c "mklink"' /J lnk "Windows"'`,
	},
	{
		name: 'a kept quote spliced between double and single quotes',
		command: `cmd //c "mklink /J lnk "'"'Windows'"'`,
	},
	{
		name: 'a kept quote escaped with carets',
		command: `cmd //c 'mklink /J lnk ^"Windows^"'`,
	},
	// A cmd.exe chain, a deep launcher, and a quoted launcher path (verified:
	// `&`, `|`, and five launchers created a drive-root junction).
	...['&', '&&', '|', '||'].map((sep) => ({
		name: `a kept quote after a cmd.exe ${sep} chain`,
		command: `cmd //c "echo a ${sep} mklink /J lnk"' "Windows"'`,
	})),
	{
		name: 'a kept quote spliced after a cmd.exe chain',
		command: `cmd //c "echo a & mklink /J lnk "'"Windows"'`,
	},
	{
		name: 'a kept quote behind six cmd launchers',
		command: `${'cmd //c '.repeat(6)}"mklink /J lnk"' "Windows"'`,
	},
	{
		name: 'a kept quote behind a quoted cmd.exe path',
		command: `"C:/Program Files/x/cmd.exe" //c "mklink /J lnk"' "Windows"'`,
	},
	// MSYS wraps an argument that holds whitespace in quotes, so cmd.exe
	// reads its `&` or `|` as quoted and the target is still mklink's.
	...[`//J "l &x"`, `/J,"l &x"`, `//J "a b|c"`].map((args) => ({
		name: `a kept quote after the MSYS-quoted argument ${args}`,
		command: `cmd //c mklink ${args} '"Windows"'`,
	})),
	// Already blocked before the kept-quote form; kept as pins.
	{
		name: 'an escaped quote in a double-quoted cmd body',
		command: 'cmd //c "mklink /J lnk \\"sub\\""',
	},
	{
		name: 'an escaped quote in a bare cmd argument',
		command: 'cmd //c mklink /J lnk \\"sub\\"',
	},
	{
		name: 'a quoted slash target in a single-quoted cmd body',
		command: `cmd //c 'mklink /D lnk "/opt/x"'`,
	},
];

describe('kept double quotes delivered to cmd.exe from Git Bash (#4072)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { name, command } of KEPT_QUOTE_LINKS) {
		test(`the gate and explain block ${name}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-kq' },
					{ args: { command } },
				),
			).rejects.toThrow(OUTSIDE_REASON);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toContain('destructive_block: junction creation');
		});
	}

	// Quotes bash removes itself never reach cmd.exe, a quoted link name is
	// not a target, and only cmd.exe runs mklink, so text that names it in a
	// command whose first word is not a cmd launcher is not a link command.
	for (const command of [
		`cmd //c mklink //J "l &x" sub`,
		`git commit -m 'fix cmd: mklink /J lnk "sub"'`,
		`echo 'cmd /c mklink /J a "b"' >> notes.txt`,
		'cmd //c mklink /J lnk "sub"',
		`cmd //c 'mklink /J lnk sub'`,
		`cmd //c 'mklink /J "my link" sub'`,
		`cmd //c "mklink /J"' "my link" sub'`,
		`cmd //c "mklink /J lnk"' sub'`,
		`echo 'mklink /J lnk "sub"'`,
		`git commit -m 'mklink /J lnk "sub"'`,
	]) {
		test(`the gate allows ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-kq-ok' },
				{ args: { command } },
			);
		});
	}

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
});
