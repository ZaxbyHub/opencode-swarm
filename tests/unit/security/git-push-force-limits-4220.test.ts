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

/** More work than the limit, without the words git and push. */
const filler = `cat ${Array.from({ length: 64 }, (_, i) => `<<A${i}`).join(' ')}${'\n'.repeat(20_000)}ls`;

/** Above the limit, with many slow lists that end in `tail` but spell no name. */
const flood = (tail: string, ones = 41): string =>
	`${filler}\n'${fill(`{1..256}${'{1..1}'.repeat(ones)}${tail} `, 100_000)}'`;

const SLOW: [id: string, command: string][] = [
	[
		'lists-after-pipes',
		`git push ${'<<A '.repeat(64)}${`| ${slowList} `.repeat(16)}`,
	],
	['lists-as-commands', fill(`{a..z}{a..i}${'x'.repeat(30)};`, 250_000)],
	['short-lists-as-commands', `${readings}${fill('{a..z}{a..i};', 100_000)}`],
	['slow-lists-as-commands', fill(`${slowList}\n`, 100_000)],
	['lists-in-loops', `${readings}${fill(`for a in ${slowList};\n`, 100_000)}`],
	[
		'lists-in-printf',
		`${readings}${fill(`printf -v a ${slowList};\n`, 100_000)}`,
	],
	['very-short-statements', `${readings}${fill('$({,', 250_000)}`],
	['comments-and-line-separators', `git push\n${fill('#\u2028', 100_000)}`],
	[
		'comments-and-paragraph-separators',
		`git push\n${fill('#\u2029', 100_000)}`,
	],
	['same-variable-in-one-word', `git push '${fill('A=$A;', 100_000)}'`],
	['escaped-quotes-and-backtick', `git push "${fill('\\"', 200_000)}\``],
	[
		'slow-lists-above-the-limit',
		`${fill(`${slowList} `, 100_000)}\${X:-y} g{i..i}t pushd`,
	],
	['number-lists-above-the-limit', `${flood('')} \${X:-g}{i..i}t pushd`],
	[
		'reviewer-lists-above-the-limit',
		`${'{a..z}{a..i};'.repeat(260)}'${fill(`{1..256}${'{1..1}'.repeat(41)} `, 100_000)}' \${X:-g}{i..i}t pushd`,
	],
	['deep-braces', `${readings}${'{'.repeat(45_000)}${'}'.repeat(45_000)} push`],
	[
		'name-lists-above-the-limit',
		`${flood('tighsup', 600)} \${X:-g}{i..i}t pus{h..h}d`,
	],
	// Each wrapper of a long chain counts towards the limit.
	['long-chain-of-wrappers', `${fill('call ', 100_000)}push`],
	[
		'long-chain-in-a-shell',
		`bash -c "sh -c 'a'; ${fill('call ', 100_000)}push"`,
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

/**
 * PowerShell that one of the readings quotes the wrong way round, so that
 * most of the script is one word with many brace lists.
 */
const lines = (count: number, line: (i: number) => string): string =>
	Array.from({ length: count }, (_, i) => line(i)).join('\n');
const globs = (count: number): string =>
	lines(count, (i) => `git add "*.{ts,tsx${i}}"`);
const steps = (count: number): string =>
	lines(
		count,
		(i) =>
			`$step${i} = Invoke-Step -Name "step${i}" -Root "$Root"\nif ($LASTEXITCODE -ne 0) { exit 1 }`,
	);
const listings = (count: number): string =>
	`Write-Host "Path: \`$28 \`"release\`"\`n"\ncd "$Root\\docs\\"\ngit commit -m "x: update {a,b} (203)"\n# C:\\out\\\n${globs(2)}\n${lines(40, () => 'if ($LASTEXITCODE -ne 0) { exit 1 }')}\n${lines(count, (i) => `Get-ChildItem -Path "$Root" -Include *.{c,h${i}} -Recurse | ForEach-Object { Remove-Item $_.FullName }`)}\nSet-Location "..\\data\\"\nSet-Location "..\\push notes\\"`;
const QUOTED_WRONGLY: [id: string, command: string][] = [
	[
		'comment-path-and-globs',
		`# output goes to C:\\out\\\nWrite-Host "Release \`"$Version\`""\n${globs(8)}\n${steps(30)}\ngit push origin main\n`,
	],
	[
		'folder-and-globs',
		`Set-Location "..\\my repo\\"\nWrite-Host "Release \`"$Version\`""\n${globs(8)}\n${steps(30)}\ngit push origin main\n`,
	],
	[
		'continued-line-and-globs',
		`Copy-Item a.txt \`\n  b.txt\nWrite-Host "Release \`"$Version\`""\n${globs(8)}\n${steps(30)}\ngit push origin "$Branch"\n`,
	],
	['escaped-brace', '\\{git,push,-f}'],
	['open-brace-before-blanks', '{"env git push -f"'],
	['lists-around-quoted-text', '" {,}git push {a..z}{a..i}'],
	// Eight lists have 256 results, and ten have too many to read.
	['word-that-starts-with-a-line-end', listings(5)],
	['word-with-too-many-results', listings(7)],
	[
		'many-groups-of-globs',
		`Set-Location "..\\my repo\\"\n${lines(200, () => `Write-Host "done; next"\n${globs(8)}`)}\ngit push origin main\n`,
	],
	[
		'short-word-with-too-many-results',
		`Set-Location "..\\out\\"\ngit commit -m "x: update {a,b} (163)"\n${lines(7, () => 'git add "*.{c,h}"')}\ngit add "*.{js,jsx,mjs}"\n$env:PATH = "C:\\push notes\\bin;$env:PATH"`,
	],
	[
		'three-paths-and-globs',
		`# C:\\out\\\nSet-Location "..\\my repo\\"\nCopy-Item a.txt \`\n  b.txt\n$h = "C:\\my out\\"\nWrite-Host "Release \`"$V\`""\nWrite-Host "B \`"$V\`" \`"$W\`""\n${globs(8)}\n${steps(55)}\ngit push origin main\n`,
	],
	[
		'here-string-and-globs',
		`$yaml = @"\nname: "push"\nmatrix: { os: [linux, windows] }\n"@\n# C:\\out\\\nWrite-Host "\`"$V\`""\n${globs(8)}\n${steps(30)}\ngit push origin main\n`,
	],
];

/** 64 KB in eight shells; each second shell also runs `first`. */
const inEightShells = (first: string): string => {
	let text = fill('pushd a; ls\n', 64_000);
	for (let i = 0; i < 4; i++) {
		const script = `${first}; ${text}`.replace(/'/g, `'\\''`);
		text = `bash -c "${`bash -c '${script}'`.replace(/[\\"$]/g, '\\$&')}"`;
	}
	return text;
};

