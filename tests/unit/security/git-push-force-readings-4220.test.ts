/**
 * #4220: text that one shell reads in another way than the push reader did.
 *
 * - A backslash before a line end or `&` is part of a Windows path.
 * - A `#` or `$'` after a character that belongs to a word is plain text.
 * - A brace list or range can hold letters of `git` and `push`.
 * - Limits (depth, results of a list) end in a refusal, not in "allowed".
 * - A script goes on after a shell that it starts.
 *
 * Commands are only passed as text to the reader.
 */
import { describe, expect, test } from 'bun:test';
import { forcePushIn } from '../../../src/security/git-force-push';

const PUSH = 'git push origin +main';
const longList = `{git,push,origin,+main${',-v'.repeat(260)}}`;

/** A shell script whose first command is a shell; `push` stands after it. */
const BEHIND_SHELL: [id: string, script: (push: string) => string][] = [
	['script', (push) => `bash -c "script -qc 'echo a' /dev/null; ${push}"`],
	['csh', (push) => `bash -c "csh -c 'source setup.csh && make' && ${push}"`],
	['tcsh-in-sudo', (push) => `sudo bash -c "tcsh -c 'make' && ${push}"`],
	['bash', (push) => `bash -c "bash -c 'echo a'; ${push}"`],
	['sudo-sh', (push) => `bash -c "sudo sh -c 'ls; pwd'; ${push}"`],
];
const behindShell = (id: string, push: string): [string, string][] =>
	BEHIND_SHELL.map(([shell, script]) => [`${id}-${shell}`, script(push)]);

