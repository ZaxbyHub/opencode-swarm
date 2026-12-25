/**
 * Commands that run another command (`xargs`, `find -exec`, `sudo`, `ssh`,
 * `trap` …): the one table, and the one function that returns what they run.
 *
 * Shared by the force-push check (src/security/git-force-push.ts) and the
 * human-only check (human-only-command.ts), so both read a carrier the same
 * way. `dcStripOneWrapper` stays separate: the destructive and write arms own
 * it. Only the lexer is imported here, which keeps `src/security` free of an
 * import cycle.
 */

import { shellSplitWordsWithOffsets } from './destructive-command';

/** A brace list that yields more words is refused, not read. */
export const MAX_BRACE_WORDS = 256;
const MAX_BRACE_CHARS = 1_000_000; // text of all words of one list
const MAX_BRACE_DEPTH = 64;
const MAX_STATEMENT_WORDS = 4096; // words of one statement after expansion

/** One shell word: as the program sees it, and as it was written. */
export interface ShellWord {
	word: string;
	raw: string;
}

export function splitShellWords(text: string): ShellWord[] {
	return shellSplitWordsWithOffsets(text);
}

/** The last path component of a command word. */
export function commandBaseName(word: string): string {
	return word.split(/[\\/]/).pop() ?? word;
}

/** Where each `{` of `word` closes. */
function closingBraces(word: string): Map<number, number> {
	const closes = new Map<number, number>();
	const open: number[] = [];
	for (let i = 0; i < word.length; i++) {
		if (word[i] === '{') open.push(i);
		else if (word[i] === '}' && open.length > 0) {
			closes.set(open.pop() as number, i);
		}
	}
	return closes;
}

/** The words of `x..y` or `x..y..step`; null above `max`, else undefined. */
function rangeWords(body: string, max: number): string[] | null | undefined {
	const range =
		/^(?:(-?\d+)\.\.(-?\d+)|([a-z])\.\.([a-z]))(?:\.\.(-?\d+))?$/i.exec(body);
	if (range === null) return undefined;
	if (body.length > 48) return null; // numbers that no script needs
	const isLetters = range[3] !== undefined;
	const [first = '', last = ''] = isLetters
		? [range[3], range[4]]
		: [range[1], range[2]];
	const value = (text: string) =>
		isLetters ? text.charCodeAt(0) : Number(text);
	const from = value(first);
	const step = Math.abs(Number(range[5] ?? 1)) || 1;
	const count = Math.floor(Math.abs(value(last) - from) / step) + 1;
	if (count > max) return null;
	const sign = value(last) < from ? -step : step;
	// `{01..10}` keeps the leading zeros.
	const isPadded = [first, last].some((text) => /^-?0\d/.test(text));
	const width = isPadded ? Math.max(first.length, last.length) : 0;
	return Array.from({ length: count }, (_, i) => {
		const n = from + i * sign;
		return isLetters ? String.fromCharCode(n) : String(n).padStart(width, '0');
	});
}

/**
 * The words that the brace lists and ranges of `word` yield, or null when
 * they are too many or nested too deep to read. `${...}` is no list. `spend`
 * is told how many characters are read.
 */
export function expandBraces(
	word: string,
	max: number,
	spend?: (characters: number) => void,
): string[] | null {
	spend?.(word.length);
	if (!word.includes('{')) return [word];
	const closes = closingBraces(word);

	/** The words of a list or range, null, or undefined when it is neither. */
	const listWords = (from: number, to: number, depth: number) => {
		const items: [number, number][] = [];
		let start = from;
		for (let i = from; i < to; i++) {
			if (word[i] === '{') i = closes.get(i) ?? i;
			else if (word[i] === ',') {
				items.push([start, i]);
				start = i + 1;
			}
		}
		if (items.length === 0) {
			return rangeWords(word.slice(from, to), max);
		}
		items.push([start, to]);
		const words: string[] = [];
		for (const [a, b] of items) {
			const inner = expand(a, b, depth + 1);
			if (inner === null || words.length + inner.length > max) return null;
			words.push(...inner);
		}
		return words;
	};

	const expand = (from: number, to: number, depth: number): string[] | null => {
		if (depth > MAX_BRACE_DEPTH) return null;
		let words = [''];
		let written = from;
		for (let i = from; i < to; i++) {
			const close = word[i] === '{' ? closes.get(i) : undefined;
			if (close === undefined || close >= to) continue;
			if (word[i - 1] === '$') {
				i = close;
				continue;
			}
			const list = listWords(i + 1, close, depth);
			if (list === undefined) continue;
			const count = words.length * (list?.length ?? 0);
			if (list === null || count > max) return null;
			if (count * word.length > MAX_BRACE_CHARS) return null;
			spend?.(count * word.length);
			const before = word.slice(written, i);
			words = words.flatMap((w) => list.map((item) => w + before + item));
			written = close + 1;
			i = close;
		}
		const rest = word.slice(written, to);
		return words.map((w) => w + rest);
	};
	return expand(0, word.length, 0);
}

