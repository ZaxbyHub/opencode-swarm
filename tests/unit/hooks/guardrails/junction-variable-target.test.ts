/**
 * Issue #4065 - junction/symlink creation with a variable target fails closed.
 *
 * dcCheckJunctionCreation (src/hooks/guardrails/destructive-command.ts) blocks
 * link creation whose target resolves outside the working directory: the
 * K2.6 data-loss pattern is "create a junction to an external directory, then
 * recursively delete the junction". Before the fix, every arm (mklink /J|/D,
 * New-Item -ItemType Junction|SymbolicLink|HardLink, ln -s) skipped the
 * outside-cwd check when the target contained a variable, so
 * `New-Item -ItemType Junction -Target $env:USERPROFILE` and `ln -s $HOME lnk`
 * returned null (allowed). A variable's runtime value is unknown, so the
 * target cannot be proven to stay inside cwd; the check now blocks it.
 * The same fail-open applied to other expansions the check resolved as
 * literal names inside cwd: a leading home shorthand (`ln -s ~ lnk`),
 * command substitution (`$(...)`, backticks), and cmd delayed expansion
 * (`mklink /J lnk !USERPROFILE!`). Those are blocked too.
 *
 * Literal targets keep their behavior: inside cwd is allowed, outside is
 * blocked. The function is pure (path.resolve / path.relative only), so the
 * unit legs use a real canonical temp directory as cwd without touching it;
 * the gate and explain legs use the same directory as the project root.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCheckJunctionCreation } from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-variable-target-');
const SESSION_ID = 'junction-variable-target-session';

const UNRESOLVABLE_REASON =
	/^BLOCKED: (?:Junction\/symlink|Symlink) creation with an unresolvable target: .* contains a variable, home shorthand, or command substitution that cannot be resolved, so it cannot be proven to stay inside the working directory/;
const OUTSIDE_REASON =
	/^BLOCKED: (?:Junction\/symlink|Symlink) creation targeting path outside working directory:/;

/** Variable spellings named by the issue: PowerShell, POSIX, braced POSIX, cmd.exe. */
const VARIABLE_TARGETS = [
	'$env:USERPROFILE',
	'$HOME',
	'${HOME}',
	'%USERPROFILE%',
] as const;

/** Every link-creation form the check covers, parameterized by target. */
const LINK_FORMS: ReadonlyArray<{
	name: string;
	build: (target: string) => string;
}> = [
	{
		name: 'New-Item -ItemType Junction',
		build: (t) => `New-Item -ItemType Junction -Path lnk -Target ${t}`,
	},
	{
		name: 'New-Item -ItemType SymbolicLink',
		build: (t) => `New-Item -ItemType SymbolicLink -Path lnk -Target ${t}`,
	},
	{ name: 'mklink /J', build: (t) => `mklink /J lnk ${t}` },
	{ name: 'mklink /D', build: (t) => `mklink /D lnk ${t}` },
	{ name: 'ln -s', build: (t) => `ln -s ${t} lnk` },
	{ name: 'ln -s --', build: (t) => `ln -s -- ${t} lnk` },
];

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

describe('dcCheckJunctionCreation - regression: variable target allowed (#4065)', () => {
	// Previous code wrapped the outside-cwd check in
	// `if (!dcHasUnresolvableVars(target))` and then fell through to
	// `return null`, so every case below was ALLOWED.
	for (const form of LINK_FORMS) {
		for (const target of VARIABLE_TARGETS) {
			test(`${form.name} with target ${target} is blocked`, () => {
				const reason = dcCheckJunctionCreation(form.build(target), CWD);
				expect(reason).not.toBeNull();
				expect(reason).toMatch(UNRESOLVABLE_REASON);
				expect(reason).toContain(`target "${target}"`);
			});
		}
	}

	test('a quoted variable target is blocked (quotes do not hide the variable)', () => {
		expect(dcCheckJunctionCreation('ln -s "${HOME}" lnk', CWD)).toMatch(
			UNRESOLVABLE_REASON,
		);
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target "$env:USERPROFILE"',
				CWD,
			),
		).toMatch(UNRESOLVABLE_REASON);
	});

	test('a variable under a literal in-cwd prefix is still blocked', () => {
		// `sub/$X` can expand to `sub/../..`, which escapes cwd.
		expect(dcCheckJunctionCreation('ln -s sub/$X lnk', CWD)).toMatch(
			UNRESOLVABLE_REASON,
		);
		expect(dcCheckJunctionCreation('mklink /J lnk sub\\%X%', CWD)).toMatch(
			UNRESOLVABLE_REASON,
		);
	});

	test('the HardLink arm also fails closed on a variable target', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType HardLink -Path lnk -Target $HOME',
				CWD,
			),
		).toMatch(UNRESOLVABLE_REASON);
	});

	test('the reason names the arm-specific verb', () => {
		expect(
			dcCheckJunctionCreation('mklink /J lnk %USERPROFILE%', CWD),
		).toContain('mklink target "%USERPROFILE%"');
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target $HOME',
				CWD,
			),
		).toContain('New-Item target "$HOME"');
		expect(dcCheckJunctionCreation('ln -s $HOME lnk', CWD)).toContain(
			'ln target "$HOME"',
		);
	});
});