const REFUSED: [id: string, command: string][] = [
	// The line end is not joined to the next line.
	['comment-ends-in-backslash', `# in C:\\repo\\\n${PUSH}`],
	['even-backslashes', `echo a\\\\\n${PUSH}`],
	['three-backslashes', `echo a\\\\\\\n${PUSH}`],
	['backslash-crlf', `echo a\\\r\n${PUSH}`],
	['cd-ends-in-backslash', `cd C:\\repo\\\n${PUSH}`],
	['cd-crlf', `cd C:\\repo\\\r\n${PUSH}\r\n`],
	['comment-then-continued-push', `# C:\\repo\\\ngit push origin \\\n  +main`],
	['long-continuation', `git push \\\n  -o a\\&b \\\n  origin +main`],
	// `"..\repo\"` closes on Windows.
	['parent-path', `cd "..\\my repo\\" && ${PUSH} && cd "..\\b\\"`],
	['dot-path', `cd ".\\my repo\\" && ${PUSH} && cd ".\\b\\"`],
	['parent-path-only', `cd "..\\" && ${PUSH} && cd "..\\"`],
	[
		'parent-path-caret',
		`cd "sub dir\\" && cd "..\\a\\" && cd "..\\^b\\" && ${PUSH}`,
	],
	['drive-only', `cd "C:\\" && ${PUSH} && cd "D:\\"`],
	[
		'escaped-quote-then-drive-path',
		`echo "..\\a\\" b"; cd "C:\\x y\\"; ${PUSH}`,
	],
	['unc-path', `cd "\\\\srv\\a b\\" && ${PUSH} && cd "\\\\srv\\c\\"`],
	// cmd ends the statement at `&`, bash does not.
	['path-then-ampersand', `cd C:\\repo\\& ${PUSH}`],
	// cmd reads no quote at an apostrophe.
	['apostrophe-path', `C:\\O'Brien\\run.cmd a & ${PUSH} & echo {a,}`],
	['escaped-ampersand-option', 'git push -o a\\&b origin +main'],
	['escaped-ampersand-url', 'git push https://h/x\\&y +main'],
	// `#` inside a word.
	['hash-after-escaped-blank', `echo a\\ # ; ${PUSH}`],
	['hash-after-escaped-semicolon', `echo a\\;# ; ${PUSH}`],
	['hash-after-escaped-parenthesis', `echo \\(# ; ${PUSH}`],
	['hash-after-substitution', `echo $(date)# ; ${PUSH}`],
	['hash-after-no-break-space', `echo a\u00a0# ; ${PUSH}`],
	['hash-after-lone-cr', `echo a\r# ; ${PUSH}`],
	// The same text is a comment on Windows; its apostrophe opens no quote.
	['comment-after-path', `cd C:\\repo\\ # it's here\n${PUSH}`],
	['comment-after-path-semicolon', `cd C:\\repo\\;# it's here\n${PUSH}`],
	['comment-after-no-break-space', `ls a\u00a0# it's here\n${PUSH}`],
	['comment-after-glued-substitution', `echo $(date)# it's here\n${PUSH}`],
	['comment-after-path-parenthesis', `(ls C:\\repo\\)# it's here\n${PUSH}`],
	// Real comments.
	['comment-after-group', `(ls)# it's here\n${PUSH}`],
	['comment-after-semicolon', `ls;# it's here\n${PUSH}`],
	['comment-in-first-place', `# it's here\n${PUSH}`],
	['comment-after-crlf', `ls\r\n# it's here\r\n${PUSH}`],
	// `$'` opens an ANSI-C string only after a `$` that stands for itself.
	['quote-after-escaped-dollar', `echo \\$'a\\'; ${PUSH}; echo 'b'`],
	['quote-after-process-id', `echo $$'a\\'; ${PUSH}; echo 'b'`],
	['ansi-c-string', `echo $'it\\'s'; ${PUSH}`],
	['cmd-text-with-dollars', `echo $$'a\\'b' & ${PUSH}`],
	['ansi-c-string-after-process-id', `echo $$$'it\\'s'; ${PUSH}`],
	// More nested carriers than the reader follows.
	['eight-carriers', `${'winpty '.repeat(8)}${PUSH}`],
	['nine-carriers', `${'winpty '.repeat(9)}${PUSH}`],
	['many-carriers', `${'sudo env '.repeat(12)}${PUSH}`],
	// Lists and ranges inside the words.
	['range-in-push', 'git pu{s..s}h --force'],
	['range-first-in-push', 'git {p..p}ush --force'],
	['list-in-push', 'git p{ush,x} --force origin main'],
	['list-first-in-push', 'git {p,x}ush origin +main'],
	['ranges-in-both-words', 'g{i..i}t pus{h..h} origin +main'],
	['ranges-in-both-words-early', 'g{i..i}t pu{s..s}h origin +main'],
	['command-word-over-the-limit', longList],
	['command-word-over-the-limit-later', `cd x && ${longList}`],
	// A redirect before the shell that reads the here-document.
	['redirect-then-shell', `2>/dev/null bash <<'EOF'\n${PUSH}\nEOF`],
	['redirect-to-file-then-shell', `>out.log bash <<'EOF'\n${PUSH}\nEOF`],
	['redirect-then-sudo-shell', `2>x sudo bash <<'EOF'\n${PUSH}\nEOF`],
	...behindShell('refspec-behind', PUSH),
	...behindShell('mirror-behind', 'git push --mirror'),
];

