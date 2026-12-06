/**
 * Issue #4065 - the New-Item arm of dcCheckJunctionCreation parses the
 * PowerShell parameter grammar instead of two fixed regexes.
 *
 * Before the fix the arm required the literal text `New-Item`, the exact
 * parameter `-ItemType` followed by a full type word, and `-Target` followed
 * by whitespace. Each of these spellings creates the same junction (verified
 * with `-WhatIf` on Windows PowerShell 5.1) but skipped the arm entirely, so
 * a target outside the working directory was ALLOWED:
 *   - the `ni` alias;
 *   - `-Type` (alias of -ItemType) and the prefixes `-It`, `-ItemT`, `-Ty`;
 *   - a type prefix (`j`, `s`, `h`, `Sym`), and a quoted or colon-bound type;
 *   - `-Value` (of which -Target is an alias) and the prefixes `-Va`, `-V`,
 *     `-Ta`;
 *   - the colon-bound `-Target:<path>` form.
 *
 * The review round added (each ALLOWED before):
 *   - F1: a quoted or called verb (`& 'New-Item'`, `"New-Item"`), whose
 *     closing quote opened a string that swallowed every argument;
 *   - F2: the en dash, em dash, or horizontal bar as the parameter dash;
 *   - F3: a later `New-Item` mention (`-OutVariable "New-Item"`) that
 *     shadowed the real `ni` command;
 *   - F4: splatting (`New-Item @p`), whose type and target are unknown;
 *   - F5: provider-qualified and PSDrive targets (`FileSystem::C:\x`).
 *
 * Companion to junction-variable-target.test.ts (split for the FR-006
 * 500-line cap). The function is pure, so the cwd is a real canonical temp
 * directory that the tests never write to.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dcCheckJunctionCreation } from '../../../../src/hooks/guardrails/destructive-command';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-new-item-grammar-');

const OUTSIDE_REASON =
	/^BLOCKED: Junction\/symlink creation targeting path outside working directory: New-Item target "\.\.\/outside-4065"/;
const UNRESOLVABLE_REASON =
	/^BLOCKED: Junction\/symlink creation with an unresolvable target: New-Item target /;

afterAll(() => {
	removeTreeWithRetry(CWD);
});

/** Spellings that create a link, each with `<T>` standing for the target. */
const LINK_SPELLINGS: readonly string[] = [
	'ni -ItemType Junction -Path lnk -Target <T>',
	'$x = ni -ItemType Junction -Path lnk -Target <T>',
	'& ni -ItemType Junction -Path lnk -Target <T>',
	'New-Item -Type Junction -Path lnk -Target <T>',
	'New-Item -It Junction -Path lnk -Target <T>',
	'New-Item -ItemT SymbolicLink -Path lnk -Target <T>',
	'New-Item -Ty HardLink -Path lnk -Target <T>',
	'New-Item -ItemType j -Path lnk -Target <T>',
	'New-Item -ItemType Sym -Path lnk -Target <T>',
	'New-Item -ItemType h -Path lnk -Target <T>',
	'New-Item -ItemType "Junction" -Path lnk -Target <T>',
	'New-Item -ItemType:Junction -Path lnk -Target <T>',
	'New-Item -ItemType Junction -Path lnk -Value <T>',
	'New-Item -ItemType Junction -Path lnk -Va <T>',
	'New-Item -ItemType Junction -Path lnk -V <T>',
	'New-Item -ItemType Junction -Path lnk -Ta <T>',
	'New-Item -ItemType Junction -Path lnk -Target:<T>',
	'New-Item -ItemType Junction -Path lnk -Target:"<T>"',
	'New-Item -Value <T> -Name lnk -ItemType Junction',
	// An item type that cannot be resolved statically fails closed.
	'New-Item -ItemType $t -Path lnk -Target <T>',
	// F1: a quoted, called, or module-qualified verb.
	"& 'New-Item' -ItemType Junction -Path lnk -Target <T>",
	'& "New-Item" -ItemType Junction -Path lnk -Target <T>',
	'"New-Item" -ItemType Junction -Path lnk -Target <T>',
	"& 'ni' -ItemType Junction -Path lnk -Target <T>",
	"& 'Microsoft.PowerShell.Management\\New-Item' -ItemType Junction -Path lnk -Target <T>",
	// F1: the closing quote of an enclosing string is repaired.
	'powershell -Command "New-Item -ItemType Junction -Path lnk -Target <T>"',
	`powershell -Command "& 'New-Item' -ItemType Junction -Path 'lnk' -Target <T>"`,
	// F2: PowerShell accepts these Unicode dashes as the parameter dash.
	'New-Item \u2013ItemType Junction \u2013Path lnk \u2013Target <T>',
	'New-Item \u2014ItemType Junction -Path lnk -Target <T>',
	'New-Item -ItemType Junction -Path lnk \u2015Target <T>',
	// R2: PowerShell's Unicode single (U+2018-U+201B) and double
	// (U+201C-U+201E) quotes; any member of a class closes the others.
	'New-Item -ItemType Junction -Path lnk -Target \u2018<T>\u2019',
	"New-Item -ItemType Junction -Path lnk -Target \u201B<T>'",
	'New-Item -ItemType \u201CJunction\u201D -Path lnk -Target \u201E<T>\u201C',
	'& \u2018New-Item\u2019 -ItemType Junction -Path lnk -Target <T>',
	// R4: ni at the start of a statement inside a script block or pipeline.
	'1 | % { ni -ItemType Junction -Path lnk -Target <T> }',
	'powershell -Command "1 | % { ni -ItemType Junction -Path lnk -Target <T> }"',
	// F3: a later New-Item mention must not shadow the command.
	'ni -ItemType Junction -Path lnk -Target <T> -OutVariable "New-Item"',
	'ni -ItemType Junction -Path lnk -Target <T> -OutVariable New-Item',
];