describe('dcCheckJunctionCreation - regression: home shorthand, substitution, delayed expansion allowed (#4065)', () => {
	// Previous code resolved each of these targets as a literal file name
	// inside cwd (`cwd/~`, `cwd/$(echo`, `cwd/!USERPROFILE!`) and returned
	// null, while the shell expands them to a path that may be anywhere.
	const POSIX_AND_PS_TARGETS = [
		'~',
		'~/x',
		'~user',
		'$(echo /etc)',
		'"$(echo /etc)"',
		'`echo /etc`',
	] as const;
	const LN_AND_NEW_ITEM_FORMS = LINK_FORMS.filter(
		(f) => f.name.startsWith('ln') || f.name.startsWith('New-Item'),
	);
	for (const form of LN_AND_NEW_ITEM_FORMS) {
		for (const target of POSIX_AND_PS_TARGETS) {
			test(`${form.name} with target ${target} is blocked`, () => {
				expect(dcCheckJunctionCreation(form.build(target), CWD)).toMatch(
					UNRESOLVABLE_REASON,
				);
			});
		}
	}

	test('a PowerShell home path ~\\x is blocked', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target ~\\x',
				CWD,
			),
		).toMatch(UNRESOLVABLE_REASON);
	});

	for (const form of LINK_FORMS.filter((f) => f.name.startsWith('mklink'))) {
		for (const target of ['!USERPROFILE!', '!USERPROFILE!\\x', 'a\\!V!']) {
			test(`${form.name} with delayed-expansion target ${target} is blocked`, () => {
				expect(dcCheckJunctionCreation(form.build(target), CWD)).toMatch(
					UNRESOLVABLE_REASON,
				);
			});
		}
	}

	// Previous code: dcHasUnresolvableVars requires `%NAME%` and `$<letter>`,
	// so cmd substring/replace forms and POSIX positional/special parameters
	// resolved as literal names inside cwd and were allowed.
	for (const form of LINK_FORMS.filter((f) => f.name.startsWith('mklink'))) {
		for (const target of ['%USERPROFILE:~0%', '%USERPROFILE:a=b%']) {
			test(`${form.name} with cmd substring/replace target ${target} is blocked`, () => {
				expect(dcCheckJunctionCreation(form.build(target), CWD)).toMatch(
					UNRESOLVABLE_REASON,
				);
			});
		}
	}

	// Previous code: braced parameters, ANSI-C quoting (shellSplitWords strips
	// the quotes, so `$'/etc'` reached the check as `$/etc`), brace expansion,
	// and PowerShell expressions all resolved as literal names inside cwd.
	for (const form of LN_AND_NEW_ITEM_FORMS) {
		for (const target of [
			'${1}',
			'${@}',
			"$'\\x2fetc'",
			"$'/etc'",
			'{/etc,}',
			'{a..b}',
		]) {
			test(`${form.name} with expansion target ${target} is blocked`, () => {
				expect(dcCheckJunctionCreation(form.build(target), CWD)).toMatch(
					UNRESOLVABLE_REASON,
				);
			});
		}
	}

	for (const target of ['(Resolve-Path ..)', "@('x')", '{..}']) {
		test(`New-Item with PowerShell expression target ${target} is blocked`, () => {
			expect(
				dcCheckJunctionCreation(
					`New-Item -ItemType Junction -Path lnk -Target ${target}`,
					CWD,
				),
			).toMatch(UNRESOLVABLE_REASON);
		});
	}

	for (const form of LN_AND_NEW_ITEM_FORMS) {
		for (const target of ['$1', '$@']) {
			test(`${form.name} with positional/special parameter ${target} is blocked`, () => {
				expect(dcCheckJunctionCreation(form.build(target), CWD)).toMatch(
					UNRESOLVABLE_REASON,
				);
			});
		}
	}
});