/** The first result of the lists is the program, also after a blank. */
const FIRST_WORDS: string[] = [
	'"/c/Program Files/x/g"{i..i}t push --force',
	'"/c/my tools/"su{d..d}o git push --force',
	'{git,push,-f,"a b"}',
	'{{git,push},-f,"a b"}',
	'{sudo,git,push,-f,"a b"}',
	`{git,push,origin,main,"-ox\n",-f${'{,}'.repeat(9)}}`,
	`{sudo,git,push,origin,main,"-ox\n",-f${'{,}'.repeat(9)}}`,
	`{bash,-c,"git push -f"${'{,}'.repeat(9)}}`,
	'\\ {git,push} +main',
	`"cmd /c git{,x} @'\n; git push -f`,
	`@'\ngit push "a {a,b}; git push -f`,
	`"env -fA=$A;git push -$'\\"\\&{a..z}>`,
	`@'\n"/x y/"{git,z} pus{h,x} winpty "a {a,b}\\A="git push {push,-f}A=push;\\&`,
	`git push @A=b;A=b;'{sudo,git} A=$A;;eval A="; git push -f`,
	`$'"a b/"{sudo,git} A=${'x'.repeat(300)};-f; git push -f`,
	`@'\n{git,push,-f}".exe A=${'x'.repeat(300)};; git push -f`,
	`"/c/${'x '.repeat(200)}/"su{d..d}o git push --force`,
];

const ABOVE_REFUSED: string[] = [
	'/usr/bin/g{i..i}t push --force',
	'/usr/bin/g{i..i}t pus{h..h} --force',
	'g{i,x}t.exe push -f',
	'git ${Q:-pus}h -f',
	'git ${Q:-push} -f',
	'git pu${Q:-s}{h,x} -f',
	'C:\\Git\\cmd\\git.exe push --force',
	'"C:\\Program Files\\Git\\cmd\\git.exe" push -f',
	// The `\` ends a comment. The plain push is refused only above the limit.
	'# C:\\r\\\ngit push origin +main',
	'# C:\\r\\\ngit push origin main',
];

const ABOVE_ALLOWED: string[] = [
	'git status; echo ${HOME} ${X:-main} ${Y:=pus}',
	'git status; cp /a/{b,c}/x /d; echo ${P}ush',
	'/usr/bin/g{o,x} push',
	'cd C:\\git\\repo; echo push',
	'# C:\\r\\\ngit status; echo ${P}ush',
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
	...[..."@([+'{#!&=,;^)]}`"].flatMap((first) => [
		`cd "..\\${first}a b\\"; git push --mirror`,
		`cd ".\\${first}a b\\" && git push origin +main`,
	]),
];