/** `a{1..300}.txt` as `a0.txt`, for a test of a name that holds no number. */
export const foldNumberRanges = (word: string): string =>
	word.replace(/\{-?\d+\.\.-?\d+(?:\.\.-?\d+)?\}/g, '0');

/** `raw` with all quoted and escaped text removed. */
export const unquotedParts = (raw: string): string =>
	raw.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, '_');

/**
 * The words of a statement after brace expansion, as the program sees them,
 * or null when no word changes. A word with too many results stays as it is.
 */
export function expandWords(words: ShellWord[]): ShellWord[] | null {
	const out: ShellWord[] = [];
	let isChanged = false;
	for (const word of words) {
		const canExpand =
			out.length < MAX_STATEMENT_WORDS &&
			word.word.includes('{') &&
			unquotedParts(word.raw).includes('{');
		const texts = canExpand
			? (expandBraces(word.word, MAX_BRACE_WORDS) ?? [word.word])
			: [word.word];
		if (texts.length === 1 && texts[0] === word.word) out.push(word);
		else {
			isChanged = true;
			for (const text of texts) out.push({ word: text, raw: text });
		}
	}
	return isChanged ? out : null;
}

/** The index after the `[...]` class that opens at `at`, or -1. */
function globClassEnd(glob: string, at: number): number {
	const close = glob.indexOf(']', at + 2);
	return close === -1 ? -1 : close + 1;
}

function globClassMatches(body: string, char: string): boolean {
	const negated = /^[!^]/.test(body);
	const members = negated ? body.slice(1) : body;
	let found = false;
	for (let i = 0; i < members.length; i++) {
		const low = members[i] as string;
		if (members[i + 1] === '-' && i + 2 < members.length) {
			if (char >= low && char <= (members[i + 2] as string)) found = true;
			i += 2;
		} else if (low === char) found = true;
	}
	return found !== negated;
}

/** Whether the glob can yield `name`. No backtracking over more than one `*`. */
export function globYields(glob: string, name: string): boolean {
	let g = 0;
	let n = 0;
	let star = -1;
	let starName = 0;
	while (n < name.length) {
		const c = glob[g];
		if (c === '*') {
			star = g++;
			starName = n;
			continue;
		}
		const classEnd = c === '[' ? globClassEnd(glob, g) : -1;
		const matches =
			classEnd === -1
				? c === '?' || c === name[n]
				: globClassMatches(glob.slice(g + 1, classEnd - 1), name[n] as string);
		if (matches) {
			g = classEnd === -1 ? g + 1 : classEnd;
			n++;
		} else if (star !== -1) {
			g = star + 1;
			n = ++starName;
		} else return false;
	}
	while (glob[g] === '*') g++;
	return g === glob.length;
}

/**
 * Whether a word of `args` can name a path with a `.swarm` component: a command
 * runs on what the shell makes of `.sw\arm`, `.swar?` or `.sw{arm,}`. A bash
 * `*` does not match a dotfile, so a component counts only when it starts with
 * a dot.
 */
function canNameSwarmFolder(args: string): boolean {
	return splitShellWords(args).some(({ word }) => {
		const paths = expandBraces(foldNumberRanges(word), MAX_BRACE_WORDS);
		return (
			paths === null ||
			paths.some((path) =>
				path
					.toLowerCase() // cmd.exe and PowerShell match names without case
					.split(/[\\/]/)
					.some((part) => part.startsWith('.') && globYields(part, '.swarm')),
			)
		);
	});
}

/**
 * Whether one of `texts` names a `.swarm` path, literally or through what the
 * shell makes of a word. The gate and `/swarm guardrail explain` both use it
 * for the commands that move or delete a file.
 */
export function namesSwarmFolder(...texts: string[]): boolean {
	return texts.some(
		(text) => /\.swarm(?:[\x5c/\s]|$)/i.test(text) || canNameSwarmFolder(text),
	);
}

/** Shell keywords, function heads and cmd `if` forms that stand before a command. */
const KEYWORD =
	/^(?:(?:!|\{|\}|do|then|else|elif|function\s+[\w-]+|if(?:\s+\/i)?(?:\s+not)?\s+(?:(?:exist|defined|errorlevel)\s+\S+|(?:"[^"]*"|[^\s=]+)\s*==\s*(?:"[^"]*"|\S+)|\S+\s+(?:equ|neq|lss|leq|gtr|geq)\s+\S+)|if|while|until|try|catch|finally)\s+)+/i;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