const ALLOWED: [id: string, command: string][] = [
	['message-with-continuation', `git commit -m "a \\\n${PUSH}"`],
	['continued-options', `gh pr create \\\n  --title x \\\n  --body "${PUSH}"`],
	['continued-fetch', 'git fetch origin \\\n  +refs/heads/*:refs/x/*'],
	['continued-push', 'git push \\\n  -u origin \\\n  main'],
	['heredoc-then-continuation', `cat <<'EOF' \\\n  > n.md\n${PUSH}\nEOF`],
	['message-with-quoted-paths', `git commit -m "say \\"..\\" ; ${PUSH}"`],
	[
		'message-with-heading',
		`git commit -m "fix: x\n\n# Notes" \\\n  -m "refuse; ${PUSH}"`,
	],
	['parent-path-plain', 'cd "..\\my repo\\" && git push origin main'],
	['message-with-paths', `git commit -m "move ..\\a to .\\b; ${PUSH}"`],
	['escaped-ampersand-plain', 'curl https://h/x?a=1\\&b=2; git push'],
	['escaped-ampersand-text', `rg foo\\&git\\ push\\ origin\\ +main`],
	['comment', `ls # ${PUSH}`],
	['comment-tab', `ls\t# ${PUSH}`],
	['comment-after-group', `(ls)# ; ${PUSH}`],
	['comment-after-semicolon', `ls;# ; ${PUSH}`],
	['comment-after-substitution', `echo $(date) # ; ${PUSH}`],
	['comment-in-first-place', `# ; ${PUSH}`],
	['comment-after-even-backslashes', `dir C:\\\\x\\\\ # ; ${PUSH}`],
	['ansi-c-text', `echo $'it\\'s; ${PUSH}'`],
	['plain-quote-after-escaped-dollar', `echo \\$'a; ${PUSH}'`],
	['nine-carriers-status', `${'winpty '.repeat(9)}git status`],
	['nine-carriers-text', `${'winpty '.repeat(8)}echo "${PUSH}"`],
	['pull-list', 'git pu{ll,x} origin +main'],
	['other-lists', 'git {status,log}; git add src/{a,b}.ts +x'],
	['destructuring', 'const {a,b} = x; git status; echo {c,d} +main'],
	['long-list-of-files', 'touch git/push/f{1..300}.txt'],
	['long-list-command', `{echo,git,x${',y'.repeat(260)}}`],
	['long-list-before-open-quote', `${'{e,f}'.repeat(9)}'s; git push`],
	['redirect-then-cat', `>n.md cat <<'EOF'\n${PUSH}\nEOF`],
	['redirect-then-tee', `2>/dev/null tee n.md <<'EOF'\n${PUSH}\nEOF`],
	...behindShell('plain-behind', 'git push origin main'),
	...behindShell('lease-behind', 'git push --force-with-lease'),
];

describe('#4220 readings: forced pushes are refused', () => {
	for (const [id, command] of REFUSED) {
		test(`refused: ${id}`, () => {
			expect(forcePushIn(command)).toBe(true);
		});
	}
});

describe('#4220 readings: ordinary commands stay allowed', () => {
	for (const [id, command] of ALLOWED) {
		test(`allowed: ${id}`, () => {
			expect(forcePushIn(command)).toBe(false);
		});
	}
});

const fill = (line: string): string =>
	line.repeat(Math.floor(64_000 / line.length));

describe('#4220 readings: the reader is bounded', () => {
	const inputs: [id: string, command: string][] = [
		['backslash-run', `git push ${'\\'.repeat(60_000)}`],
		['backslash-line-ends', `git push ${'\\\n'.repeat(30_000)}`],
		['escaped-blanks-and-hashes', `git push ${'\\ #'.repeat(20_000)}`],
		['open-braces', `git pus${'{'.repeat(60_000)},`],
		['open-braces-then-open-quote', `${'{'.repeat(60_000)}'push`],
		['open-substitutions', `git push ${'$('.repeat(30_000)})#`],
		['comment-lines', `git push\n${'# \\ '.repeat(15_000)}`],
		['commas-in-a-list', `git pus{${','.repeat(60_000)}`],
		['lists-in-words', `git ${'p{ush,x} '.repeat(7_000)}`],
		['dollar-quotes', `git push ${"$'".repeat(30_000)}`],
		['dollar-run', `git push ${'$'.repeat(60_000)}`],
		['open-windows-strings', `git push ${'"..\\'.repeat(15_000)}`],
	];
	for (const [id, command] of inputs) {
		test(`bounded: ${id}`, () => {
			forcePushIn('git push');
			// Best of two, so that a busy machine does not decide the row.
			const times = [0, 1].map(() => {
				const started = performance.now();
				forcePushIn(command);
				return performance.now() - started;
			});
			const ms = Math.round(Math.min(...times));
			expect(ms < 1000 ? 'bounded' : `slow (${ms} ms)`).toBe('bounded');
		});
	}

	// These stay below the work cap, or it would refuse them.
	const scripts: [id: string, command: string][] = [
		[
			'script-with-continuations',
			fill('docker run --rm \\\n  -v a:b \\\n  img x\ngit push origin main\n'),
		],
		[
			'script-with-lists',
			fill('const {a,b} = x({c,d});\ngit status\ngit push origin main\n'),
		],
		[
			'script-with-windows-paths',
			fill('cd "..\\a b\\"\ncopy C:\\x\\ D:\\y\\\ngit push origin main\n'),
		],
	];
	for (const [id, command] of scripts) {
		test(`allowed: ${id}`, () => {
			expect(forcePushIn(command)).toBe(false);
		});
	}
});