describe('dcCheckJunctionCreation - literal targets keep existing behavior (#4065)', () => {
	for (const form of LINK_FORMS) {
		test(`${form.name} with literal in-cwd targets ./a~b and ./a!b is allowed`, () => {
			// A mid-path `~` and a lone `!` (no closing pair) are literal.
			expect(dcCheckJunctionCreation(form.build('./a~b'), CWD)).toBeNull();
			expect(dcCheckJunctionCreation(form.build('./a!b'), CWD)).toBeNull();
		});

		test(`${form.name} with literal in-cwd targets ./100% and ./a$ is allowed`, () => {
			// A lone `%` (no closing pair) and a trailing bare `$` are literal.
			expect(dcCheckJunctionCreation(form.build('./100%'), CWD)).toBeNull();
			expect(dcCheckJunctionCreation(form.build('./a$'), CWD)).toBeNull();
		});

		test(`${form.name} with literal in-cwd targets ./a{b} and ./a(b) is allowed`, () => {
			// A brace pair without `,` or `..`, and a non-leading paren, are literal.
			expect(dcCheckJunctionCreation(form.build('./a{b}'), CWD)).toBeNull();
			expect(dcCheckJunctionCreation(form.build('./a(b)'), CWD)).toBeNull();
		});
	}

	for (const form of LINK_FORMS) {
		test(`${form.name} with literal in-cwd target ./sub is allowed`, () => {
			expect(dcCheckJunctionCreation(form.build('./sub'), CWD)).toBeNull();
		});

		test(`${form.name} with literal outside target ../outside-4065 is blocked`, () => {
			const reason = dcCheckJunctionCreation(
				form.build('../outside-4065'),
				CWD,
			);
			expect(reason).toMatch(OUTSIDE_REASON);
			expect(reason).not.toMatch(UNRESOLVABLE_REASON);
		});
	}

	test('a command that is not link creation is unaffected by a variable', () => {
		expect(dcCheckJunctionCreation('echo $HOME', CWD)).toBeNull();
		expect(dcCheckJunctionCreation('ln $HOME hardlink', CWD)).toBeNull();
		expect(
			dcCheckJunctionCreation('mklink /H lnk %USERPROFILE%', CWD),
		).toBeNull();
	});
});

describe('variable-target link creation through the gate and explain (#4065)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	test('the bash gate rejects ln -s $HOME with the unresolvable-target reason', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-ln' },
				{ args: { command: 'ln -s $HOME lnk' } },
			),
		).rejects.toThrow(/creation with an unresolvable target/);
	});

	test('the bash gate rejects New-Item Junction to $env:USERPROFILE', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-ni' },
				{
					args: {
						command:
							'New-Item -ItemType Junction -Path lnk -Target $env:USERPROFILE',
					},
				},
			),
		).rejects.toThrow(/creation with an unresolvable target/);
	});

	// Review round F1: the closing quote after a quoted verb opened a string
	// that swallowed every argument, so the gate allowed this command.
	test("the bash gate rejects & 'New-Item' Junction to an outside literal", async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-call' },
				{
					args: {
						command:
							"& 'New-Item' -ItemType Junction -Path lnk -Target ../outside-4065",
					},
				},
			),
		).rejects.toThrow(/targeting path outside working directory: New-Item/);
	});

	// Review round R1: prose that only mentions New-Item stays allowed.
	test('the bash gate allows a PR comment that mentions New-Item and @name', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-prose' },
			{
				args: {
					command:
						'gh pr comment 1 --body "New-Item -ItemType Junction fixed cc @octocat"',
				},
			},
		);
	});

	test('guardrail explain predicts block via the junction-creation rule', async () => {
		const explained = await handleGuardrailExplain(CWD, [
			'ln',
			'-s',
			'$HOME',
			'lnk',
		]);
		expect(explained).toMatch(/\| *Decision *\| *block */i);
		expect(explained).toContain('destructive_block: junction creation');
	});

	test('the bash gate rejects ln -s ~ (home shorthand)', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-tilde' },
				{ args: { command: 'ln -s ~ lnk' } },
			),
		).rejects.toThrow(/creation with an unresolvable target/);
	});

	test('guardrail explain predicts block for ln -s ~', async () => {
		const explained = await handleGuardrailExplain(CWD, [
			'ln',
			'-s',
			'~',
			'lnk',
		]);
		expect(explained).toMatch(/\| *Decision *\| *block */i);
		expect(explained).toContain('destructive_block: junction creation');
	});

	// PR review C1: normalization strips backtick pairs before the segment
	// checks, so a POSIX `...` substitution target reached the check as a
	// literal in-cwd word and the gate allowed these.
	const BACKTICK_FORMS = [
		'ln -s `echo /etc` lnk',
		'ln -s `printf ../x` lnk',
		'l``n -s `echo /etc` lnk',
		'echo ok; ln -s `echo /etc` lnk',
		'bash -c "ln -s `echo /etc` lnk"',
		'mklink /J lnk `echo C:/Windows`',
		'New-Item -ItemType Junction -Path lnk -Target `echo /etc`',
	];
	for (const command of BACKTICK_FORMS) {
		test(`the gate and explain block a backtick target: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt' },
					{ args: { command } },
				),
			).rejects.toThrow(/creation with an unresolvable target/);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toContain('destructive_block: junction creation');
		});
	}

	test('the gate still allows an in-cwd link next to an unrelated backtick', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-ok' },
			{ args: { command: 'ln -s ./sub lnk && echo `date`' } },
		);
	});
});
