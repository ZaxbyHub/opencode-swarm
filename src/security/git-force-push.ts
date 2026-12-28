/**
 * Whether a shell command runs a `git push` that forces (#4220).
 *
 * `forcePushIn` reads the ORIGINAL command once; `classifyCommand` calls it
 * next to the unchanged `git-push-force` regex, so it can only add a refusal.
 * It reads the forms that are written in the command itself: statements,
 * substitutions, here-documents, carriers, and values the command assigns.
 * Values from an earlier call, git configuration, and scripts are not read.
 */

import {
	carrierRun,
	commandBaseName,
	expandBraces,
	globYields,
	peelStatement,
	type ShellWord,
	splitShellWords,
	unquotedParts,
} from '../hooks/guardrails/command-carriers.js';
import {
	DC_UNWRAP_PARANOID_BOUND,
	dcStripOneWrapper,
} from '../hooks/guardrails/destructive-command.js';

const MAX_DEPTH = 8; // nested payloads, carriers included
const FREE_UNWRAPS = 4; // wrappers taken off before each one costs work
const MAX_WORDS = 256; // expansions of one word
const MAX_VALUE_CHARS = 4096; // a longer expansion is unreadable
const MAX_HEREDOCS = 64; // later ones are read as plain lines
const MAX_COMMAND_NAME_CHARS = 2000; // text read to find a command's name
const MAX_COPIED_CHARS = 256; // a longer word is read again twice, not per result

/**
 * The one cap on the work for a command, in characters read, over all its
 * readings, statements, expansions and nested payloads together. Above it
 * `forcePushIn` stops reading and `mentionsPush` decides: it refuses every
 * text that holds the words `git` and `push`, also in a path or from a short
 * brace list or a default value.
 */
const MAX_WORK = 6_000_000;

class WorkLimitReached extends Error {}

type Spend = (characters: number) => void;

class Work {
	private left = MAX_WORK;
	/** Whether a nested shell had layers that this pass did not read. */
	hasUnreadLayers = false;
	/** What unwrapping a text to the end leaves: slow, so done once a chain. */
	readonly unwrapped = new Map<string, string>();
	readonly spend: Spend = (characters) => {
		this.left -= characters + 1;
		if (this.left < 0) throw new WorkLimitReached();
	};

	/** With `readsLayers`, nested shells are read layer by layer. */
	constructor(readonly readsLayers = false) {}
}

type Variables = Map<string, string[]>;

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

const HEREDOC =
	/<<([-~]?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([A-Za-z_][\w.-]*))/y;
const ANSI_C = /'(?:\\[\s\S]|[^'\\])*'/y;
/** Commands that run the text they are given. */
const SCRIPT_READER =
	/(?:^|[\s/|])(?:(?:ba|z|da|k)?sh|cmd|pwsh|powershell|ssh|wsl|su|runuser|sudo|chroot|eval|source)(?:\.exe)?(?:\s|$)/i;

/** `''`: unquoted. `body`: here-document text, where quotes are literal. */
type Quote = '' | "'" | '"' | 'body';

interface OpenGroup {
	/** The outer statement so far. */
	before: string;
	close: string;
	quote: Quote;
	/** A `( )` group; it leaves nothing in the outer statement. */
	plain: boolean;
	/** Whether a shell runs the outer statement's text (computed once). */
	readByShell?: boolean;
}

interface Heredoc {
	word: string;
	/** Only `<<-` removes the tabs before the end word. */
	stripTabs: boolean;
	mode: 'script' | 'text' | 'expanded';
}

/**
 * The statements of a script. An unquoted `; & | newline ( )` or backtick
 * ends one. A substitution, quoted or not, is read as statements of its own
 * and leaves `_` in its place, so its text is never taken for an argument.
 */
class StatementReader {
	private readonly out: string[] = [];
	private readonly groups: OpenGroup[] = [];
	private readonly unclosed = new Set<string>();
	private heredocs: Heredoc[] = [];
	private heredocCount = 0;
	private hereStrings = true;
	private current = '';
	private quote: Quote;
	private i = 0;

	constructor(
		private readonly text: string,
		private readonly work: Work,
		isBody = false,
	) {
		this.quote = isBody ? 'body' : '';
	}

	read(): string[] {
		this.work.spend(this.text.length);
		for (; this.i < this.text.length; this.i++) this.step();
		this.end();
		for (const group of this.groups) {
			if (group.quote !== 'body') this.emit(group.before);
		}
		return this.out;
	}

	private emit(statement: string): void {
		const trimmed = statement.trim();
		if (trimmed) this.out.push(trimmed);
	}

	private end(): void {
		// The text of a here-document is no statement.
		if (this.quote !== 'body') this.emit(this.current);
		this.current = '';
	}