/** The words of a statement without the keywords before it. */
export function statementWords(statement: string): ShellWord[] {
	return splitShellWords(
		statement
			.replace(/^@+/, '')
			.replace(KEYWORD, '')
			// PowerShell: `$out = git push`.
			.replace(/^(?:\[[\w.]+\])?\$[\w:]+\s*=\s*(?=\S)/, ''),
	);
}

/** How many words at the start of `words` are assignments. */
export function countLeadingAssignments(words: ShellWord[]): number {
	let count = 0;
	while (ASSIGNMENT.test(words[count]?.raw ?? '')) count++;
	return count;
}

/** The words of a statement without the keywords and assignments before it. */
export function peelStatement(statement: string): ShellWord[] {
	const words = statementWords(statement);
	return words.slice(countLeadingAssignments(words));
}

interface Carrier {
	/** Short option letters that take a value. */
	short?: string;
	/** Long options that take a value in the next word. */
	long?: string[];
	/** Operands before the payload. */
	skip?: number;
	/** The operands are joined into one shell string. */
	joined?: boolean;
	/** An option of the carrier whose value is a script. */
	script?: RegExp;
	/** That option can also follow the operands (`su me -c '...'`). */
	late?: boolean;
	/** The words after that script belong to the command (`env -S`). */
	scriptTakesRest?: boolean;
	/** It adds words from its input to the payload. */
	appends?: boolean;
}

const DASH_C = /^(?:-[a-z]*c|--command|--session-command)$/i;
const CARRIERS: Record<string, Carrier> = {
	xargs: {
		short: 'adEIJLnPRsS',
		long: [
			'arg-file',
			'delimiter',
			'max-args',
			'max-lines',
			'max-procs',
			'max-chars',
		],
		appends: true,
	},
	parallel: {
		short: 'aIjLnNS',
		long: [
			'arg-file',
			'jobs',
			'colsep',
			'delay',
			'joblog',
			'max-args',
			'sshlogin',
			'timeout',
		],
		joined: true,
		appends: true,
	},
	sudo: {
		short: 'CDghpRrTtUu',
		long: ['user', 'group', 'host', 'chdir', 'prompt'],
	},
	doas: { short: 'Cu' },
	env: {
		short: 'Cu',
		long: ['unset', 'chdir'],
		script: /^(?:-[a-z]*S|--split-string)$/,
		scriptTakesRest: true,
	},
	nohup: {},
	setsid: {},
	winpty: {},
	coproc: {},
	busybox: {},
	runuser: {
		short: 'gGsu',
		long: ['user', 'group', 'shell'],
		script: DASH_C,
		late: true,
	},
	su: {
		short: 'gGsw',
		long: ['group', 'shell'],
		script: DASH_C,
		late: true,
		skip: Number.POSITIVE_INFINITY,
	},
	// BSD: `script file command ...`
	script: { short: 'BEIOTmo', script: DASH_C, late: true, skip: 1 },
	builtin: {},
	command: {},
	exec: { short: 'a' },
	time: { short: 'fo', long: ['format', 'output'] },
	nice: { short: 'n', long: ['adjustment'] },
	ionice: { short: 'cn', long: ['class', 'classdata'] },
	stdbuf: { short: 'ioe', long: ['input', 'output', 'error'] },
	strace: { short: 'abeEIoOpPsSuUX' },
	timeout: { short: 'ks', long: ['kill-after', 'signal'], skip: 1 },
	chroot: { skip: 1 },
	flock: {
		short: 'Ew',
		long: ['timeout', 'conflict-exit-code'],
		skip: 1,
		script: DASH_C,
	},
	watch: { short: 'n', long: ['interval'], joined: true },
	eval: { joined: true },
	ssh: { short: 'BbcDEeFIiJLlmOoPpQRSWw', skip: 1, joined: true },
	wsl: { short: 'du', long: ['distribution', 'user', 'cd', 'shell-type'] },
};
/** find and fd options that start a command. */
const CLAUSE = /^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/;
const POWERSHELL_VALUE_OPTION =
	/^-(?:ep|ex\w*|v\w*|w\w*|in\w*|o\w*|config\w*|ps\w*)$/i;

/** What a carrier runs. */
export interface CarrierRun {
	/** Each command or script, as shell text. */
	payloads: string[];
	/** The text is a script (may hold several statements), not one command. */
	isScript: boolean;
	/** Words of the carrier's input are added after the payload. */
	appendsInput: boolean;
}

const one = (payload: string, isScript: boolean, appendsInput = false) => ({
	payloads: [payload],
	isScript,
	appendsInput,
});
const NOTHING: CarrierRun = {
	payloads: [],
	isScript: false,
	appendsInput: false,
};

const rawText = (words: ShellWord[]) => words.map((w) => w.raw).join(' ');
const plainText = (words: ShellWord[]) => words.map((w) => w.word).join(' ');

