/**
 * Which variables a shell command changes, read from its text, for the
 * human-only check (human-only-command.ts).
 */

import type { ShellWord } from './command-carriers';

// ---------------------------------------------------------------------------
// Variables that a builtin names
// ---------------------------------------------------------------------------

interface Options {
	letters: string;
	/** The value of each letter that takes one. */
	valued: Map<string, ShellWord>;
	operands: ShellWord[];
}

function readOptions(
	args: readonly ShellWord[],
	lettersWithValue: string,
): Options {
	const valued = new Map<string, ShellWord>();
	let letters = '';
	let i = 0;
	for (; i < args.length; i++) {
		const { word } = args[i] as ShellWord;
		if (!/^-\w/.test(word)) break;
		const at = [...word].findIndex(
			(c, n) => n > 0 && lettersWithValue.includes(c),
		);
		letters += at === -1 ? word.slice(1) : word.slice(1, at + 1);
		if (at === -1) continue;
		const glued = word.slice(at + 1);
		const value = glued === '' ? args[++i] : { word: glued, raw: glued };
		if (value !== undefined) valued.set(word[at] as string, value);
	}
	if (args[i]?.word === '--') i++;
	return { letters, valued, operands: args.slice(i) };
}

/**
 * The words that name a variable which the builtin `name` sets, removes, hides
 * or stops to export. `NAME=value` arguments are not included.
 */
export function namesChangedByBuiltin(
	name: string,
	args: readonly ShellWord[],
): ShellWord[] {
	const present = (word: ShellWord | undefined) => (word ? [word] : []);
	switch (name) {
		case 'unset': {
			const { letters, operands } = readOptions(args, '');
			return letters.includes('f') ? [] : operands;
		}
		case 'for':
		case 'select':
			return args.slice(0, 1);
		case 'read': {
			const { valued, operands } = readOptions(args, 'adinNptu');
			return [...present(valued.get('a')), ...operands];
		}
		case 'mapfile':
		case 'readarray':
			return readOptions(args, 'dnOsuCc').operands.slice(0, 1);
		case 'getopts':
			return args.slice(1, 2);
		case 'printf':
			return present(readOptions(args, 'v').valued.get('v'));
		case 'wait':
			return present(readOptions(args, 'p').valued.get('p'));
		case 'export':
		case 'declare':
		case 'typeset':
		case 'local':
		case 'readonly':
			return namesOfDeclaration(name, args);
		default:
			return [];
	}
}

function namesOfDeclaration(
	name: string,
	args: readonly ShellWord[],
): ShellWord[] {
	const options = args.filter(({ word }) => /^[-+]\w/.test(word));
	const names = args.filter(({ word }) => !/^[-+]/.test(word));
	const plain = names.filter(({ word }) => !word.includes('='));
	const has = (letter: string) =>
		options.some(({ word }) => word.startsWith('-') && word.includes(letter));
	if (has('n')) {
		// `export -n NAME`; `declare -n ref=NAME` makes `ref` another name of it.
		const targets = names
			.filter(({ word }) => word.includes('='))
			.map(({ word }) => word.slice(word.indexOf('=') + 1))
			.map((word) => ({ word, raw: word }));
		return [...plain, ...targets];
	}
	const stopsExport = options.some(({ word }) => /^\+\w*x/.test(word));
	// In a function, a declaration without a value hides the outer variable.
	const canHide =
		/^(?:declare|typeset|local)$/.test(name) && !['p', 'f', 'F', 'x'].some(has);
	return stopsExport || canHide ? plain : [];
}

const SETTING_BUILTIN =
	/^(?:for|select|read|mapfile|readarray|getopts|unset|wait|printf|declare|typeset|local)$/;
const MAX_BUILTINS = 64; // words of one statement that can be a builtin

/**
 * The variables that builtins in `statements` set, remove or convert, or null
 * when that can be any variable. The words are read as bash makes them, so
 * `\read c`, `read -ac` and `printf -vc` count. Where a builtin stands is not
 * checked: `command read c` and `echo read c` both name `c`.
 */