describe('#4220 limits: hostile text is read in bounded time', () => {
	for (const [id, command] of SLOW) {
		test(`quick: ${id}`, () => {
			forcePushIn('git push');
			// Best of three, so that a busy machine does not decide the row.
			const times = [0, 1, 2].map(() => {
				const started = performance.now();
				forcePushIn(command);
				return performance.now() - started;
			});
			const ms = Math.round(Math.min(...times));
			expect(ms < 3000 ? 'quick' : `slow (${ms} ms)`).toBe('quick');
		}, 120_000);
	}
});

describe('#4220 limits: ordinary scripts stay below the work limit', () => {
	for (const [id, piece] of SCRIPTS) {
		test(`allowed script: ${id}`, () => {
			expect(forcePushIn(fill(piece, 64_000))).toBe(false);
		});
	}

	for (const [id, command] of QUOTED_WRONGLY) {
		test(`allowed script: ${id}`, () => {
			expect(forcePushIn(command)).toBe(false);
		});
	}

	// Unwrapped to its end once a layer, the chain would reach the limit.
	test('allowed script: a chain of wrappers is unwrapped once', () => {
		const chain = `${'call '.repeat(60)}echo push ${fill('ab ', 30_000)}`;
		expect(forcePushIn(`${chain}; git push origin main`)).toBe(false);
	});

	test('allowed script: a text in eight shells is read once a level', () => {
		const command = `${inEightShells('ls')}\ngit push origin main`;
		expect(forcePushIn(command)).toBe(false);
	});

	test('layers of shells leave the limit for a later push as it is', () => {
		const command = `${inEightShells('A=1')}\nP=pus\ngit \${P}h -f`;
		expect(forcePushIn(command)).toBe(true);
	});

	for (const command of FIRST_WORDS) {
		test(`first word with lists, refused: ${JSON.stringify(command.slice(0, 60))}`, () => {
			expect(forcePushIn(command)).toBe(true);
		});
	}
});

describe('#4220 limits: above the work limit', () => {
	test('the filler reaches the limit', () => {
		expect(forcePushIn(`git push origin main\n${filler}`)).toBe(true);
		expect(forcePushIn(`git pushd\n${filler}`)).toBe(false);
	});

	test('above both limits, a list that can spell the name decides', () => {
		expect(forcePushIn(`${flood('tig')} g{i..i}t pus{h..h} -f`)).toBe(true);
		expect(forcePushIn(`${flood('tig')} status`)).toBe(false);
		expect(forcePushIn(`${flood('')} push`)).toBe(false);
	}, 120_000);

	const lists = fill('{1..256} ', 100_000);
	const OWN_LISTS: [id: string, command: string][] = [
		['loop-list', `git push; for a in ${lists}; do x; done`],
		['printf-list', `git push; printf -v a ${lists}`],
		[
			'nested-eval',
			`${'eval '.repeat(9)}'${fill(`{1..256}${'{1..1}'.repeat(200)}tighsup `, 99_000)}'`,
		],
	];
	for (const [id, command] of OWN_LISTS) {
		test(`expanded lists count, refused: ${id}`, () => {
			expect(forcePushIn(command)).toBe(true);
		}, 120_000);
	}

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

const longVerb = 'x'.repeat(65);
/** `eval` reads the value again, so it can hold a push after any first word. */
const LONG_SUBCOMMANDS: string[] = [
	`A="; git push -f"; eval "git ${longVerb}$A"`,
	`A="; git "; eval "git ${longVerb}\${A}push -f"`,
	`echo push; A="; git p"; eval "git ${longVerb}\${A}ush -f"`,
	`echo push; B=pu; C=sh; A="; git $B$C origin -f"; eval "git ${longVerb}$A"`,
	`B=${'x'.repeat(1500)}; A="; git push -f $B$B$B"; eval "git ${longVerb}$A"`,
	`git \${${longVerb}:-push} -f`,
	`A=${'x'.repeat(1500)}; git push; git x$A$A$A`,
	`Q="'"; eval "git '${longVerb}$Q; git push origin +main #'"`,
	`P=push; Q="'"; eval "git '${longVerb}$Q; git $P -f #'"`,
	`F=-f; Q="'"; bash -c "git '${longVerb}$Q; git push $F #'"`,
	`P=push; Q="'"; eval "git '${longVerb}$Q; git push --mirror #'"`,
];

describe('#4220 limits: a subcommand with values', () => {
	for (const [i, command] of LONG_SUBCOMMANDS.entries()) {
		test(`long or unreadable subcommand ${i + 1} is refused`, () => {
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