/** Each clause after `-exec` and its siblings, up to `;` or `+`. */
function clausePayloads(words: ShellWord[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < words.length; i++) {
		if (!CLAUSE.test((words[i] as ShellWord).raw)) continue;
		const from = i + 1;
		while (
			i + 1 < words.length &&
			!/^(?:\\?;|\+)$/.test((words[i + 1] as ShellWord).raw)
		) {
			i++;
		}
		out.push(rawText(words.slice(from, i + 1)));
	}
	return out;
}

/** PowerShell: everything after `-Command`, or the operands without `-File`. */
function powershellRun(name: string, words: ShellWord[]): CarrierRun {
	const at = words.findIndex((w) => /^-(?:c|command|f|file)$/i.test(w.word));
	if (at > 0) {
		return /^-c/i.test((words[at] as ShellWord).word)
			? one(plainText(words.slice(at + 1)), true)
			: NOTHING;
	}
	if (name === 'pwsh') return NOTHING; // its operand is a file
	let n = 1;
	while ((words[n]?.word ?? '').startsWith('-')) {
		n += POWERSHELL_VALUE_OPTION.test((words[n] as ShellWord).word) ? 2 : 1;
	}
	return one(plainText(words.slice(n)), true);
}

/** The script that the option at `at` holds, with the words that belong to it. */
function scriptAt(
	carrier: Carrier,
	words: ShellWord[],
	at: number,
): string | undefined {
	const word = words[at]?.word ?? '';
	if (carrier.script === undefined) return undefined;
	const glued = /^--(?:command|session-command|split-string)=([\s\S]*)$/.exec(
		word,
	);
	const separate = glued === null && carrier.script.test(word);
	const script = glued?.[1] ?? (separate ? words[at + 1]?.word : undefined);
	if (script === undefined || !carrier.scriptTakesRest) return script;
	const rest = rawText(words.slice(at + (separate ? 2 : 1)));
	return rest === '' ? script : `${script} ${rest}`;
}

/** How many words the option at `at` uses (its own and its value). */
function optionWidth(carrier: Carrier, word: string): number {
	if (word.startsWith('--')) {
		return carrier.long?.includes(word.slice(2)) ? 2 : 1;
	}
	// A letter that takes a value uses the rest of the word, or the next one.
	const at = [...word.slice(1)].findIndex((c) => carrier.short?.includes(c));
	return at !== -1 && at === word.length - 2 ? 2 : 1;
}

function tableRun(
	name: string,
	carrier: Carrier,
	words: ShellWord[],
): CarrierRun {
	let late = carrier.late === true;
	let i = 1;
	while (i < words.length) {
		const { word, raw } = words[i] as ShellWord;
		if (word === '--') {
			i++;
			late = false;
			break;
		}
		const script = scriptAt(carrier, words, i);
		if (script !== undefined) return one(script, true);
		if (/^-./.test(word)) {
			// `runuser -u me git ...` runs the operands.
			if (name === 'runuser' && /^-u/.test(word)) late = false;
			i += optionWidth(carrier, word);
			continue;
		}
		const skipped =
			// `env -` clears the environment, like `env -i`.
			(name === 'env' && word === '-') ||
			((name === 'env' || name === 'sudo') && /^[A-Za-z_]\w*=/.test(raw));
		if (!skipped) break;
		i++;
	}
	if (late) {
		for (let n = i; n < words.length; n++) {
			const script = scriptAt(carrier, words, n);
			if (script !== undefined) return one(script, true);
		}
	}
	i += carrier.skip ?? 0;
	if (carrier.skip !== undefined && words[i]?.word === '--') i++; // `ssh h -- git push`
	const script = scriptAt(carrier, words, i); // `flock file -c '...'`
	if (script !== undefined) return one(script, true);
	const payload = words.slice(i);
	return one(
		carrier.joined ? plainText(payload) : rawText(payload),
		carrier.joined === true,
		carrier.appends === true,
	);
}

/** What the command in `words` runs, or null when it is not a carrier. */
export function carrierRun(words: ShellWord[]): CarrierRun | null {
	const head = words[0];
	if (head === undefined) return null;
	const name = commandBaseName(head.word)
		.replace(/\.exe$/i, '')
		.toLowerCase();
	const isFd = name === 'fd' || name === 'fdfind';
	// `\;` can end a statement, so a later clause can start one.
	if (name === 'find' || isFd || CLAUSE.test(head.raw)) {
		return {
			payloads: clausePayloads(words),
			isScript: false,
			appendsInput: isFd,
		};
	}
	if (name === 'trap') {
		const script = words[words[1]?.word === '--' ? 2 : 1];
		return script === undefined ? NOTHING : one(script.word, true);
	}
	if (name === 'powershell' || name === 'pwsh') {
		return powershellRun(name, words);
	}
	if (!Object.hasOwn(CARRIERS, name)) return null;
	return tableRun(name, CARRIERS[name] as Carrier, words);
}