export function namesSetByBuiltins(
	statements: readonly ShellWord[][],
): Set<string> | null {
	const names = new Set<string>();
	for (const words of statements) {
		let count = 0;
		for (let i = 0; i < words.length; i++) {
			const { word } = words[i] as ShellWord;
			if (!SETTING_BUILTIN.test(word)) continue;
			if (++count > MAX_BUILTINS) return null;
			const args = words.slice(i + 1);
			const isDeclaration = /^(?:declare|typeset|local)$/.test(word);
			// `-n` makes another name of a variable; `-l`, `-u`, `-c` and `-i`
			// convert each value. `local c` alone does not matter: a later
			// assignment gives the value.
			if (isDeclaration && args.some((a) => /^-\w*n/.test(a.word))) return null;
			const isConverting = args.some((a) => /^-\w*[cilu]/.test(a.word));
			if (isDeclaration && !isConverting) continue;
			for (const name of isDeclaration
				? args
				: namesChangedByBuiltin(word, args)) {
				const target = name.word.split('=', 1)[0] as string;
				if (/[$`]/.test(target)) return null;
				for (const m of target.matchAll(/[A-Za-z_]\w*/g)) names.add(m[0]);
			}
		}
	}
	return names;
}

// ---------------------------------------------------------------------------
// Variables whose last assigned value is not what `$NAME` yields
// ---------------------------------------------------------------------------

const ASSIGNED =
	/(?:^|[\s;&|(]|\s-(?:\w*c|-c\w*)[\s=]*["'])([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|()]*))/g;
/** The quoted script of `bash -c '...'`: a value set there is lost behind it. */
const SCRIPT =
	/\s-(?:\w*c|-c\w*)[\s=]*(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*')/g;
/** After an assignment: a command, so that the value holds for it only. */
const COMMAND_FOLLOWS = /[ \t]+(?![\d<>#]|[A-Za-z_]\w*=)[^\s;&|)]/y;
/** `NAME+=`, `NAME[0]=`, `NAME=(`, and a value that goes on after its quotes. */
const PARTLY_ASSIGNED =
	/(?:^|[\s;&|({'"])([A-Za-z_]\w*)(?:\+=|\[[^\]\s]*\]\+?=|=\(|=(?:"[^"]*"|'[^']*')(?=[^\s;&|()<>]))/g;
/** `${NAME:=value}`. */
const DEFAULT_ASSIGNED = /\$\{([A-Za-z_]\w*):?=/g;
/** Builtins that set or convert the variables which their arguments name. */
const SET_BY_BUILTIN =
	/(?:^|[\s;&|({'"])(?:(for|select|printf\s+-v)|read|mapfile|readarray|getopts|unset|wait|(eval|trap)|((?:declare|typeset|local)\s+-(?=\w*n)\w+)|(?:declare|typeset|local)\s+-(?=\w*[cilu])\w+)[ \t]+([^;&|\n]*)/g;
/** `"NAME"=value`, `NA\ME=value`: the harvest does not read such a name. */
const QUOTED_NAME = /(?:^|[\s;&|(])([\w"'\\]+)\+?=/g;
/** What can skip an assignment or run it later. */
const BRANCHES =
	/\||&&|(?:^|[^<>&])&(?![>&])|(?:^|[\s;(){}])(?:for|while|until|select|if|case|function|trap)\s|(?:^|[;\n])[ \t]*[({]|\([ \t]*\)/;

const isBalanced = (text: string, quote: string): boolean =>
	text.split(quote).length % 2 === 1;

/**
 * A test for the variables of `command` whose `$NAME` yields the last assigned
 * value. The others are set in part or by a builtin, or a condition selects
 * one of their values. `setByBuiltins` comes from `namesSetByBuiltins`.
 * `isHarmless` tells for a value that such a choice does not matter.
 */
export function readableVariables(
	command: string,
	setByBuiltins: ReadonlySet<string> | null,
	isHarmless: (value: string) => boolean,
): (name: string) => boolean {
	if (setByBuiltins === null) return () => false;
	const text = command.replace(/\\\r?\n/g, '');
	const unreadable = new Set(setByBuiltins);
	const addNames = (part: string) => {
		for (const m of part.matchAll(/(?:^|[^\w$])([A-Za-z_]\w*)/g)) {
			unreadable.add(m[1] as string);
		}
	};
	for (const pattern of [PARTLY_ASSIGNED, DEFAULT_ASSIGNED]) {
		for (const m of text.matchAll(pattern)) unreadable.add(m[1] as string);
	}
	for (const m of text.matchAll(SET_BY_BUILTIN)) {
		const args = m[4] as string;
		const names = m[1] === undefined ? args : (args.split(/\s/, 1)[0] ?? '');
		// Another name of a variable, or a computed name, can be any variable.
		const isComputed = m[2] === undefined && /(?:^|\s)["']?\w*\$/.test(names);
		if (m[3] !== undefined || isComputed) return () => false;
		addNames(names);
	}
	for (const m of text.matchAll(QUOTED_NAME)) {
		const written = m[1] as string;
		if (!/["'\\]/.test(written)) continue;
		// `echo "NAME=$NAME"` opens a quote there and assigns nothing.
		if (isBalanced(written, '"') && isBalanced(written, "'")) {
			addNames(written.replace(/["'\\]/g, ''));
		}
	}
	addMixedValues(text, isHarmless, unreadable);
	return (name) => !unreadable.has(name);
}

/** The variables with several values of which the last one is not certain. */
function addMixedValues(
	text: string,
	isHarmless: (value: string) => boolean,
	unreadable: Set<string>,
): void {
	const seen = new Map<
		string,
		{ last: string; isMixed: boolean; isHarmless: boolean; isBrief: boolean }
	>();
	const scripts = [...text.matchAll(SCRIPT)].map((m) => ({
		start: m.index,
		end: m.index + m[0].length,
	}));
	let at = 0;
	for (const m of text.matchAll(ASSIGNED)) {
		const name = m[1] as string;
		while ((scripts[at]?.end ?? Infinity) <= m.index) at += 1;
		const isInScript = (scripts[at]?.start ?? Infinity) <= m.index;
		const written = m[2] ?? m[3] ?? m[4] ?? '';
		const value = isInScript ? written.replace(/["']$/, '') : written;
		COMMAND_FOLLOWS.lastIndex = m.index + m[0].length;
		const isBrief = isInScript || COMMAND_FOLLOWS.test(text);
		const before = seen.get(name);
		seen.set(name, {
			last: value,
			isMixed:
				before !== undefined && (before.isMixed || before.last !== value),
			isHarmless: (before?.isHarmless ?? true) && isHarmless(value),
			isBrief: (before?.isBrief ?? false) || isBrief,
		});
	}
	const canBranch = BRANCHES.test(text);
	for (const [name, all] of seen) {
		if (!all.isMixed) continue;
		// The harvest does not see an empty value.
		if (all.last === '') unreadable.add(name);
		if ((canBranch || all.isBrief) && !all.isHarmless) unreadable.add(name);
	}
}

// ---------------------------------------------------------------------------
// IFS
// ---------------------------------------------------------------------------

/** `IFS=: read a b` changes `IFS` for that `read` only. */
const IFS_OF_READ =
	/(?<![^\s;&|(])IFS=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|()<>"'])*[ \t]+(?=(?:read|mapfile|readarray)(?:\s|$))/g;
const BLANK_IFS = /(?<=\bIFS=)\$'(?:\\[ntr]| )+'/g;

/** `command` without the `IFS` changes that split no later value. */
export const withoutHarmlessIfs = (command: string): string =>
	command.replace(IFS_OF_READ, '').replace(BLANK_IFS, "' '");

const IFS_BY_BUILTIN =
	/\bprintf\s+-v\s+["']?(?:IFS\b|\$)|(?:^|[\s;&|(])(?:for|read(?:\s+-r)?)\s+IFS\b(?!=)/;

/**
 * The characters at which the `IFS` values that `command` assigns split a
 * value and the usual `IFS` does not: undefined when there is none, and null
 * when a value is computed.
 */
export function ifsCharacters(command: string): string | null | undefined {
	if (IFS_BY_BUILTIN.test(command)) return null;
	let characters = '';
	for (const m of command.matchAll(
		/(?:^|[^\w$])IFS\+?=("[^"]*"|'[^']*'|[^\s;&|()]*)/g,
	)) {
		const value = m[1] as string;
		if (/[$`\\]/.test(value)) return null;
		characters += value.replace(/^(["'])([\s\S]*)\1$/, '$2');
	}
	return characters.trim() === '' ? undefined : characters;
}