describe('New-Item arm - regression: alias, prefix, -Value, and colon spellings skipped the arm (#4065)', () => {
	for (const spelling of LINK_SPELLINGS) {
		test(`blocks an outside literal target: ${spelling}`, () => {
			const reason = dcCheckJunctionCreation(
				spelling.replace('<T>', '../outside-4065'),
				CWD,
			);
			expect(reason).toMatch(OUTSIDE_REASON);
		});
	}

	test('blocks an unresolvable target behind the -Value spelling', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Value $HOME',
				CWD,
			),
		).toMatch(UNRESOLVABLE_REASON);
	});

	test('blocks an unresolvable target behind the ni alias and colon form', () => {
		expect(
			dcCheckJunctionCreation('ni -ItemType Junction -Path lnk -Target:~', CWD),
		).toMatch(UNRESOLVABLE_REASON);
	});
});

describe('New-Item arm - preserving behavior (#4065)', () => {
	for (const spelling of LINK_SPELLINGS) {
		test(`allows an in-cwd literal target: ${spelling}`, () => {
			expect(
				dcCheckJunctionCreation(spelling.replace('<T>', './sub'), CWD),
			).toBeNull();
		});
	}

	test('the existing -ItemType Junction -Target form keeps its message', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target ../outside-4065',
				CWD,
			),
		).toMatch(OUTSIDE_REASON);
	});

	test('-Path and -Name are never read as the target', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path ../outside-4065 -Target ./sub',
				CWD,
			),
		).toBeNull();
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Name ../outside-4065 -Value ./sub',
				CWD,
			),
		).toBeNull();
	});

	test('a non-link item type does not trigger the arm', () => {
		for (const type of ['File', 'Directory', 'f', 'd']) {
			expect(
				dcCheckJunctionCreation(
					`New-Item -ItemType ${type} -Path x -Value ../outside-4065`,
					CWD,
				),
			).toBeNull();
		}
	});

	test('the word ni outside verb position is not read as New-Item', () => {
		expect(
			dcCheckJunctionCreation(
				'echo ni -ItemType Junction -Path lnk -Target ../outside-4065',
				CWD,
			),
		).toBeNull();
		expect(
			dcCheckJunctionCreation(
				'git commit -m ni -Type Junction -Value ../outside-4065',
				CWD,
			),
		).toBeNull();
	});

	// -T is not read as the target, so the link has no literal target and
	// fails closed on that (review round R3), not on the -T value.
	test('the ambiguous -T prefix (rejected by PowerShell) does not bind', () => {
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -T ../outside-4065',
				CWD,
			),
		).toMatch(/without a literal -Target or -Value/);
	});
});

const UNVERIFIABLE_REASON =
	/^BLOCKED: Junction\/symlink creation could not be verified: a New-Item command /;
const PROVIDER_REASON =
	/^BLOCKED: Junction\/symlink creation with a PowerShell provider path: New-Item target /;