	private step(): void {
		const c = this.text[this.i] as string;
		if (this.quote === "'") {
			this.current += c;
			if (c === "'") this.quote = '';
			return;
		}
		if (c === '\\') this.readEscape();
		else if (this.closeGroup(c) || this.openSubstitution(c)) return;
		else if (this.quote === '"') {
			this.current += c;
			if (c === '"') this.quote = '';
		} else if (this.quote === '') this.readUnquoted(c);
	}

	private readUnquoted(c: string): void {
		if (this.readHereString(c)) return;
		if (c === "'" || c === '"') this.openQuote(c);
		else if (this.readComment(c) || this.readHeredocStart(c)) return;
		else if (c === '\n' && this.heredocs.length > 0) this.readBodies();
		else if (!this.readRedirect(c)) this.readPlain(c);
	}

	private readEscape(): void {
		const next = this.text[this.i + 1] ?? '';
		// `\;` ends a `find -exec` clause, and `C:\repo\;` a Windows statement.
		if (next === ';' && this.quote === '') this.end();
		else this.current += `\\${next}`;
		this.i++;
	}

	private closeGroup(c: string): boolean {
		const top = this.groups[this.groups.length - 1];
		if (top === undefined || this.quote !== '' || c !== top.close) return false;
		this.end();
		if (!top.plain) {
			this.current = `${top.before}_`;
			this.quote = top.quote;
		}
		this.groups.pop();
		return true;
	}

	private openSubstitution(c: string): boolean {
		const dollar = c === '$' && this.text[this.i + 1] === '(';
		if (!dollar && !(c === '`' && this.text.indexOf('`', this.i + 1) !== -1)) {
			return false;
		}
		this.groups.push({
			before: this.current,
			close: dollar ? ')' : '`',
			quote: this.quote,
			plain: false,
		});
		this.current = '';
		this.quote = '';
		if (dollar) this.i++;
		return true;
	}

	/** A PowerShell here-string is one quoted word. */
	private readHereString(c: string): boolean {
		if (c !== '@' || !this.hereStrings) return false;
		if (!/^['"]\r?\n/.test(this.text.slice(this.i + 1, this.i + 4))) {
			return false;
		}
		const close = this.text.indexOf(`\n${this.text[this.i + 1]}@`, this.i + 2);
		if (close === -1) {
			this.hereStrings = false;
			return false;
		}
		this.current += "'_'";
		this.i = close + 2;
		return true;
	}

	private openQuote(c: "'" | '"'): void {
		if (c === "'" && this.text[this.i - 1] === '$') {
			// `$'it\'s'` has its own escapes.
			ANSI_C.lastIndex = this.i;
			const literal = ANSI_C.exec(this.text);
			if (literal !== null) {
				this.current += "'_'";
				this.i += literal[0].length - 1;
				return;
			}
			this.work.spend(this.text.length - this.i);
		}
		this.quote = c;
		this.current += c;
	}

	private readComment(c: string): boolean {
		if (c !== '#' || !/[\s;&|()]/.test(this.text[this.i - 1] ?? '\n')) {
			return false;
		}
		const eol = this.text.indexOf('\n', this.i);
		this.i = (eol === -1 ? this.text.length : eol) - 1;
		return true;
	}

	private readHeredocStart(c: string): boolean {
		const { text, i } = this;
		if (c !== '<' || text[i + 1] !== '<') return false;
		if (text[i - 1] === '<' || text[i + 2] === '<') return false;
		HEREDOC.lastIndex = i;
		const start = HEREDOC.exec(text);
		if (start === null) return false;
		const word = (start[2] ?? start[3] ?? start[5]) as string;
		if (this.unclosed.has(word)) return false;
		if (this.heredocCount++ >= MAX_HEREDOCS) return false;
		const eol = text.indexOf('\n', i);
		const rest = text.slice(
			i + start[0].length,
			eol === -1 ? text.length : eol,
		);
		const isLiteral = start[5] === undefined || start[4] !== '';
		const textMode = isLiteral ? 'text' : 'expanded';
		this.heredocs.push({
			word,
			stripTabs: start[1] === '-',
			mode: this.isReadByShell(rest) ? 'script' : textMode,
		});
		this.current += ' ';
		this.i += start[0].length - 1;
		return true;
	}

	/**
	 * Whether a shell reads the here-document that opens here: as its input,
	 * through a pipe on that line, or as the substitution that holds it.
	 */
	private isReadByShell(restOfLine: string): boolean {
		this.work.spend(restOfLine.length);
		const consumer = `${this.current.slice(0, MAX_COMMAND_NAME_CHARS)} ${restOfLine.split(/[;&|)]/, 1)[0]}`;
		if (this.runsText(consumer)) return true;
		const pipes = restOfLine.split('|', 17).slice(1);
		if (pipes.some((p) => this.runsText(p.split(/[;&)]/, 1)[0] ?? ''))) {
			return true;
		}
		return this.groups.some((group) => {
			group.readByShell ??= !group.plain && this.runsText(group.before);
			return group.readByShell;
		});
	}

