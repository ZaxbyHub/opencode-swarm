/**
 * Issue #4072 - a double quote that bash keeps literally reaches cmd.exe
 * escaped as `\"` from Git Bash, so mklink reads `\X\`, a path from the drive
 * root (verified on real cmd.exe: `cmd //c 'mklink /J l "sub"'` linked to
 * `C:\sub\`). The mklink arm reads every mklink command a cmd launcher
 * runs in that form, with the quotes MSYS adds, up to cmd.exe's next
 * unquoted `&`, `|`, or newline.
 *
 * Split from junction-backslash-gate.test.ts to keep each file under the
 * test-file cap.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	_test_exports,
	dcCheckJunctionCreation,
} from '../../../../src/hooks/guardrails/destructive-command';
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

/** Wrap a command in `n` layers of `bash -c '...'`. */
function nestBashC(command: string, n: number): string {
	let nested = command;
	for (let i = 0; i < n; i++) {
		nested = `bash -c '${nested.replaceAll("'", `'"'"'`)}'`;
	}
	return nested;
}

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
	// A bash word before the launcher, a redirect after it, a switch after
	// `/c`, or a `bash -c` command string does not hide the launcher.
	...['exec', 'env', 'FOO=1', '2>&1', 'sudo', 'timeout 5', '!', 'winpty'].map(
		(prefix) => ({
			name: `a kept quote after the bash prefix ${prefix}`,
			command: `${prefix} cmd //c 'mklink /J lnk "Windows"'`,
		}),
	),
	...[
		`(cmd //c 'mklink /J lnk "Windows"')`,
		`{ cmd //c 'mklink /J lnk "Windows"'; }`,
		`if true; then cmd //c 'mklink /J lnk "Windows"'; fi`,
		`bash -c "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`cmd 2>&1 //c 'mklink /J "l &x" "Windows"'`,
		`cmd>/dev/null //c 'mklink /J lnk "Windows"'`,
		`cmd //c //x "a b" "&" mklink //J "l &x" '"Windows"'`,
		// Every bash redirect operator, options after `-c`, and a backtick
		// command substitution.
		...['>&/dev/null', '>& /dev/null', '&>/dev/null', '>|out', '2>&1 >&2'].map(
			(redirect) => `cmd ${redirect} //c 'mklink /J "l&x" "Windows"'`,
		),
		// Process substitution is not modelled: the text after the next /c
		// is read as well.
		`cmd >(cat) //c 'mklink /J "l&x" "Windows"'`,
		`bash -c -- "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c -e "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c -o pipefail "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c -eo pipefail "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c -eO extglob "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c - "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`sh -c - "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`eval "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		...['time', 'command -p', 'command --', 'builtin --', 'coproc'].map(
			(prefix) => `${prefix} eval "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		),
		`bash -c 'time eval "cmd //c '"'"'mklink /J lnk \\"Windows\\"'"'"'"'`,
		`ash -c "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`mksh -c "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`yash -c "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -c 'eval "cmd //c '"'"'mklink /J lnk \\"Windows\\"'"'"'"'`,
		`bash -c -- "-x 2>/dev/null; cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		`bash -O extglob -c "cmd //c 'mklink /J lnk \\"Windows\\"'"`,
		nestBashC(`cmd //c 'mklink /J "l&x" "Windows"'`, 3),
	].map((command) => ({ name: `a kept quote in ${command}`, command })),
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

	// Quotes bash removes itself never reach cmd.exe, only the target is
	// checked (a kept quote around the link name puts the link itself at the
	// drive root, which is not checked; tracked in #4082), and only cmd.exe
	// runs mklink, so text inside an argument (not run by cmd.exe) is not a
	// link command.
	for (const command of [
		`exec cmd //c 'mklink /J lnk sub'`,
		`bash -c "cmd //c 'mklink /J lnk sub'"`,
		nestBashC(`cmd //c 'mklink /J lnk sub'`, 2),
		nestBashC('echo hi', 6),
		`eval "cmd //c 'mklink /J lnk sub'"`,
		`grep eval notes.txt`,
		`bash -c '${'bash -c true; '.repeat(9)}echo done'`,
		`cmd //c mklink //J "l &x" sub`,
		`git commit -m 'fix cmd: mklink /J lnk "sub"'`,
		`echo 'cmd /c mklink /J a "b"' >> notes.txt`,
		'cmd //c mklink /J lnk "sub"',
		`cmd //c 'mklink /J lnk sub'`,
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

	// #4072/#4082 residual: a kept-quote multi-word link name puts the
	// link itself at the drive root; the unread spelling is blocked.
	for (const command of [
		`cmd //c 'mklink /J "my link" sub'`,
		`cmd //c "mklink /J"' "my link" sub'`,
	]) {
		test(`the gate and explain block a kept-quote multi-word link name: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-kq-block' },
					{ args: { command } },
				),
			).rejects.toThrow(/unread verb spelling/i);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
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
			/names mklink, or a cmd launcher, more than \d+ times/,
		);
	});

	test('more cmd launchers than the bound fail closed', () => {
		const command = `${'cmd //c '.repeat(9)}"mklink /J lnk"' "sub"'`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			/names mklink, or a cmd launcher, more than \d+ times/,
		);
	});

	// A mklink word split by a line continuation still names mklink, since
	// bash and cmd.exe join the lines before it runs.
	for (const [name, command] of [
		[
			'a bash line continuation',
			`${'cmd //c '.repeat(10)}mk\\\nlink /J l '"sub"'`,
		],
		[
			'a cmd caret line break',
			`${'cmd //c '.repeat(10)}'mk^\nlink' /J l '"sub"'`,
		],
	]) {
		test(`more cmd launchers than the bound fail closed with ${name}`, () => {
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				/names mklink, or a cmd launcher, more than \d+ times/,
			);
		});
	}

	test('more shell strings than the bound fail closed with a line continuation', () => {
		const command = `${"bash -c 'true'; ".repeat(9)}bash -c 'cmd //c mk\\\nlink /J l "\\"sub\\""'`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			/runs more than \d+ `bash -c` or `eval` command strings around mklink/,
		);
	});

	// The bound fails closed only when the text names mklink.
	for (const command of [
		`echo ${'cmd '.repeat(9)}'"'`,
		`grep -E 'cmd|"' a.txt ${'cmd '.repeat(9)}`,
	]) {
		test(`more cmd launchers without mklink stay allowed: ${command}`, () => {
			expect(dcCheckJunctionCreation(command, CWD) ?? null).toBeNull();
		});
	}

	// A backtick ends a bash word, so the launcher in a command substitution
	// is read (the target then reads as unresolvable or outside).
	test('the gate and explain block a launcher in a backtick substitution', async () => {
		const command = `x=\`cmd //c 'mklink /J "l&x" "Windows"'\``;
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4072-kq-bt' },
				{ args: { command } },
			),
		).rejects.toThrow(/^BLOCKED: Junction\/symlink creation /);
		const explained = await handleGuardrailExplain(CWD, [command]);
		expect(explained).toMatch(/\| *Decision *\| *block */i);
		expect(explained).toContain('destructive_block: junction creation');
	});

	// The gate also unwraps `bash -c` itself; the mklink arm must read the
	// command string on its own, including one that starts with `-` after `--`.
	for (const end of ['--', '-']) {
		test(`the mklink arm reads a bash -c string after ${end}`, () => {
			const command = `bash -c ${end} '-x; cmd //c '"'"'mklink /J "l&x" "Windows"'"'"`;
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				OUTSIDE_REASON,
			);
		});
	}

	// An o or O in the -c cluster itself takes the next word as its value
	// (the gate also blocks these through its shell-interpreter check).
	for (const cluster of ['-co pipefail', '-oc pipefail', '-cO extglob']) {
		test(`the mklink arm reads a bash ${cluster} string`, () => {
			const command = `bash ${cluster} "cmd //c 'mklink /J lnk \\"Windows\\"'"`;
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				OUTSIDE_REASON,
			);
		});
	}

	// The -c option scan reads each word once: a run of `-/sh -c` words once
	// took 11 s for 128 KB. No mklink here, so the scan itself is timed.
	// The -c option cluster test and the glued-verb match once backtracked
	// quadratically (20 s and 5 s for these inputs). Each launcher body is a
	// suffix of the text, so the mklink commands once came back and were
	// checked once per launcher (12 s for the last input).
	for (const { name, command, expectCap = false } of [
		{
			name: 'many shell -c options',
			command: `echo ${'-/sh -c '.repeat(16_000)}`,
		},
		{
			name: 'a long option cluster',
			command: `echo bash -${'c'.repeat(160_000)}!`,
		},
		{ name: 'a long run of braces', command: '{'.repeat(160_000) },
		{
			name: 'mklink commands after several launchers',
			command: `${`cmd //c '"x' `.repeat(8)}${`/mklink /J ${'/x '.repeat(12_000)}`.repeat(8)}`,
			expectCap: true,
		},
	]) {
		test(`${name} is read in linear time`, () => {
			const started = performance.now();
			const verdict = dcCheckJunctionCreation(command, CWD);
			expect(performance.now() - started).toBeLessThan(5_000);
			if (expectCap) {
				// The /x targets are absolute POSIX paths the pre-fix grammar dropped from the positional loop (RC3); the fix rejoins them and the positional cap fails closed.
				expect(verdict ?? '').toMatch(/path arguments, more than the/);
			} else {
				expect(verdict ?? null).toBeNull();
			}
		});
	}

	// Each command's `eval` is read at the same depth, so a run of them does
	// not reach the nesting bound.
	test('eval in several commands is read one command at a time', () => {
		const command = `eval a; eval b; eval c; eval "cmd //c 'mklink /J lnk sub'"`;
		expect(dcCheckJunctionCreation(command, CWD) ?? null).toBeNull();
	});

	// Operators start a new command, whose `eval` is read too.
	test('the mklink arm reads eval after a command operator', () => {
		const command = `true; eval "cmd //c 'mklink /J lnk \\"Windows\\"'"`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(OUTSIDE_REASON);
	});

	test('more bash -c strings than the bound around mklink fail closed', () => {
		const command = `bash -c '${'bash -c true; '.repeat(8)}bash -c "cmd //c mklink /J lnk sub"'`;
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			/runs more than \d+ `bash -c` or `eval` command strings around mklink/,
		);
	});

	// Each redirect is skipped as a whole, so the launcher skip reaches /c and
	// reads one body (a stop on the redirect would add a second).
	for (const redirect of [
		'>&/dev/null',
		'>& /dev/null',
		'&>/dev/null',
		'>|out',
		'2>&1 >&2',
		'<<<x',
	]) {
		test(`the launcher skip reads past ${redirect}`, () => {
			const form = _test_exports.dcMsysDelivered(
				`cmd ${redirect} //c 'mklink /J lnk "sub"'`,
			);
			expect(_test_exports.dcMsysCmdBodies(form ?? '')).toEqual([
				'mklink /J lnk \\"sub\\"',
			]);
		});
	}

	test('mklink nested in bash -c past the depth bound fails closed', () => {
		const command = nestBashC(`cmd //c 'mklink /J lnk sub'`, 4);
		expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
			/nests `bash -c` or `eval` more than \d+ deep around mklink/,
		);
	});

	// The kept-quote scan is one pass: a long run of `(` or `/` once took
	// seconds per 20k characters. Each run sits where the scan reads it, and
	// the target is still found.
	for (const [name, command] of [
		[
			'a long body',
			`cmd //c '${'('.repeat(100_000)}${'a/'.repeat(50_000)} mklink /J l "x"'`,
		],
		[
			'many switches',
			`${'cmd '.repeat(7)}${'//x '.repeat(50_000)}'mklink /J l "x"'`,
		],
		[
			'a long prefix',
			`${'('.repeat(100_000)}${'a/'.repeat(50_000)} cmd //c 'mklink /J l "x"'`,
		],
	]) {
		test(`${name} before a kept quote is read in linear time`, () => {
			const started = performance.now();
			const verdict = dcCheckJunctionCreation(command, CWD);
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(verdict ?? '').toMatch(OUTSIDE_REASON);
		});
	}
});