describe('New-Item arm - regression: review round F1 to F6 (#4065)', () => {
	test('F1: arguments that cannot be split reliably fail closed', () => {
		for (const command of [
			'New-Item -Path a( -ItemType Junction -Target ./sub',
			'New-Item -ItemType Junction -Path lnk -Target {./sub',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toMatch(
				UNVERIFIABLE_REASON,
			);
		}
	});

	test('F4: a splat that may carry the item type or target fails closed', () => {
		for (const command of [
			'New-Item @p',
			'ni @params',
			'New-Item -ItemType Junction -Path lnk @p',
			'New-Item -Path lnk @p -Target ./sub',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toMatch(
				UNVERIFIABLE_REASON,
			);
		}
	});

	test('R3: a link type without a literal target fails closed (pipeline input)', () => {
		for (const command of [
			"'../outside-4065' | New-Item -ItemType Junction -Path lnk",
			'New-Item -ItemType SymbolicLink -Path lnk',
			"$p=@{ItemType='Junction'}; New-Item @p",
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toMatch(
				UNVERIFIABLE_REASON,
			);
		}
	});

	// N1: a splat closed by the enclosing `)` (`(ni @p)` splits to `@p)`)
	// created a real junction. A `(New-Item @params)` mention inside prose
	// is blocked too: `echo (ni @p) foo` is valid PowerShell that runs
	// `ni @p`, so a parenthesized splat cannot be told apart from prose.
	test('N1: a splat closed by a bracket fails closed', () => {
		for (const command of [
			'(ni @p)',
			'(New-Item @p)',
			'ni a; (ni @p)',
			`powershell -Command '$p=@{ItemType="Junction";Path="l1";Target="C:/rv-outside"}; (ni @p)'`,
			'git commit -m "fix: handle (New-Item @params) splatting"',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toMatch(
				UNVERIFIABLE_REASON,
			);
		}
	});

	test('F5: provider-qualified and PSDrive targets are unprovable', () => {
		for (const target of [
			'FileSystem::C:\\x',
			'Microsoft.PowerShell.Core\\FileSystem::C:\\x',
			'OUTX:\\',
			'Temp:\\x',
			"'Temp:/x'",
		]) {
			expect(
				dcCheckJunctionCreation(
					`New-Item -ItemType Junction -Path lnk -Target ${target}`,
					CWD,
				),
			).toMatch(PROVIDER_REASON);
		}
	});

	// The arm parses at most 32 invocations and resolves at most 32 distinct
	// targets; past either bound it fails closed instead of doing more work.
	test('F6: past the candidate and target bounds the arm fails closed', () => {
		const mentions = 'New-Item '.repeat(40);
		expect(
			dcCheckJunctionCreation(
				`New-Item -ItemType Junction -Path lnk -Target ./sub ${mentions}`,
				CWD,
			),
		).toMatch(UNVERIFIABLE_REASON);
		// Past the bound in command position, a later splat could still block.
		expect(
			dcCheckJunctionCreation(`${'ni ; '.repeat(40)}New-Item @p`, CWD),
		).toMatch(UNVERIFIABLE_REASON);
		// M1: `(...)` groups hide later calls from earlier candidates, so a
		// splat past the bound fails closed (a real junction was created).
		const calls = Array.from({ length: 33 }, (_, i) => `(ni x${i})`);
		const grouped = `$null = ${calls.join(', ')}, (ni @p)`;
		expect(dcCheckJunctionCreation(grouped, CWD)).toMatch(UNVERIFIABLE_REASON);
		expect(
			dcCheckJunctionCreation(`powershell -Command '${grouped}'`, CWD),
		).toMatch(UNVERIFIABLE_REASON);
		// Accepted over-block: past the bound any `@name` fails closed, even
		// in prose that only mentions New-Item more than 32 times.
		expect(
			dcCheckJunctionCreation(`echo ${'New-Item '.repeat(40)}@octocat`, CWD),
		).toMatch(UNVERIFIABLE_REASON);
		// Past the bound with neither an item type nor a splat: no link.
		expect(
			dcCheckJunctionCreation(`echo ${'New-Item '.repeat(40)}done`, CWD),
		).toBeNull();
		const targets = Array.from({ length: 40 }, (_, i) => `-Target ./s${i}`);
		expect(
			dcCheckJunctionCreation(
				`New-Item -ItemType Junction -Path lnk ${targets.join(' ')}`,
				CWD,
			),
		).toMatch(UNVERIFIABLE_REASON);
	});

	// Result only: the old brace regex was quadratic on this input (about
	// 1.5 s through the gate at 50K characters); timing is not asserted.
	test('F6: a long unclosed brace target is classified correctly', () => {
		const dots = '.'.repeat(50_000);
		expect(dcCheckJunctionCreation(`ln -s ./a{${dots} lnk`, CWD)).toBeNull();
		expect(dcCheckJunctionCreation(`ln -s ./a{${dots}} lnk`, CWD)).toMatch(
			/^BLOCKED: Symlink creation with an unresolvable target: ln /,
		);
		expect(dcCheckJunctionCreation(`mklink /J lnk a{${dots}`, CWD)).toBeNull();
	});
});

describe('New-Item arm - preserving behavior for the review round (#4065)', () => {
	test('a splat beside an explicit non-link type or a literal link target is checked normally', () => {
		expect(
			dcCheckJunctionCreation('New-Item @p -ItemType Directory', CWD),
		).toBeNull();
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target ./sub @p',
				CWD,
			),
		).toBeNull();
		expect(
			dcCheckJunctionCreation(
				'New-Item -ItemType Junction -Path lnk -Target ../outside-4065 @p',
				CWD,
			),
		).toMatch(OUTSIDE_REASON);
	});

	// R1: a New-Item mention in prose is not a call, so a splat-like `@name`
	// or a link type without a target there does not block.
	test('prose that mentions New-Item with @name or a bare link type is allowed', () => {
		for (const command of [
			'gh pr create --title t --body "Fix New-Item junction check, thanks @octocat"',
			'gh pr comment 1 --body "New-Item -ItemType Junction fixed cc @octocat"',
			'git commit -m "docs: explain New-Item @params usage"',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toBeNull();
		}
	});

	// R4: ni is a statement start only after ; { ( | = or &.
	test('ni as an argument word is still not read as New-Item', () => {
		expect(
			dcCheckJunctionCreation(
				'rg "ni -Type j -Value ../outside-4065" src',
				CWD,
			),
		).toBeNull();
	});

	test('a single-letter drive keeps the literal path check', () => {
		const reason = dcCheckJunctionCreation(
			'New-Item -ItemType Junction -Path lnk -Target C:\\Windows',
			CWD,
		);
		expect(reason ?? '').not.toMatch(PROVIDER_REASON);
		expect(reason ?? '').not.toMatch(UNVERIFIABLE_REASON);
	});

	test('a non-link New-Item stays allowed in the repaired and candidate forms', () => {
		for (const command of [
			'powershell -Command "New-Item -ItemType Directory -Path x"',
			"& 'New-Item' -ItemType File -Path x -Value ../outside-4065",
			'New-Item -ItemType Directory -Path x -OutVariable "New-Item"',
			'New-Item \u2013ItemType Directory \u2013Path x',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toBeNull();
		}
	});
});

// PR review C2: words split on whitespace only, so a statement terminator or
// closer glued to an argument (`@p;`, `Junction;`) hid the splat or the link
// type from this function. PowerShell runs `ni @p;echo a` and
// `ni @q|Out-Null` as splatted calls (verified with a Directory hashtable).
describe('New-Item arm - regression: glued terminators (#4065)', () => {
	const OUTSIDE_ANY =
		/^BLOCKED: Junction\/symlink creation targeting path outside working directory: New-Item/;

	test('a splat glued to ; or | is unverifiable', () => {
		for (const command of [
			'New-Item @p; echo done',
			'ni @p|Out-Null',
			"$p=@{ItemType='Junction'}; ni @p;echo done",
			'& {ni @p}',
			// PowerShell rejects a splat in a comma list at parse time, so
			// blocking this is harmless.
			'ni @p,1',
		]) {
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				UNVERIFIABLE_REASON,
			);
		}
	});

	test('a link type glued to a terminator is still a link type', () => {
		for (const command of [
			'New-Item -Path lnk -Target ../outside-4065 -ItemType Junction;',
			'New-Item -Path lnk -Target ../outside-4065 -ItemType:Junction|Out-Null',
			'(ni -Path lnk -Target ../outside-4065 -ItemType Junction)',
		]) {
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(
				OUTSIDE_REASON,
			);
		}
	});

	// Pin: this already blocked, because a relative path starting with `..`
	// (`..;`, `..)`) counts as outside.
	test('a target glued to a terminator stays blocked', () => {
		for (const command of [
			'New-Item -ItemType Junction -Path lnk -Target ..; echo done',
			'(New-Item -ItemType Junction -Path lnk -Target ..)',
			'New-Item -ItemType Junction -Path lnk -Target ..|Out-Null',
		]) {
			expect(dcCheckJunctionCreation(command, CWD) ?? '').toMatch(OUTSIDE_ANY);
		}
	});

	test('in-cwd targets, quoted terminators, and non-link types stay allowed', () => {
		for (const command of [
			'New-Item -ItemType Junction -Path lnk -Target ./sub; echo done',
			"New-Item -ItemType Junction -Path lnk -Target './a;..'",
			'New-Item -ItemType File -Path f; echo done',
			'New-Item -ItemType Directory -Path d|Out-Null',
		]) {
			expect(dcCheckJunctionCreation(command, CWD)).toBeNull();
		}
	});
});