	private runsText(statement: string): boolean {
		return SCRIPT_READER.test(commandNameOf(statement, this.work));
	}

	/** The bodies of the here-documents that the finished line opened. */
	private readBodies(): void {
		this.end();
		const pending = this.heredocs;
		this.heredocs = [];
		for (const heredoc of pending) {
			if (this.unclosed.has(heredoc.word)) continue;
			const body = this.bodyFrom(this.i + 1, heredoc);
			if (body === null) {
				// Not a here-document after all (`$((x<<y))`): read on as usual.
				this.unclosed.add(heredoc.word);
				continue;
			}
			this.readBody(heredoc.mode, body.lines);
			this.i = body.end - 1;
		}
	}

	private bodyFrom(
		start: number,
		{ word, stripTabs }: Heredoc,
	): { lines: string[]; end: number } | null {
		const lines: string[] = [];
		let at = start;
		while (at < this.text.length) {
			const eol = this.text.indexOf('\n', at);
			const stop = eol === -1 ? this.text.length : eol;
			const line = this.text.slice(at, stop);
			this.work.spend(line.length + 8); // short lines cost more than their text
			at = eol === -1 ? stop : stop + 1;
			const candidate = line.replace(/\r$/, '');
			if ((stripTabs ? candidate.replace(/^\t+/, '') : candidate) === word) {
				return { lines, end: at };
			}
			lines.push(line);
		}
		return null;
	}

	/** A script is read line by line, so a quote in it cannot hide a later line. */
	private readBody(mode: Heredoc['mode'], lines: string[]): void {
		// A message or a file body is text, but the shell still runs the
		// substitutions of an unquoted here-document.
		if (mode === 'text') return;
		const isBody = mode === 'expanded';
		for (const text of isBody ? [lines.join('\n')] : lines) {
			const reader = new StatementReader(text, this.work, isBody);
			for (const statement of reader.read()) this.out.push(statement);
		}
	}

	/** `git push>out`, `2>&1`, `>>f`: the operator stands alone. */
	private readRedirect(c: string): boolean {
		const { text, i } = this;
		if (c === '&' && text[i + 1] === '>') {
			this.current += ' &'; // `&>file`
			return true;
		}
		if (c !== '>' && !(c === '<' && text[i + 1] !== '(')) return false;
		if (!/(?:^|\s)\d+$|&$/.test(text.slice(Math.max(0, i - 4), i))) {
			this.current += ' ';
		}
		this.current += c;
		while (/[<>&|]/.test(text[this.i + 1] ?? '')) {
			this.i++;
			this.current += text[this.i];
		}
		this.current += ' ';
		return true;
	}

	private readPlain(c: string): void {
		const { text, i } = this;
		// PowerShell blocks: `% { git push }`, `catch { ... }`.
		const isBlockEdge =
			(c === '{' && /\s/.test(text[i + 1] ?? '')) ||
			(c === '}' && /\s/.test(text[i - 1] ?? '\n'));
		if (!isBlockEdge && !';&|\n()`'.includes(c)) {
			this.current += c;
			return;
		}
		this.end();
		if (c === '(') {
			this.groups.push({ before: '', close: ')', quote: '', plain: true });
		}
	}
}

