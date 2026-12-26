/**
 * #4220: the time and the limits of the push reader.
 *
 * - Every loop and expansion counts towards one work limit, so that no text
 *   of the size of a command takes seconds.
 * - Above that limit a text that holds `git` and `push` is refused, also when
 *   a path, a brace list or a default value spells them.
 * - A quoted string that only looks like a Windows path is not closed early.
 *
 * Commands are only passed as text to the reader.
 */
import { describe, expect, test } from 'bun:test';
import { forcePushIn } from '../../../src/security/git-force-push';

/** `piece` as often as it fits in `size` characters. */
const fill = (piece: string, size: number): string =>
	piece.repeat(Math.floor(size / piece.length));

const eightLists = '{a,b}'.repeat(8); // 256 results
const slowList = `${eightLists}${'{a..a}'.repeat(320)}`;

/** A first line that gives the text after it several readings. */
const readings =
	': \\& "c:\\a\\" "..\\b\\" \\\n: `\n: `\n: "a`"b`"c"\n# c:\\a\\\necho $(x)#\n';

const SLOW: [id: string, command: string][] = [
	[
		'lists-after-pipes',
		`git push ${'<<A '.repeat(64)}${`| ${slowList} `.repeat(16)}`,
	],
	['lists-as-commands', fill(`{a..z}{a..i}${'x'.repeat(30)};`, 100_000)],
	['short-lists-as-commands', `${readings}${fill('{a..z}{a..i};', 100_000)}`],
	['slow-lists-as-commands', fill(`${slowList}\n`, 100_000)],
	['lists-in-loops', `${readings}${fill(`for a in ${slowList};\n`, 100_000)}`],
	[
		'lists-in-printf',
		`${readings}${fill(`printf -v a ${slowList};\n`, 100_000)}`,
	],
	['very-short-statements', `${readings}${fill('$({a,', 100_000)}`],
	['comments-and-line-separators', `git push\n${fill('#\u2028', 100_000)}`],
	[
		'comments-and-paragraph-separators',
		`git push\n${fill('#\u2029', 100_000)}`,
	],
	['same-variable-in-one-word', `git push '${fill('A=$A;', 100_000)}'`],
	['escaped-quotes-and-backtick', `git push "${fill('\\"', 100_000)}\``],
	// Above the work limit, lists of more than 256 characters are not expanded.
	[
		'slow-lists-above-the-limit',
		`${fill(`${slowList} `, 100_000)}\${X:-y} g{i..i}t pushd`,
	],
];

/** Ordinary scripts of 64 KB with a plain push stay below the work limit. */
const SCRIPTS: [id: string, piece: string][] = [
	[
		'loops-and-lists',
		'for i in {1..200}; do echo "$i"; done\nmkdir -p a/{b,c,d}/{e,f}\ngit push origin main\n',
	],
	[
		'powershell-escapes',
		'Write-Host "a `"b`" c`n"; $x = "d `$y `"z`""\ngit push origin main\n',
	],
	[
		'carriers',
		'sudo env A=1 bash -c "echo {a,b}; ls | xargs -n1 echo"\ngit push origin main\n',
	],
];

/** More work than the limit, without the words git and push. */
const filler = `cat ${Array.from({ length: 64 }, (_, i) => `<<A${i}`).join(' ')}${'\n'.repeat(20_000)}ls`;

const ABOVE_REFUSED: string[] = [
	'/usr/bin/g{i..i}t push --force',
	'/usr/bin/g{i..i}t pus{h..h} --force',
	'g{i,x}t.exe push -f',
	'git ${Q:-pus}h -f',
	'git ${Q:-push} -f',
	'git pu${Q:-s}{h,x} -f',
	'C:\\Git\\cmd\\git.exe push --force',
	'"C:\\Program Files\\Git\\cmd\\git.exe" push -f',
];

const ABOVE_ALLOWED: string[] = [
	'git status; echo ${HOME} ${X:-main} ${Y:=pus}',
	'git status; cp /a/{b,c}/x /d; echo ${P}ush',
	'/usr/bin/g{o,x} push',
	'cd C:\\git\\repo; echo push',
];

const QUOTED_PATHS_ALLOWED: string[] = [
	'rg "\\\\s\\"(git push --force)\\"" docs',
	'echo ".\\x \\"a\\" | git push --force"',
	'rg "\\\\(\\" | git push --force"',
	'echo "\\\\"; git push origin main',
];

const QUOTED_PATHS_REFUSED: string[] = [
	'cd "..\\a b\\"; git push -f && cd ".\\c\\"',
	'cd "..\\..\\a b\\" && git push -f',
	'(cd "\\\\host\\c$\\") && git push -f; cd "..\\"',
	'type "..\\a b\\">nul && git push -f',
	'type "..\\a b\\"<x && git push -f',
];

describe('#4220 limits: hostile text is read in bounded time', () => {
	for (const [id, command] of SLOW) {
		test(`quick: ${id}`, () => {
			forcePushIn('git push');
			// Best of two, so that a busy machine does not decide the row.
			const times = [0, 1].map(() => {
				const started = performance.now();
				forcePushIn(command);
				return performance.now() - started;
			});
			const ms = Math.round(Math.min(...times));
			expect(ms < 2000 ? 'quick' : `slow (${ms} ms)`).toBe('quick');
		}, 120_000);
	}
});

describe('#4220 limits: ordinary scripts stay below the work limit', () => {
	for (const [id, piece] of SCRIPTS) {
		test(`allowed script: ${id}`, () => {
			expect(forcePushIn(fill(piece, 64_000))).toBe(false);
		});
	}
});

describe('#4220 limits: above the work limit', () => {
	test('the filler reaches the limit', () => {
		expect(forcePushIn(`git push origin main\n${filler}`)).toBe(true);
		expect(forcePushIn(`git pushd\n${filler}`)).toBe(false);
	});

	for (const command of ABOVE_REFUSED) {
		test(`above the limit, refused: ${command}`, () => {
			expect(forcePushIn(`${command}\n${filler}`)).toBe(true);
		});
	}

	for (const command of ABOVE_ALLOWED) {
		test(`above the limit, allowed: ${command}`, () => {
			expect(forcePushIn(`${command}\n${filler}`)).toBe(false);
		});
	}
});

describe('#4220 limits: a value that is too long to read', () => {
	// `$A` is also replaced at the start of `$AB`.
	for (const word of ['$A$A$A$A', '$A$AB$AB$AB']) {
		test(`too long, refused: ${word}`, () => {
			const command = `A=${'x'.repeat(2000)}; git push origin ${word}`;
			expect(forcePushIn(command)).toBe(true);
		});
	}
});

describe('#4220 limits: quoted text and Windows paths', () => {
	for (const command of QUOTED_PATHS_ALLOWED) {
		test(`quoted text, allowed: ${command}`, () => {
			expect(forcePushIn(command)).toBe(false);
		});
	}

	for (const command of QUOTED_PATHS_REFUSED) {
		test(`quoted path, refused: ${command}`, () => {
			expect(forcePushIn(command)).toBe(true);
		});
	}
});