/** The base name of the command that a statement runs in the end. */
function commandNameOf(statement: string, work: Work): string {
	const text = statement.trim().slice(0, MAX_COMMAND_NAME_CHARS);
	work.spend(text.length);
	let words = callOf(text, work);
	for (let depth = 0; depth < MAX_DEPTH; depth++) {
		const inner = carrierRun(words)?.payloads.at(-1);
		if (!inner) break;
		work.spend(inner.length);
		words = peelStatement(inner);
	}
	return commandBaseName(words[0]?.word ?? '');
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

type AddValue = (name: string, value: string) => void;

/** Adds to `values`, of which each variable keeps its last `max`. */
const keepLast =
	(values: Variables, max: number): AddValue =>
	(name, value) => {
		const others = (values.get(name) ?? []).filter((v) => v !== value);
		values.set(name, [...others.slice(1 - max), value]);
	};

/** Whether a brace of the word stands outside quotes. */
const hasOpenBrace = ({ word, raw }: ShellWord): boolean =>
	word.includes('{') && unquotedParts(raw).includes('{');

/** The words after brace expansion. One with too many results stays as it is. */
function expandLists(words: ShellWord[], work: Work): ShellWord[] {
	return words.flatMap((word) => {
		if (!hasOpenBrace(word)) return [word];
		const texts = expandBraces(word.word, MAX_WORDS, work.spend);
		if (texts === null || texts[0] === word.word) return [word];
		return texts.map((text) => ({ word: text, raw: text }));
	});
}

/** Every value that the statements assign to each variable. */
function assignments(statements: string[], work: Work): Variables {
	const values: Variables = new Map();
	const add = keepLast(values, 9);
	const text = statements.join('\n');
	for (const m of text.matchAll(
		/(?:(?:^|[\s;&|(])([A-Za-z_]\w*)=|^\$([A-Za-z_]\w*)[ \t]*=[ \t]*)(?:"([^"]*)"|'([^']*)'|([^\s;&|()]+))/gm,
	)) {
		add((m[1] ?? m[2]) as string, m[3] ?? m[4] ?? m[5] ?? '');
	}
	for (const m of text.matchAll(
		/\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]{1,2000})/g,
	)) {
		add(m[1] as string, m[2] as string);
	}
	for (const m of text.matchAll(
		/\bprintf\s+-v\s*([A-Za-z_]\w*)\s+([^\n]{1,2000})/g,
	)) {
		add(m[1] as string, (m[2] as string).replace(/["']/g, ''));
	}
	// The patterns above keep the text as it is written. These are the values
	// that the shell makes of it, apart, so that neither displaces the other.
	const shellValues: Variables = new Map();
	const addShell = keepLast(shellValues, 32);
	for (const statement of statements) {
		if (/=|for|printf/.test(statement.replace(/[\\'"]/g, ''))) {
			addShellValues(splitShellWords(statement), addShell, work);
		}
	}
	for (const [name, own] of shellValues) {
		values.set(name, [...new Set([...(values.get(name) ?? []), ...own])]);
	}
	return values;
}

/** The values in the words of one statement, without quotes and escapes. */
function addShellValues(words: ShellWord[], add: AddValue, work: Work): void {
	for (const { word } of words) {
		// `F=--fo\rce`, and as one quoted word: `export "F=--force"`.
		const assigned = /^([A-Za-z_]\w*)=([\s\S]+)$/.exec(word);
		if (assigned !== null) {
			const [, name, value] = assigned as unknown as [string, string, string];
			add(name, value);
			if (value.includes('^')) add(name, value.replace(/\^/g, '')); // cmd.exe
		}
		for (const m of word.matchAll(/\$\{([A-Za-z_]\w*):?=([^{}]+)\}/g)) {
			add(m[1] as string, m[2] as string);
		}
	}
	const loop = words.findIndex(
		({ word }, i) => word === 'for' && words[i + 2]?.word === 'in',
	);
	if (loop !== -1) {
		const list = expandLists(words.slice(loop + 3), work);
		addList(words[loop + 1]?.word ?? '', list, add);
	}
	const printf = words.findIndex(
		({ word }, i) => word === 'printf' && words[i + 1]?.word.startsWith('-v'),
	);
	if (printf !== -1) {
		const args = words.slice(printf + 2);
		const glued = words[printf + 1]?.word.slice(2);
		const name = glued || (args.shift()?.word ?? '');
		const format = expandLists(args.slice(0, 1), work);
		const list = expandLists(args.slice(1), work);
		addList(name, [...format, ...list], add);
		addList(name, list, add);
	}
}

/** The words of a list as one value, and those that force on their own. */
function addList(name: string, list: ShellWord[], add: AddValue): void {
	const items = list.map(({ word }) => word);
	add(name, items.join(' '));
	// `"$F"` is not split, so one item has to stand alone.
	for (const refspecsOnly of [false, true]) {
		const forcing = items.find((item) => forces(item, refspecsOnly));
		if (forcing !== undefined) add(name, forcing);
	}
}

/** Whether a `$` or `%` stands between two double quotes in `raw`. */
function hasQuotedReference(raw: string): boolean {
	const between = raw.slice(raw.indexOf('"') + 1, raw.lastIndexOf('"'));
	return raw.includes('"') && /[$%]/.test(between);
}

const FORCING_OPTIONS = ['--force', '--mirror', '-f'];

/** Whether one argument of `git push` forces. */
function forces(word: string, refspecsOnly: boolean): boolean {
	if (/^\+./.test(word)) return true;
	if (refspecsOnly || !word.startsWith('-')) return false;
	const isGlob = /[?*[]/.test(word);
	if (isGlob && FORCING_OPTIONS.some((o) => globYields(word, o))) return true;
	if (word.startsWith('--')) {
		// git takes a unique short form of a long option.
		const name = word.split('=', 1)[0] as string;
		return (
			(name.length >= 4 && '--force'.startsWith(name)) ||
			(name.length >= 3 && '--mirror'.startsWith(name))
		);
	}
	// A short cluster ends at `o`: `-o` takes the rest of the token.
	return (
		/^-[a-z0-9]\S*$/i.test(word) &&
		(word.slice(1).split('o', 1)[0] as string).includes('f')
	);
}

/** `${X:-value}` can yield the value. */
const DEFAULT_VALUE = /\$\{[A-Za-z_]\w*:?[-=+]([^{}]*)\}/g;

/** The variables a script can see, with what each word yields under them. */
class Scope {
	private readonly yielded = new Map<string, string[] | null>();
	private readonly forcing = new Map<string, boolean>();
	/** The scripts read with these variables, with the depth of each. */
	private readonly scripts = new Map<string, number>();

	constructor(
		readonly variables: Variables,
		private readonly work: Work,
	) {}

	/**
	 * Whether `script` was read here before, no deeper than now: it did not
	 * force then, and nested shells hold the same text at each level.
	 */
	hasRead(script: string, depth: number): boolean {
		const earlier = this.scripts.get(script);
		if (earlier !== undefined && earlier <= depth) return true;
		this.scripts.set(script, depth);
		return false;
	}

	/** This scope with the values that `statements` assign. */
	extend(statements: string[]): Scope {
		for (const statement of statements) this.work.spend(2 * statement.length);
		const own = assignments(statements, this.work);
		if (own.size === 0) return this;
		// Copying an entry costs far more than reading a character.
		this.work.spend(16 * this.variables.size);
		return new Scope(new Map([...this.variables, ...own]), this.work);
	}

	/** The words that `word` can yield, or null above the cap. */
	expand(word: ShellWord): string[] | null {
		const key = `${word.word}\0${word.raw}`;
		let words = this.yielded.get(key);
		if (words === undefined) {
			words = this.expandOnce(word);
			this.yielded.set(key, words);
		}
		return words;
	}

	/** Above the cap a word is unreadable, and no ordinary push needs it. */
	canForce(word: ShellWord, refspecsOnly: boolean): boolean {
		const key = `${refspecsOnly}\0${word.word}\0${word.raw}`;
		let result = this.forcing.get(key);
		if (result === undefined) {
			const words = this.expand(word);
			result = words === null || words.some((w) => forces(w, refspecsOnly));
			this.forcing.set(key, result);
		}
		return result;
	}

	private expandOnce({ word, raw }: ShellWord): string[] | null {
		this.work.spend(raw.length);
		if (!/[$%]/.test(raw)) {
			return raw.includes('{')
				? expandBraces(word, MAX_WORDS, this.work.spend)
				: [word];
		}
		const fallback = word.replace(DEFAULT_VALUE, '$1');
		const all = this.followReferences(new Set([word, fallback]));
		// The shell splits an unquoted value into words.
		if (all === null || hasQuotedReference(raw)) return all;
		return all.flatMap((w) => w.split(/\s+/));
	}

	/** `A=+main; B=$A`: references are followed a few levels. */
	private followReferences(seen: Set<string>): string[] | null {
		const reference =
			/\$\{([A-Za-z_]\w*)(?:\W[^{}]*)?\}|\$([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g;
		let todo = [...seen];
		// A longer result is not in `seen`, so it need not be built.
		const longest = Math.max(MAX_VALUE_CHARS, ...todo.map((w) => w.length));
		for (let level = 0; level < 4 && todo.length > 0; level++) {
			const found: string[] = [];
			for (const word of todo) {
				this.work.spend(word.length);
				const references = new Map<string, string>();
				for (const [ref, ...names] of word.matchAll(reference)) {
					references.set(ref, names.find((n) => n !== undefined) as string);
				}
				for (const [ref, name] of references) {
					for (const value of this.variables.get(name) ?? []) {
						this.work.spend(word.length + value.length);
						// `$A` is also replaced at the start of `$AB`.
						const count = word.split(ref).length - 1;
						const length = word.length + count * (value.length - ref.length);
						if (length > longest) return null;
						const next = word.replaceAll(ref, () => value);
						if (seen.has(next)) continue;
						if (length > MAX_VALUE_CHARS) return null;
						// Each new word is split and judged later.
						this.work.spend(4 * next.length);
						seen.add(next);
						found.push(next);
						if (seen.size > MAX_WORDS) return null;
					}
				}
			}
			todo = found;
		}
		return [...seen];
	}
}

// ---------------------------------------------------------------------------
// The push itself
// ---------------------------------------------------------------------------

const GIT_VALUE_OPTIONS = new Set([
	'-C',
	'-c',
	'--git-dir',
	'--work-tree',
	'--namespace',
	'--config-env',
	'--attr-source',
]);
const PUSH_VALUE_OPTIONS = new Set([
	'-o',
	'--push-option',
	'--repo',
	'--receive-pack',
	'--exec',
]);
/** Configuration that makes every push to the remote force. */
const FORCING_CONFIG =
	/^remote\..+\.(?:mirror(?:=(?:true|yes|on|1))?$|push=\+)/i;

function gitPushForces(words: ShellWord[], scope: Scope): boolean {
	let i = 1;
	let isConfigured = false;
	for (; words[i]?.word.startsWith('-'); i++) {
		const option = (words[i] as ShellWord).word;
		if (!GIT_VALUE_OPTIONS.has(option)) continue;
		i++;
		if (option === '-c' && FORCING_CONFIG.test(words[i]?.word ?? '')) {
			isConfigured = true;
		}
	}
	const subcommand = words[i];
	if (subcommand === undefined) return false;
	// `git {push,--force}`: a brace list or a value can hold arguments too.
	const yielded = scope.expand(subcommand);
	if (yielded === null) return /push|[$%]/.test(subcommand.word);
	if (!yielded.includes('push')) return false;
	return (
		isConfigured ||
		yielded.some((word) => forces(word, false)) ||
		pushArgumentsForce(words.slice(i + 1), scope)
	);
}

function pushArgumentsForce(args: ShellWord[], scope: Scope): boolean {
	let refspecsOnly = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as ShellWord;
		if (!refspecsOnly) {
			if (arg.word === '--') {
				refspecsOnly = true;
				continue;
			}
			// `raw`: a quoted value can hold blanks.
			if (/^['"]?--(?:push-option|repo|receive-pack|exec)=/.test(arg.raw)) {
				continue;
			}
			if (PUSH_VALUE_OPTIONS.has(arg.word)) {
				i++;
				continue;
			}
		}
		if (scope.canForce(arg, refspecsOnly)) return true;
	}
	return false;
}

// `raw` too: the lexer drops the backslashes of an unquoted Windows path.
const isGit = (word: ShellWord | undefined): boolean =>
	word !== undefined &&
	[word.word, word.raw].some((text) =>
		/^git(?:\.exe)?$/i.test(commandBaseName(text)),
	);

/** Whether `text` can hold a brace list or range: `pu{s..s}h`, `p{ush,x}`. */
function canHoldList(text: string): boolean {
	const open = text.indexOf('{');
	return open !== -1 && /,|\.\./.test(text.slice(open));
}

/** Without `push` only a variable or a brace list can hold the subcommand. */
function canHoldPush(statement: string): boolean {
	const text = statement.replace(/['"\\^]/g, '');
	if (/push/i.test(text) || canHoldList(text)) return true;
	const git = text.search(/git/i);
	return git !== -1 && /[$%]/.test(text.slice(git));
}

const REDIRECT = /^(?:\d+|&)?[<>][<>&|]*$/;

/** The words of the command that a statement runs, without its redirects. */
function callOf(statement: string, work: Work): ShellWord[] {
	let words = peelStatement(statement);
	if (/[<>]/.test(statement)) {
		words = words.filter(
			(word, n) =>
				!REDIRECT.test(word.raw) && !REDIRECT.test(words[n - 1]?.raw ?? ''),
		);
	}
	// `>f A=1 git push`: an assignment can follow the redirect.
	if (/^[A-Za-z_]\w*\+?=/.test(words[0]?.raw ?? '')) {
		words = peelStatement(words.map((w) => w.raw).join(' '));
	}
	// `{git,push} --force`
	const [head, ...rest] = words;
	if (head === undefined || !hasOpenBrace(head)) return words;
	// Only the first result can be the program. One with a blank can be a large
	// part of a script whose quotes another shell reads the other way.
	const text = firstResult(head.word);
	const first = text === head.word ? head : { word: text, raw: text };
	// After a wrapper the text is read again, and its lists with it. A quote
	// that never closes in the first copy closes in the second.
	// An empty last result of a lone word, `{a,}`: with a blank at the end the
	// unwrap trims the joined words, so that `payloadsOf` reads them again.
	const blank =
		rest.length === 0 &&
		text.length <= MAX_COPIED_CHARS &&
		/,\}+$/.test(head.word)
			? ' '
			: '';
	const call = [first, { ...head, raw: head.word + blank }, ...rest];
	if (/\s/.test(text) && !isGit(first) && carrierRun(call) === null) {
		if (text.length > MAX_COPIED_CHARS || payloadsOf(call, work).length === 0) {
			return call;
		}
		const yielded = expandLists([head], work);
		return yielded[0] === head ? call : [...yielded, ...rest];
	}
	return [...expandLists([head], work), ...rest];
}

const RANGE_START =
	/^(?:(?=-?\d+\.\.-?\d|[a-z]\.\.[a-z](?:\.|$))(-?\d+|[a-z]))\.\./i;

/** The first word that the brace lists of `word` yield, in linear time. */
function firstResult(word: string): string {
	const open: { before: string; first?: string }[] = [];
	let text = '';
	const parts = word.split(/([{},])/);
	for (const [i, part] of parts.entries()) {
		const group = open[open.length - 1];
		if (part === '{') {
			open.push({ before: text });
			text = '';
		} else if (part === '}' && group !== undefined) {
			open.pop();
			// Only a body without braces of its own can be a range.
			const body = parts[i - 2] === '{' ? (parts[i - 1] as string) : '';
			const first = group.first ?? RANGE_START.exec(body)?.[1];
			text = group.before + (first ?? `{${text}}`);
		} else {
			if (part === ',' && group !== undefined) group.first ??= text;
			text += part;
		}
	}
	return open.reduceRight((rest, { before }) => `${before}{${rest}`, text);
}

function scriptForces(
	source: string,
	depth: number,
	outer: Scope,
	work: Work,
): boolean {
	if (work.readsLayers && outer.hasRead(source, depth)) return false;
	const text = source.replace(/\\\r?\n/g, '');
	const statements = new StatementReader(text, work).read();
	const scope = outer.extend(statements);
	for (const statement of statements) {
		if (!canHoldPush(statement)) continue;
		work.spend(statement.length + 64); // a short one costs more than its text
		const words = callOf(statement, work);
		const command = words[0];
		if (command === undefined) continue;
		if (isGit(command)) {
			if (gitPushForces(words, scope)) return true;
			continue;
		}
		if (isUnreadable(command, work) && mentionsPush(command.word, work.spend)) {
			return true;
		}
		for (const payload of payloadsOf(words, work)) {
			const isForced =
				depth < MAX_DEPTH
					? scriptForces(payload, depth + 1, scope, work)
					: mentionsPush(payload, work.spend);
			if (isForced) return true;
		}
	}
	return false;
}

/** Whether the brace lists of a command word have too many results to read. */
function isUnreadable({ word, raw }: ShellWord, work: Work): boolean {
	const text = unquotedParts(raw);
	// After a quote that never closes, the rest of the text is no word.
	if (!text.includes('{') || /['"]/.test(text)) return false;
	return expandBraces(word, MAX_WORDS, work.spend) === null;
}

/** What is left of `text` without its wrappers. A long chain costs work. */
function unwrapAll(text: string, work: Work): string {
	let current = text.trim();
	for (let i = 0; i < DC_UNWRAP_PARANOID_BOUND; i++) {
		if (i >= FREE_UNWRAPS) work.spend(current.length);
		const inner = dcStripOneWrapper(current);
		if (inner === null || inner === current) break;
		current = inner.trim();
	}
	return current;
}

function payloadsOf(words: ShellWord[], work: Work): string[] {
	const payloads = carrierRun(words)?.payloads ?? [];
	if (payloads.length > 0) return payloads;
	const before = words.map((w) => w.raw).join(' ');
	const after = work.unwrapped.get(before) ?? unwrapAll(before, work);
	// The unwrap follows only the first command of each script: of
	// `bash -c "sh -c 'a'; git push"` it leaves `a`. One layer keeps the rest.
	const layer = (dcStripOneWrapper(before) ?? before).trim();
	if (!work.readsLayers) {
		if (layer !== after) work.hasUnreadLayers = true;
		return after === before ? [] : [after];
	}
	if (after !== before.trim()) work.unwrapped.set(layer, after);
	return [...new Set([after, layer])].filter((text) => text !== before);
}

// ---------------------------------------------------------------------------
// Readings of the text
// ---------------------------------------------------------------------------

/**
 * The end of the double-quoted string at `i`, or -1 when bash cannot read its
 * backticks as pairs.
 */
function bashStringEnd(text: string, i: number, work: Work): number {
	for (let k = i + 1; k < text.length; k++) {
		if (text[k] === '"') return k;
		if (text[k] === '\\') k++;
		else if (text[k] === '`') {
			const close = text.indexOf('`', k + 1);
			const quote = text.indexOf('"', k + 1);
			if (close === -1 || (quote !== -1 && quote < close)) {
				work.spend(k - i); // read again from the next quote
				return -1;
			}
			k = close;
		}
	}
	return text.length;
}

/** PowerShell escapes with a backtick: replaced in the strings bash cannot read. */
function powershellReading(text: string, work: Work): string {
	if (!text.includes('`') || !text.includes('"')) return text;
	let out = '';
	let copied = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== '"') continue;
		const end = bashStringEnd(text, i, work);
		if (end !== -1) {
			i = end;
			continue;
		}
		let j = i + 1;
		while (j < text.length && text[j] !== '"') j += text[j] === '`' ? 2 : 1;
		if (j >= text.length) break;
		out +=
			text.slice(copied, i) + text.slice(i, j + 1).replace(/`[\s\S]/g, '_');
		copied = j + 1;
		i = j;
	}
	return out + text.slice(copied);
}

/**
 * What bash reads as text, but other shells do not: the `#` of `a\ #`, of
 * `$(date)#` and after a no-break space starts no comment, and the `$` of
 * `\$'a'` and `$$'a'` (the process id) no ANSI-C string.
 */
const BASH_LITERAL =
	/(?<!\\)(?:\\\\)*\\(?:[ \t;&|()](?=#)|\$(?='))|(?<!\$)(?:\$\$)+(?=')|\$\([^()]*\)(?=#)|[^\S \t\n]#/g;

/** A new reading is added after the others, so that no refusal is lost. */
function* readingsOf(original: string, work: Work): Generator<string> {
	yield original;
	yield original.replace(/(\s)`\r?\n/g, '$1'); // PowerShell continuation
	yield powershellReading(original, work);
	// `"C:\repo\"` closes on Windows.
	yield original.replace(/"([a-z]:\\[^"\n]*)\\"/gi, '"$1/"');
	// So do `"..\repo\"` and `"\\host\x\"`, but not the `\"` of `"\\s\"(a"`.
	yield original.replace(
		/(?<!\\)"((?:[a-z]:|\.\.?)(?:\\[\w.$~%@([+'{#!&=,;^)\]}`\u0080-\uffff-][^"\n]*)?|\\(?:\\[\w.$~%\u0080-\uffff-][^"\n]*)?)\\"(?=[\s;&|)<>]|$)/gi,
		'"$1/"',
	);
	// The wider class above can pair the quotes differently, so both are read.
	yield original.replace(
		/(?<!\\)"((?:[a-z]:|\.\.?)(?:\\[\w.$~%@([+'{#!&=,\u0080-\uffff-][^"\n]*)?|\\(?:\\[\w.$~%\u0080-\uffff-][^"\n]*)?)\\"(?=[\s;&|)<>]|$)/gi,
		'"$1/"',
	);
	// `# C:\repo\` and `cd C:\repo\` end at the line end. The first reading
	// keeps the continued lines of a push after such a comment.
	yield original.replace(/^[ \t]*#[^'"`\r\n\u2028\u2029]*\\\r?$/gm, '#');
	yield original.replace(/(?<!\\)\\+\r?\n/g, '\n');
	// cmd ends the statement at the `&` of `cd C:\repo\& git ...`.
	yield original.replace(/\\&/g, '&');
	yield original.replace(BASH_LITERAL, '_');
}

/** Whether the lists in `part` have the letters of `name`: a cheap first test. */
function canSpell(part: string, name: string): boolean {
	const text = part.toLowerCase();
	return canHoldList(part) && [...name].every((c) => text.includes(c));
}

/**
 * Whether `text` holds the command `name`, also as `pus{h,x}` or `{p..p}ush`.
 * Without `spend` a brace list that can spell the name is enough.
 */
function holdsName(text: string, name: string, spend?: Spend): boolean {
	if (new RegExp(`\\b${name}\\b`, 'i').test(text)) return true;
	const isName = new RegExp(`(?:^|/)${name}(?:\\.exe)?$`, 'i');
	return text
		.split(/[\s;&|()<>`]+/)
		.some(
			(part) =>
				canSpell(part, name) &&
				(spend === undefined ||
					expandBraces(part, MAX_WORDS, spend)?.some((word) =>
						isName.test(word),
					)),
		);
}

/** The test for text above a limit: which push it is was not read. */
function mentionsPush(original: string, spend?: Spend): boolean {
	const plain = original
		// Before `git` the `\` can end a comment or a path: keep the two lines.
		.replace(/\\\r?\n(?=[\s'"]*git\b)/gi, '\n')
		.replace(/\\\r?\n/g, '')
		.replace(/\\(?=git(?:\.exe)?["'^]*(?:\s|$))/gi, ' ') // `C:\Git\cmd\git.exe`
		.replace(/['"\\^]/g, '');
	const defaults = plain.replace(DEFAULT_VALUE, '$1');
	const text = defaults === plain ? plain : `${plain}\n${defaults}`;
	return holdsName(text, 'git', spend) && holdsName(text, 'push', spend);
}

/** `mentionsPush` with its own limit, above which it does not expand a list. */
function mentionsPushAboveLimit(original: string): boolean {
	try {
		return mentionsPush(original, new Work().spend);
	} catch (error) {
		if (error instanceof WorkLimitReached) return mentionsPush(original);
		throw error;
	}
}

/** Whether `original` runs a `git push` that forces. */
export function forcePushIn(original: string): boolean {
	const joined = original.replace(/\\\r?\n/g, '');
	// Quotes and escapes can stand between the letters: `git p"ush"`.
	if (!/p[\\^'"]*u[\\^'"]*s/i.test(joined) && !canHoldList(joined)) {
		return false;
	}
	// Layers cost more work. They have a limit of their own, so that they only
	// add refusals to those of the first pass.
	for (const readsLayers of [false, true]) {
		const work = new Work(readsLayers);
		const scope = new Scope(new Map(), work);
		const seen = new Set<string>();
		try {
			for (const text of readingsOf(original, work)) {
				if (seen.has(text)) continue;
				seen.add(text);
				if (scriptForces(text, 0, scope, work)) return true;
			}
		} catch (error) {
			if (error instanceof WorkLimitReached)
				return mentionsPushAboveLimit(original);
			throw error;
		}
		if (!work.hasUnreadLayers) return false;
	}
	return false;
}
