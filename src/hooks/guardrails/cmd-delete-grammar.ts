/**
 * cmd.exe rd/rmdir/del recursion-switch grammar (leaf module — no local
 * imports: both the destructive guard (guardrails/destructive-command.ts)
 * and the shell-write detector (shell-write-detect.ts) consume it, and
 * destructive-command already imports from shell-write-detect, so hosting
 * the grammar in either would create a cycle).
 *
 * Modeled from executed cmd.exe ground truth (PR #3499 review round):
 * - cmd scans each UNQUOTED argument for the FIRST `/` — everything from it
 *   to the end of the token is switch text; the text before it is the path.
 *   `rd zzz/s` therefore deletes `zzz` recursively (`rd zzz /s`), and so do
 *   `rd ../s` and `rd ./s`.
 * - A fully double-quoted token is a path; cmd does not scan it for
 *   switches (`rd "/s" x` does not recurse — `"/s"` is a path).
 * - Single quotes are NOT quotes for cmd (`rd 'zzz/s'` splits at the slash).
 * - `^/` caret escapes decode to `/` (normalized by dcNormalizeCommand).
 */

/**
 * Whether the path components read so far (`.` and empty ones dropped, `..`
 * resolved) put a next component `start` at Git Bash's start script:
 * `usr/bin/start` under any prefix, or the absolute `/bin/start` (Git Bash
 * mounts `/bin` on `/usr/bin`).
 */
function cmdStartStackIsGitBin(stack: string[], absolute: boolean): boolean {
	const n = stack.length;
	if (absolute && n === 1 && stack[0] === 'bin') return true;
	return n >= 2 && stack[n - 1] === 'bin' && stack[n - 2] === 'usr';
}

/**
 * Push one path component onto `stack` the way a path resolves: an empty
 * component (`//`) and `.` are dropped, `..` drops the component before it.
 */
function cmdStartPushComponent(stack: string[], part: string): void {
	if (part === '' || part === '.') return;
	if (part === '..' && stack.length > 0 && stack[stack.length - 1] !== '..') {
		stack.pop();
		return;
	}
	stack.push(part);
}

/**
 * Length of a `start` head at the start of `text`, trailing blanks
 * included, or 0 when the text starts with no `start` that runs cmd.exe's
 * start: the bare word (`start`, `"start"`, `'start'`), or Git Bash's
 * `/usr/bin/start`, the script that runs `"$COMSPEC" //c start "$@"` (Stage
 * B round 4, P-2). That script is reached by any path that resolves to it:
 * `usr/bin/start` under any prefix, either separator, quoted or with an
 * escaped blank (`/c/Program\ Files/Git/usr/bin/start`), the absolute
 * `/bin/start`, and doubled, `.` and `..` components (`/usr//bin/start`,
 * `/usr/./bin/start`; PR #4160 round 6, from the round-5 test engineer's
 * runs). Any other path to a `start` is another program (`./scripts/start`,
 * `bin/start`, `./bin/start`; Stage B round 5, F6). The head must be
 * followed by a blank or a glued switch (`start/b`). One forward pass over
 * the word: linear.
 */
export function cmdStartHeadLength(text: string): number {
	let length = 0;
	const quoted = /^(?:"([^"]*)"|'([^']*)')(?=[\s/])/.exec(text);
	if (quoted) {
		const word = (quoted[1] ?? quoted[2] ?? '').toLowerCase();
		const stack: string[] = [];
		const parts = word.split(/[\\/]/);
		const last = parts.pop();
		for (const part of parts) cmdStartPushComponent(stack, part);
		if (
			last === 'start' &&
			(parts.length === 0 || cmdStartStackIsGitBin(stack, word.startsWith('/')))
		) {
			length = quoted[0].length;
		}
	} else {
		const word = /^(?:[^\s"'\\]|\\[\s\S])*/.exec(text)?.[0] ?? '';
		const absolute = /^[\\/]/.test(word);
		const stack: string[] = [];
		let part = '';
		let partStart = 0;
		for (let i = 0; i <= word.length; i += 1) {
			const ch = word[i];
			if (ch === '\\' && /\s/.test(word[i + 1] ?? '')) {
				part += word[i + 1];
				i += 1;
				continue;
			}
			if (ch !== undefined && ch !== '/' && ch !== '\\') {
				part += ch.toLowerCase();
				continue;
			}
			if (
				part === 'start' &&
				/[\s/]/.test(text[i] ?? '') &&
				(partStart === 0 || cmdStartStackIsGitBin(stack, absolute))
			) {
				length = i;
				break;
			}
			cmdStartPushComponent(stack, part);
			part = '';
			partStart = i + 1;
		}
	}
	if (length === 0) return 0;
	while (length < text.length && /\s/.test(text[length] as string)) length += 1;
	return length;
}

/**
 * Whether slash-separated switch TEXT (the characters after the first
 * unquoted `/` of a cmd.exe argument) parses as a switch cluster: every
 * slash-separated segment is 1–2 ASCII letters — `s`, `S`, `q`, `s/q`,
 * `sq`, `qs`. Multi-letter segments never qualify: `share` and
 * `src/old` are not switch names (real cmd.exe rejects `rd a/share/b` with
 * "Parameter format not correct" — nothing is deletable, so the argument is
 * a plain path operand, and on POSIX it stays an ordinary nested path).
 */
export function dcIsSwitchClusterText(text: string): boolean {
	if (text.length === 0) return false;
	const segments = text.split('/');
	return (
		segments.length > 0 && segments.every((seg) => /^[A-Za-z]{1,2}$/.test(seg))
	);
}

/**
 * Split a cmd.exe argument string into whitespace-delimited tokens, treating
 * ONLY double quotes as quoting. A quoted span may sit mid-token
 * (`del /s"file.txt"` is one token: switch `s` glued to the quoted operand
 * `file.txt`). Also used by the mklink arm of the destructive guard
 * (#4072: real cmd.exe creates a junction from `mklink /J,l,..\t`).
 */
export function dcScanCmdTokens(args: string): string[] {
	const tokens: string[] = [];
	let current = '';
	let inQuote = false;
	for (const ch of args) {
		if (ch === '"') {
			inQuote = !inQuote;
			current += ch;
			continue;
		}
		// cmd.exe splits internal-command arguments on unquoted , ; = as
		// well as whitespace before the switch scan (executed ground truth:
		// rd /s,/q,<path> removes the tree), so those characters are
		// argument boundaries here too. Unquoted cmd delimiters ( ) < > |
		// & are boundaries as well (#3512 review F-1): a delimiter glued to
		// the switch (`(rd x /s)`, `rd x /s>nul`, block-wrapped
		// `if exist x (rd x /S)`) still reaches the switch at execution, and
		// splitting keeps those forms destructive instead of letting `/s)`
		// fail cluster validation. Quoted spans stay protected (a quoted
		// `"/s"` remains a path), and over-splitting an unquoted path only
		// widens the candidate-switch set — the fail-closed direction.
		if (!inQuote && /[\s,;=()<>|&]/.test(ch)) {
			if (current.length > 0) tokens.push(current);
			current = '';
			continue;
		}
		current += ch;
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

/** One cmd.exe argument token split at its first unquoted `/`. */
export interface DcCmdSwitchTokenParts {
	/** Text before the first unquoted `/` (the whole token when there is none). */
	prefix: string;
	/**
	 * Switch text: from after the first unquoted `/` up to an optional
	 * following double quote, with quotes removed. Undefined when the token
	 * has no unquoted `/`.
	 */
	switchText: string | undefined;
}

/**
 * Split one cmd.exe argument token (from dcScanCmdTokens) at its FIRST
 * unquoted `/`: the text before it is positional, the text after it is
 * switch text (executed ground truth, PR #3499 for rd/del and #4072 for
 * mklink: `mklink lnk/J ..\t` and `mklink lnk ..\t/J` create a junction, and
 * `mklink /J lnk ../t` fails with `Invalid switch - "t"`). A `/` inside a
 * quoted span is not a switch.
 */
export function dcSplitCmdSwitchToken(token: string): DcCmdSwitchTokenParts {
	let inQuote = false;
	let slashIdx = -1;
	for (let i = 0; i < token.length; i += 1) {
		if (token[i] === '"') {
			inQuote = !inQuote;
			continue;
		}
		if (!inQuote && token[i] === '/') {
			slashIdx = i;
			break;
		}
	}
	if (slashIdx < 0) return { prefix: token, switchText: undefined };
	const afterSlash = token.slice(slashIdx + 1);
	const quoteIdx = afterSlash.indexOf('"');
	return {
		prefix: token.slice(0, slashIdx),
		switchText: (quoteIdx >= 0
			? afterSlash.slice(0, quoteIdx)
			: afterSlash
		).replace(/["']/g, ''),
	};
}

/**
 * Whether any cmd.exe argument token of `args` carries a switch cluster
 * containing at least one of `letters` (case-insensitive). The scan is the
 * executed-ground-truth cmd.exe grammar: quote-aware first-unquoted-`/` per
 * token, switch text up to an optional following quote, and cluster
 * validation — `rd "/s" x` (fully quoted token) and `rmdir src/share/x`
 * (invalid cluster `share/x`) never fire, `rd zzz/s` (glued to the path
 * prefix) does. Unquoted cmd delimiters `( ) < > | &` are argument
 * boundaries (#3512 review F-1): a delimiter glued to the switch
 * (`(rd x /s)`, `rd x /s>nul`) still reaches the switch at execution.
 * Shared by the destructive guard's recursion pass (`letters: 's'`, #3499)
 * and the shared command classifier's windows-recursive-delete rule
 * (`letters: 'sqf'`, #3505) so the two surfaces cannot drift apart.
 */
export function dcHasCmdDeleteSwitch(args: string, letters: string): boolean {
	const wanted = letters.toLowerCase();
	return dcScanCmdTokens(args).some((token) => {
		const { switchText } = dcSplitCmdSwitchToken(token);
		if (switchText === undefined || !dcIsSwitchClusterText(switchText)) {
			return false;
		}
		const cluster = switchText.replace(/\//g, '').toLowerCase();
		for (const letter of wanted) {
			if (cluster.includes(letter)) return true;
		}
		return false;
	});
}

/**
 * `start` switches that consume the FOLLOWING word as their argument
 * (`start /d DIR`, `/affinity MASK`, `/node N`, `/machine NAME`). Every other
 * switch-shaped word is a no-argument switch. Both slash spellings (`//d` is
 * the Git Bash form, #3145) and the `-` spelling are accepted: skipping a
 * word too many only exposes an additional candidate body, which is the
 * fail-closed direction (PR #4160, F-2).
 */
const START_ARG_SWITCH = /^(?:\/{1,2}|-)(?:d|affinity|node|machine)$/i;
/**
 * `start /dDIR` — the directory glued to the switch, which may hold a quoted
 * span with blanks (`/d"..\x y"`; PR #4160 round 2, addendum).
 */
const START_GLUED_DIR_SWITCH = /^(?:\/{1,2}|-)d(?:"[^"]*"|\S)+$/i;
/** Any other `start` switch word (`/b`, `/realtime`, `/separate`, …). */
const START_NO_ARG_SWITCH = /^(?:\/{1,2}|-)[a-z]+$/i;

/** One peeled cmd.exe statement body. */
export interface DcCmdPrefixBody {
	body: string;
	/**
	 * True when reaching this body peeled a `start /d DIR`: the body runs in
	 * DIR, so a relative operand no longer resolves against the caller's cwd
	 * (PR #4160, F-8-new). Every other prefix (`@`, redirects, `if`, `for`, a
	 * parenthesized block, `start` without `/d`) keeps the caller's cwd.
	 */
	chdir: boolean;
}

/**
 * Extract bounded cmd.exe statement bodies hidden behind common prefixes.
 * Candidates are never verdicts; callers still pass every result through the
 * normal verb-anchored guard arms. Redirect prefixes are retained as candidates
 * and an additional post-redirect body is exposed for destructive matching.
 *
 * One call peels at most eight prefix steps. It is NOT a fixed point on its
 * own: the destructive collector re-peels the last body (and the wrapper
 * unwrap of every body) until nothing new appears, under a bound that fails
 * closed (dcPrefixUnwrapClosure in destructive-command.ts, PR #4160 F-1).
 */
export function dcCmdStatementPrefixBodies(segment: string): string[] {
	return dcCmdStatementPrefixPeel(segment).map((entry) => entry.body);
}

/** {@link dcCmdStatementPrefixBodies} with the per-body `start /d` flag. */
export function dcCmdStatementPrefixPeel(segment: string): DcCmdPrefixBody[] {
	return dcCmdStatementPrefixAnalysis(segment).bodies;
}

/**
 * cmd.exe argument delimiters in an `if` condition and around `for … do`.
 * Verified on cmd.exe: `if ;exist; .;rd /s /q v`, `if exist .,rd /s /q v`,
 * `if a==a,rd /s /q v`, `if /i;a==A rd /s /q v` and `if not=exist=x rd /s /q
 * v` all run the rd. A double-quoted span is part of the token it touches:
 * `if exist "."rd /s /q v` runs nothing (`"."rd` is one operand).
 */
const CMD_IF_DELIMITER = /[\s,;=]/;
/** Unary `if` condition keywords (each takes one operand). */
const CMD_IF_UNARY = new Set([
	'exist',
	'errorlevel',
	'defined',
	'cmdextversion',
]);
/** Binary `if` comparison keywords (`if [/i] a EQU b`). */
const CMD_IF_COMPARE = new Set(['equ', 'neq', 'lss', 'leq', 'gtr', 'geq']);
/**
 * Token boundaries examined after an `if` whose condition is not recognised
 * (and `do` words examined after an unread `for` head). The longest
 * condition the grammar reads (`/i not a EQU b`) is five tokens, counted with
 * caret escapes glued into their tokens. A condition the grammar cannot read
 * (an unmodelled expansion, or a spelling the tokenizer gets wrong) has no
 * such limit, so when text is left past the last examined boundary the
 * segment is reported {@link DcCmdPrefixAnalysis.exhausted} and the
 * destructive gate refuses it instead of guessing (PR #4160 round 2, Stage B
 * F-A: decoding `^ ` to a blank once made a one-comparison condition read as
 * eight tokens, which hid the body past the bound).
 */
export const CMD_IF_CANDIDATE_TOKENS = 8;

/**
 * `text` with each caret escape outside double quotes resolved where it
 * cannot change a token boundary: `^X` becomes `X` for a letter, digit or `/`
 * (`ex^ist` is `exist`, `^/i` is `/i`, `c^md` is `cmd`; verified on cmd.exe).
 * An escaped delimiter (`a^ b`, `x^,y`) is kept, because cmd.exe glues it
 * into the token and decoding it would split the token; the tokenizers below
 * read it. Inside double quotes a caret is literal.
 */
export function cmdUncaretLetters(text: string): string {
	if (!text.includes('^')) return text;
	let out = '';
	let quoted = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i] as string;
		if (!quoted && ch === '^') {
			// An escaped character never opens or closes a quoted span (the
			// tokenizer below reads `^"` the same way).
			const next = text[i + 1] ?? '';
			out += /[a-z0-9/]/i.test(next) ? next : ch + next;
			i += 1;
			continue;
		}
		if (ch === '"') quoted = !quoted;
		out += ch;
	}
	return out;
}

/** One cmd.exe token of an `if` condition: its text and where it starts. */
interface CmdToken {
	text: string;
	start: number;
	end: number;
}

/**
 * The first `limit` cmd.exe tokens of `text`: runs of non-delimiters, with a
 * double-quoted span glued into the token around it. Outside quotes a caret
 * escapes the next character, which stays in the token even when it is a
 * delimiter: `a^ b^ c==a^ b^ c` is one comparison of `a b c` (verified on
 * cmd.exe; reading `^ ` as a delimiter made the condition look like eight
 * tokens and hid the body, PR #4160 round 2, Stage B F-A). An escaped quote
 * does not open a quoted span. `unbalanced` reports an unterminated quote;
 * cmd.exe rejects such a line ("The syntax of the command is incorrect") and
 * runs nothing from the quote on, so no token is produced past it.
 */
function cmdConditionTokens(
	text: string,
	limit: number,
): { tokens: CmdToken[]; unbalanced: boolean } {
	const tokens: CmdToken[] = [];
	let i = 0;
	while (tokens.length < limit) {
		while (i < text.length && CMD_IF_DELIMITER.test(text[i] as string)) i += 1;
		if (i >= text.length) break;
		const start = i;
		let quoted = false;
		while (
			i < text.length &&
			(quoted || !CMD_IF_DELIMITER.test(text[i] as string))
		) {
			if (!quoted && text[i] === '^') {
				i += 2;
				continue;
			}
			if (text[i] === '"') quoted = !quoted;
			i += 1;
		}
		i = Math.min(i, text.length);
		if (quoted) return { tokens, unbalanced: true };
		tokens.push({ text: text.slice(start, i), start, end: i });
	}
	return { tokens, unbalanced: false };
}

/**
 * Index (into `tokens`) of the token that starts the body of a recognised
 * `if` condition, `tokens.length` when the condition has no body, or -1
 * when the condition is not one cmd.exe accepts in the shapes modelled here:
 * `[/i] [not] exist|errorlevel|defined|cmdextversion X`, `[/i] [not] a==b`
 * (only delimiters other than `=` around the `==`), and `[/i] [not] a OP b`
 * for OP in EQU/NEQ/LSS/LEQ/GTR/GEQ. Keywords match case-insensitively.
 * A caret inside a keyword (`ex^ist`, `^/i`) is decoded before this runs:
 * by dcNormalizeCommand on the gate's text, and by cmdUncaretLetters on
 * the write analysis's.
 */
function cmdIfBodyToken(text: string, tokens: CmdToken[]): number {
	const word = (k: number): string => tokens[k]?.text.toLowerCase() ?? '';
	const between = (k: number): string =>
		text.slice(tokens[k]?.end ?? 0, tokens[k + 1]?.start ?? text.length);
	let k = 0;
	if (word(k) === '/i') k += 1;
	if (word(k) === 'not') k += 1;
	if (k >= tokens.length) return -1;
	if (CMD_IF_UNARY.has(word(k))) {
		return k + 1 < tokens.length ? Math.min(k + 2, tokens.length) : -1;
	}
	if (k + 1 >= tokens.length) return -1;
	if (/^[\s,;]*==[\s,;]*$/.test(between(k))) {
		return Math.min(k + 2, tokens.length);
	}
	if (
		CMD_IF_COMPARE.has(word(k + 1)) &&
		k + 2 < tokens.length &&
		/^[\s,;]+$/.test(between(k)) &&
		/^[\s,;]+$/.test(between(k + 1))
	) {
		return Math.min(k + 3, tokens.length);
	}
	return -1;
}

/** A cmd.exe `for` head the peel reads exactly (switch, its argument, set, `do`). */
const CMD_FOR_HEAD =
	/^for\s+(?:\/[a-z]+\s+(?:"[^"]*"\s+|(?![%"])[^\s"]+\s+)?)?%{1,2}[^\s%"]+\s+in\s*\((?:"[^"]*"|[^)"])*\)\s*do(?=[\s,;=(])[\s,;=]*/i;

/** Result of {@link dcCmdStatementPrefixAnalysis}. */
export interface DcCmdPrefixAnalysis {
	bodies: DcCmdPrefixBody[];
	/**
	 * True when an `if` or `for` head was found whose condition or loop
	 * header the peel does not read exactly (PR #4160 round 2, F1). The
	 * bodies then hold every place cmd.exe could start the body (each of the
	 * first {@link CMD_IF_CANDIDATE_TOKENS} condition tokens, each text after
	 * a `do`), never one guessed body; write analysis keeps the original
	 * command so its parse gate still judges it.
	 */
	unrecognised: boolean;
	/**
	 * True when an unread `if` or `for` head has more text past the last
	 * candidate it examined ({@link CMD_IF_CANDIDATE_TOKENS}): the body could
	 * start there, so the candidates do not cover it. The destructive gate
	 * refuses such a segment when cmd.exe runs it (PR #4160 round 2, Stage B
	 * F-A); under bash such a head is inert (see {@link startPeeled}).
	 */
	exhausted: boolean;
	/**
	 * True when the chain peeled a `start` head. What follows `start` runs
	 * on cmd.exe even from bash: Git Bash's `/usr/bin/start` is
	 * `"$COMSPEC" //c start "$@"`, and cmd.exe's start runs a built-in such
	 * as `if` as `cmd /K if …` (verified: `start //b //wait if a==a echo
	 * HIT` from bash printed HIT). Every body and an {@link exhausted} head
	 * of such a chain are cmd-executed (PR #4160 round 2, Stage B).
	 */
	startPeeled: boolean;
	/**
	 * The text the peel chain ended on (the body of the last prefix it
	 * read), for write analysis. Unlike {@link bodies} it is never an
	 * else-branch or a paren-block interior on its own: the then-branch and
	 * the else-branch stay together.
	 */
	chainBody: string;
	/**
	 * Each leading redirect the chain stripped, in order. A redirect ahead
	 * of a statement applies to the whole statement (`if exist x >o echo a`
	 * writes `o`), so write analysis puts them back in front of
	 * {@link chainBody} (PR #4160 round 2, addendum B1).
	 */
	chainRedirects: string[];
	/**
	 * True when a peeled head changed something write analysis cannot see
	 * in {@link chainBody}: a `start /d` working directory, or a `for /f`
	 * set that runs a command. Write analysis then keeps the original
	 * command (PR #4160 round 2, addendum).
	 */
	writeOpaque: boolean;
}

/**
 * The command a `for /f` set runs: the text after `in ('` (or `` in (` ``
 * with usebackq), both up to its last matching quote and to the end of the
 * line. `for /f %i in ('rd /s /q ..\x') do echo %i` runs the rd; peeling
 * the head to `echo %i` dropped it (PR #4160 round 2, addendum).
 */
function cmdForCommandSet(text: string): string[] {
	if (!/^for\s+\/f(?=[\s"])/i.test(text)) return [];
	const open = /\bin\s*\(\s*(['`])/i.exec(text);
	if (!open) return [];
	const start = open.index + open[0].length;
	const sets = [text.slice(start)];
	const close = text.lastIndexOf(open[1] as string);
	if (close > start) sets.push(text.slice(start, close));
	return sets;
}

/**
 * {@link dcCmdStatementPrefixPeel} plus whether a prefix head was left
 * unread. STRUCTURAL RULE (PR #4160 round 2, F1): a head with no positive
 * grammar match is never peeled to "the rest". `if cmdextversion 2 rd …`
 * used to peel to `cmdextversion 2 rd …`, whose verb is `cmdextversion`, so
 * every arm missed the rd and the clean parse removed base's refusal.
 */
export function dcCmdStatementPrefixAnalysis(
	segment: string,
): DcCmdPrefixAnalysis {
	const candidates = new Map<string, boolean>();
	let chdir = false;
	let unrecognised = false;
	let exhausted = false;
	let startPeeled = false;
	let writeOpaque = false;
	const chainRedirects: string[] = [];
	const push = (value: string | undefined): void => {
		const body = value?.trim();
		if (body) candidates.set(body, (candidates.get(body) ?? false) || chdir);
	};
	let current = segment.trim();
	push(current);
	for (let depth = 0; depth < 8; depth += 1) {
		const before = current;
		// A whole run of `@` is one step (`@@@@rd` runs rd): stripping one
		// `@` per step let nine of them exhaust the step budget (PR #4160, F-1).
		current = current.replace(/^@[@\s]*/, '');
		if (current !== before) {
			push(current);
			continue;
		}

		// The redirect target is one cmd/bash word: a quoted span glues into
		// it (`>a"b c" rd …` writes to `ab c` and runs the rd — verified on
		// cmd.exe), so `\S+` alone stopped inside the quote and hid the verb
		// (PR #4160 round 2, F1 audit). A caret-escaped blank glues too:
		// `>a^ b rd …` writes `a b` and runs the rd (verified on cmd.exe;
		// Stage B F-A audit). The `\S+` reading stays a candidate.
		const loose =
			/^(?:(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)\s*(?:"[^"]*"|\S+)\s*)+/s.exec(
				current,
			);
		if (loose) push(current.slice(loose[0].length));
		const redirect =
			/^(?:(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)\s*(?:"[^"]*"|\^[\s\S]|[^\s"^])+\s*)+/s.exec(
				current,
			);
		if (redirect) {
			chainRedirects.push(redirect[0].trim());
			push(current.slice(redirect[0].length));
			current = current.slice(redirect[0].length).trim();
			push(current);
			continue;
		}

		const ifHead = /^if(?=[\s,;=])/i.exec(current);
		if (ifHead) {
			// cmd.exe reads `if [/i] [not] <condition> <body>` in that order
			// (`if not /i …` and `if /i /i …` are syntax errors; PR #4160,
			// C-01), with `,;=` as delimiters and quoted spans glued into their
			// token. The body is taken only when the condition parses exactly;
			// otherwise every token start that could begin the body is a
			// candidate and the segment is reported unrecognised — never the
			// whole rest as the body (PR #4160 round 2, F1).
			const rest = current.slice(ifHead[0].length);
			const { tokens, unbalanced } = cmdConditionTokens(
				rest,
				CMD_IF_CANDIDATE_TOKENS,
			);
			// An unterminated quote is fatal only where the condition or the
			// body start lies inside it (`if exist "a b rd …` is a syntax
			// error); a quote left open later in the body leaves the command
			// running (`if exist "a b" rd /s /q v "` runs the rd).
			let bodyToken = cmdIfBodyToken(rest, tokens);
			if (unbalanced && bodyToken >= tokens.length) bodyToken = -1;
			if (bodyToken < 0) {
				unrecognised = true;
				for (const token of tokens) push(rest.slice(token.start));
				// Text left past the last candidate could hold the body: the
				// gate refuses rather than guess (Stage B F-A). An unbalanced
				// quote is a syntax error on cmd.exe, so that line never runs.
				if (
					!unbalanced &&
					cmdConditionTokens(rest, CMD_IF_CANDIDATE_TOKENS + 1).tokens.length >
						CMD_IF_CANDIDATE_TOKENS
				) {
					exhausted = true;
				}
				break;
			}
			const body =
				bodyToken < tokens.length
					? rest.slice((tokens[bodyToken] as CmdToken).start)
					: '';
			push(body);
			const blockStart = body.indexOf('(');
			if (blockStart >= 0) {
				let nesting = 0;
				let quoted = false;
				for (let i = blockStart; i < body.length; i += 1) {
					if (body[i] === '"') quoted = !quoted;
					if (quoted) continue;
					if (body[i] === '(') nesting += 1;
					else if (body[i] === ')' && --nesting === 0) {
						push(body.slice(blockStart + 1, i));
						break;
					}
				}
			}
			const elseAt = body.search(/\s+else\s+/i);
			if (elseAt >= 0) push(body.slice(elseAt).replace(/^\s+else\s+/i, ''));
			// Every later `else` starts a candidate too: the second branch of
			// `if a echo x else echo y else rd …` sat behind the first one and
			// was never a head (PR #4160 round 2, addendum). The pieces sum to
			// the body's length, so a long chain stays linear.
			for (const branch of body.split(/\s+else\s+/i).slice(2)) push(branch);
			current = body.trim();
			continue;
		}

		// cmd.exe spells the FOR loop switch before the variable (/d, /r, /l,
		// /f), with an optional root (/r DIR) or option string (/f "…") —
		// peel them too, or the variable sits ahead of the body and the peel
		// stops (PR #4160, U-03). `in(…)do` needs no spaces.
		const forSets = cmdForCommandSet(current);
		if (forSets.length > 0 || /^for\s+\/f(?=[\s"])/i.test(current)) {
			writeOpaque = true;
			for (const set of forSets) push(set);
		}
		const forHead = CMD_FOR_HEAD.exec(current);
		if (forHead) {
			current = current.slice(forHead[0].length).trim();
			push(current);
			continue;
		}
		if (/^for(?=[\s,;=])/i.test(current)) {
			// A `for` head the grammar above does not read (a quoted `)` in
			// the set, an unmodelled switch): the body cmd.exe runs starts
			// after a `do`, so the text after each unquoted `do` word is a
			// candidate (PR #4160 round 2, F1 — never the whole rest).
			unrecognised = true;
			let quoted = false;
			let found = 0;
			for (let i = 0; i < current.length; i += 1) {
				if (current[i] === '"') quoted = !quoted;
				if (quoted) continue;
				const doWord = /^do(?=[\s,;=(])[\s,;=]*/i.exec(
					current.slice(i, i + 64),
				);
				if (doWord && /[\s,;=)"]/.test(current[i - 1] ?? '')) {
					if (found === CMD_IF_CANDIDATE_TOKENS) {
						// A further `do` past the bound: refuse, never guess
						// (Stage B F-A).
						exhausted = true;
						break;
					}
					push(current.slice(i + doWord[0].length));
					found += 1;
				}
			}
			break;
		}

		// `start/b …` runs like `start /b …` (verified on cmd.exe), and a
		// glued switch run `/b/wait` is two switches. Git Bash's start script
		// runs the same ({@link cmdStartHeadLength}).
		const startHeadLength = cmdStartHeadLength(current);
		if (startHeadLength > 0) {
			startPeeled = true;
			push(current.slice(startHeadLength));
			const startWords = shellLikeCmdWords(
				current.slice(startHeadLength),
			).flatMap((word) =>
				/^(?:\/[a-z]+){2,}$/i.test(word)
					? (word.match(/\/[a-z]+/gi) ?? [word])
					: [word],
			);
			let index = 0;
			// The full start switch grammar, in any order and any number: the
			// quoted title may sit before or after switches (`start "t" /wait …`,
			// PR #4160 SP-01/U-01), and an unknown switch word never stops the
			// skip — `/realtime`, `/normal`, `/i`, `/shared`, `/affinity N`,
			// `/node N`, `/machine X` all used to leave the payload unpeeled and
			// allowed (PR #4160, F-2). /d (and the glued /dDIR) moves the
			// payload's working directory.
			let titleSkipped = false;
			for (;;) {
				const w = startWords[index];
				if (w === undefined) break;
				if (START_ARG_SWITCH.test(w)) {
					if (/d$/i.test(w)) {
						chdir = true;
						writeOpaque = true;
					}
					index += 2;
					continue;
				}
				if (START_GLUED_DIR_SWITCH.test(w) && !START_NO_ARG_SWITCH.test(w)) {
					chdir = true;
					writeOpaque = true;
					index += 1;
					continue;
				}
				if (START_NO_ARG_SWITCH.test(w)) {
					// `/dsrc` is all letters, so it also lands here: a glued /d
					// directory spelled with letters only still moves the cwd.
					if (/^(?:\/{1,2}|-)d/i.test(w)) {
						chdir = true;
						writeOpaque = true;
					}
					index += 1;
					continue;
				}
				if (!titleSkipped && w.startsWith('"')) {
					// The first quoted word is the title — unless the title was
					// an empty `""` the top-level normalization already removed,
					// in which case this word is the command (`start "" /b "rm"
					// -rf …` reaches here as `start /b "rm" -rf …`). Keep that
					// reading as a candidate too (PR #4160 round 2, F2).
					push(startWords.slice(index).join(' '));
					titleSkipped = true;
					index += 1;
					continue;
				}
				break;
			}
			current = startWords.slice(index).join(' ').trim();
			if (/^(?:cmd|cmd\.exe)\b/i.test(current)) {
				// Accept both slash spellings (//c is the Git Bash form, #3145)
				// and strip one surrounding pair of quotes — the payload keeps
				// its quotes otherwise and the verb never reaches the head
				// (PR #4160, F-2).
				const match = /\s\/{1,2}(?:c|k)\s+/i.exec(current);
				if (match) {
					const payload = current.slice(match.index + match[0].length).trim();
					current = payload.replace(/^(['"])([^'"]*)\1$/, '$2');
				}
			}
			push(current);
			continue;
		}

		if (current.startsWith('(') && current.endsWith(')')) {
			push(current.slice(1, -1));
			current = current.slice(1, -1).trim();
			continue;
		}
		break;
	}
	return {
		bodies: [...candidates].map(([body, chdir]) => ({ body, chdir })),
		unrecognised,
		exhausted,
		startPeeled,
		chainBody: current,
		chainRedirects,
		writeOpaque,
	};
}

/**
 * Split a small cmd prefix body without interpreting quoted whitespace. A
 * quoted span glues into the word it touches, as cmd.exe reads it:
 * `/d"..\x y"` is one switch word, not `/d"..\x` and `y"` (which left `y"`
 * as the command and hid the payload; PR #4160 round 2, addendum). A word
 * with an unterminated quote is read to its next blank.
 */
function shellLikeCmdWords(input: string): string[] {
	return input.match(/(?:"[^"]*"|[^\s"])+|\S+/g) ?? [];
}

/** Split shell command segments without separating quoted text or clobber redirects. */
function dcCmdAnalysisSegments(command: string): string[] {
	const segments: string[] = [];
	let current = '';
	let quote: '' | "'" | '"' = '';
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] as string;
		if (ch === '\\' && i + 1 < command.length && quote !== "'") {
			current += ch + command[++i];
			continue;
		}
		if (ch === '"' && quote !== "'") quote = quote === '"' ? '' : '"';
		else if (ch === "'" && quote !== '"') quote = quote === "'" ? '' : "'";
		if (quote === '') {
			const pair = command.slice(i, i + 2);
			if (pair === '&&' || pair === '||') {
				segments.push(current);
				current = '';
				i += 1;
				continue;
			}
			if (
				(ch === '|' && command[i - 1] !== '>') ||
				ch === ';' ||
				ch === '\n' ||
				ch === '\r'
			) {
				segments.push(current);
				current = '';
				continue;
			}
		}
		current += ch;
	}
	segments.push(current);
	return segments;
}

/**
 * cmd.exe write verbs the POSIX write detector does not model
 * (`detectPosixWrites` is verb-anchored to the POSIX set — cp, mv, tee, …),
 * plus `call`, which runs an arbitrary command or batch file. Bare, these
 * spellings parse cleanly as POSIX with zero writes and are allowed (a
 * pre-existing, separately tracked gap this list does NOT close). Behind an
 * `if`/`for` statement prefix, base blocked them incidentally: bash-parser
 * throws on the cmd control flow and the fail-closed parse gate refuses the
 * command. Peeling the prefix removed that refusal, so `if exist x rename a
 * ..\o`, `for … do robocopy . ..\o`, `if exist x echo hi && copy a ..\o`
 * were newly allowed (PR #4160, F-3/W-01). When any segment of a command was
 * peeled and any command position anywhere in it names one of these verbs,
 * {@link dcCmdWriteAnalysisCommand} hands back the ORIGINAL command, which
 * restores exactly the verdict base gave that command.
 */
const CMD_UNMODELED_WRITE_VERBS = new Set([
	'attrib',
	'call',
	'copy',
	'del',
	'deltree',
	'erase',
	'expand',
	'makecab',
	'md',
	'mkdir',
	'mklink',
	'move',
	'rd',
	'rename',
	'ren',
	'replace',
	'rmdir',
	'robocopy',
	'sort',
	'xcopy',
]);

/** A segment led by a cmd.exe statement prefix the peel understands. */
const CMD_PREFIX_HEAD = /^(?:@|if\s|for\s|start\s)/i;

/**
 * Strip a leading cmd.exe wrapper (`cmd /d /s /c …`) before verb judgment.
 * Also strips one surrounding pair of quotes — the payload keeps its quotes
 * otherwise and the verb is never visible at the head (PR #4160, F-2).
 */
function stripCmdWrapperHead(value: string): string {
	const match = /^cmd(?:\.exe)?\s+(?:\/[a-z]+\s+)*\/{1,2}[ck]\s+/i.exec(value);
	if (!match) return value;
	return value
		.slice(match[0].length)
		.trim()
		.replace(/^(['"])([^'"]*)\1$/, '$2');
}

/**
 * The verbs at every cmd.exe command position of `text`: the head of each
 * piece between unquoted `&`, `|`, `(`, `)`, `;` and newlines, with a leading
 * `@` run, a directory part and an executable extension dropped.
 */
function cmdCommandPositionVerbs(text: string): string[] {
	const verbs: string[] = [];
	let piece = '';
	let quoted = false;
	const flush = (): void => {
		const head = piece
			.trim()
			.replace(/^@[@\s]*/, '')
			.match(/^([^\s"'=,;]+)/)?.[1];
		piece = '';
		if (!head) return;
		const base = head.split(/[\\/]/).pop() ?? head;
		verbs.push(base.replace(/\.(?:exe|com|bat|cmd)$/i, '').toLowerCase());
	};
	for (const ch of text) {
		if (ch === '"') quoted = !quoted;
		if (!quoted && /[&|();\n\r]/.test(ch)) {
			flush();
			continue;
		}
		piece += ch;
	}
	flush();
	return verbs;
}

/** The number of `>` outside double quotes in `text` (cmd.exe quoting). */
function cmdUnquotedRedirectCount(text: string): number {
	let count = 0;
	let quoted = false;
	for (const ch of text) {
		if (ch === '"') quoted = !quoted;
		else if (ch === '>' && !quoted) count += 1;
	}
	return count;
}

/**
 * Peel one prefix-led segment to its fixed point for write analysis: the
 * body the peel chain ended on (and a `cmd /c` head it hands down), with
 * the leading redirects the chain stripped put back in front, is peeled
 * again until nothing changes. One peel call stops after eight steps, so
 * taking its last body alone left `@` ×9 or a ninth nested `if` partially
 * peeled (PR #4160, F-1). Every body seen is reported for the
 * unmodeled-verb scan.
 *
 * STRUCTURAL RULE (PR #4160 round 2, addendum B1/B2): the peel may drop
 * only the prefix heads themselves. The pick used to be the last
 * non-wrapper candidate body, which is the redirect-stripped text
 * (`if exist x >../o echo a` became `echo a`) or the else-branch
 * (`if exist x cp a ../o else echo b` became `echo b`), so the write was
 * dropped and allowed where base refused. A head whose effect the peeled
 * text cannot carry (`start /d`, a `for /f` command set, an unread
 * condition) keeps the original command.
 */
function cmdPeelForWriteAnalysis(segment: string): {
	peeled: string;
	bodies: string[];
	unrecognised: boolean;
} {
	const seen: string[] = [];
	let current = segment;
	for (let round = 0; round < 64; round += 1) {
		const analysis = dcCmdStatementPrefixAnalysis(current);
		if (analysis.unrecognised || analysis.writeOpaque) {
			// An `if`/`for` head the peel does not read exactly (PR #4160
			// round 2, F1), or one whose effect the peeled text cannot carry:
			// no peeled text is trustworthy, so the caller keeps the original
			// command.
			return { peeled: segment, bodies: seen, unrecognised: true };
		}
		const bodies = analysis.bodies.map((entry) => entry.body);
		seen.push(...bodies);
		const body = stripCmdWrapperHead(analysis.chainBody.trim());
		const next = [...analysis.chainRedirects, body].join(' ').trim();
		seen.push(body);
		if (next === current || !CMD_PREFIX_HEAD.test(body)) {
			return { peeled: next, bodies: seen, unrecognised: false };
		}
		current = next;
	}
	// Past the bound the body is still prefix-led; report it unpeeled so the
	// caller's parse gate judges the original text (fail-closed direction for
	// the un-parseable if/for shapes).
	return { peeled: segment, bodies: seen, unrecognised: false };
}

/** Build the one prefix-peeled string consumed by write detection. */
export function dcCmdWriteAnalysisCommand(command: string): string {
	// These are bash control-flow words, not cmd.exe statement heads. Preserve
	// the complete command before splitting so THEN/FI/DO clauses cannot be
	// separated from the leading `if`/`for` and accidentally cmd-peeled.
	if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(command)) return command;
	// Resolve the caret escapes that cannot move a token boundary, as cmd.exe
	// does before it reads a keyword or a verb: a peeled `co^py a ..\o` was
	// handed to the write detector, which does not decode the caret, so the
	// copy was allowed where `copy a ..\o` behind the same prefix was refused
	// (PR #4160 round 2, Stage B F-A). The gate's destructive text is decoded
	// the same way by dcNormalizeCommand.
	const segments = dcCmdAnalysisSegments(command).map((segment) =>
		cmdUncaretLetters(segment.trim()),
	);
	if (!segments.some((segment) => CMD_PREFIX_HEAD.test(segment))) {
		return command;
	}
	const verbTexts: string[] = [];
	let unrecognised = false;
	const peeledSegments = segments.map((trimmed) => {
		verbTexts.push(trimmed);
		if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(trimmed)) return trimmed;
		if (/^(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)/.test(trimmed)) return trimmed;
		if (!CMD_PREFIX_HEAD.test(trimmed)) return trimmed;
		const analysis = cmdPeelForWriteAnalysis(trimmed);
		if (analysis.unrecognised) unrecognised = true;
		const { peeled, bodies } = analysis;
		verbTexts.push(...bodies.map(stripCmdWrapperHead));
		const result = peeled.replace(/\s+else\s+/gi, '; ').trim();
		// Backstop for the structural rule: a redirect the peeled text lost
		// (one inside the condition, `if exist x>../o echo a`, which cmd.exe
		// applies to the whole statement) keeps the original command.
		if (cmdUnquotedRedirectCount(result) < cmdUnquotedRedirectCount(trimmed)) {
			unrecognised = true;
		}
		return result;
	});
	// F-3/W-01: an unmodeled cmd write verb anywhere in a command that had a
	// prefix peeled — in the peeled body, behind a single `&`, or in a sibling
	// segment (`if exist x echo hi && copy a ..\o`) — hands the ORIGINAL
	// command back, so the caller's parse gate judges it exactly as at base.
	// PR #4160 round 2, F1: an `if`/`for` head the peel could not read
	// exactly anywhere in the command hands the ORIGINAL command back too.
	if (
		unrecognised ||
		verbTexts.some((text) =>
			cmdCommandPositionVerbs(text).some((verb) =>
				CMD_UNMODELED_WRITE_VERBS.has(verb),
			),
		)
	) {
		return command;
	}
	return peeledSegments.filter(Boolean).join('\n');
}

/**
 * Parse the argument text of a cmd.exe rd/rmdir/del command for the
 * recursion switch and its deletion targets.
 *
 * - Leading `/` with valid switch letters: pure switch token; a quoted span
 *   glued after the letters (`/s"file.txt"`) is the deletion target.
 * - `/` at index > 0 with valid switch letters containing `s`: the command
 *   recurses over the path prefix (`rd zzz/s` → target `zzz`).
 * - Invalid switch text (`a/share/b` → cmd errors "Parameter format not
 *   correct"): nothing is deletable; the token is a plain path operand and
 *   never fires — on POSIX executors it stays an ordinary nested path.
 * - A fully double-quoted token is a path operand, never a switch.
 * - Unquoted cmd delimiter boundaries (see dcHasCmdDeleteSwitch): a
 *   delimiter glued to the switch never hides it (`(rd x /s)` fires).
 *
 * Returns `fires` (the recursion switch is present) and the deletion
 * targets to evaluate when it fires.
 */
export function dcParseWindowsRecursiveDelete(args: string): {
	fires: boolean;
	targets: string[];
} {
	const tokens = dcScanCmdTokens(args);
	// Pass 1: does any token carry a valid recursion switch?
	const fires = dcHasCmdDeleteSwitch(args, 's');
	const targets: string[] = [];
	for (const token of tokens) {
		// The quote-aware slash scan itself classifies a FULLY quoted token
		// as a path operand (no unquoted `/` inside the quotes). A
		// PARTIALLY quoted token ("a b"/s — quoted path glued to a
		// trailing switch) must fall through to the scan: its unquoted
		// slash after the closing quote is switch text.
		let inQuote = false;
		let slashIdx = -1;
		for (let i = 0; i < token.length; i += 1) {
			if (token[i] === '"') {
				inQuote = !inQuote;
				continue;
			}
			if (!inQuote && token[i] === '/') {
				slashIdx = i;
				break;
			}
		}
		if (slashIdx < 0) {
			// A fully quoted token is a path operand (dequoted).
			targets.push(token.replace(/["']/g, ''));
			continue;
		}
		const afterSlash = token.slice(slashIdx + 1);
		const quoteIdx = afterSlash.indexOf('"');
		// Single quotes are literal cmd characters, not switch text: strip
		// them alongside double quotes before cluster validation (executed
		// cmd.exe: rd 'zzz/s' prompts to recurse over zzz).
		const switchText = (
			quoteIdx >= 0 ? afterSlash.slice(0, quoteIdx) : afterSlash
		).replace(/["']/g, '');
		const prefix = token.slice(0, slashIdx).replace(/["']/g, '').trim();
		if (!dcIsSwitchClusterText(switchText)) {
			// Invalid switch text: cmd.exe itself rejects the argument
			// ('Parameter format not correct'), so nothing is deletable
			// through THIS token — but when a recursion switch fired from
			// another token (rmdir /s plugins/oxlint-plugin-effect), the
			// defense-in-depth posture treats the operand's path prefix as
			// the potential deletion root instead of skipping it.
			if (fires && prefix.length > 0) targets.push(prefix);
			continue;
		}
		if (!switchText.replace(/\//g, '').toLowerCase().includes('s')) {
			// Valid non-recursion cluster (../q): cmd deletes nothing
			// recursively through THIS token, but when a recursion switch
			// fired from another token the operand's path prefix is a
			// potential deletion root — harvest it, so rd dist/s ../q
			// verdict-matches rd dist/s ../s.
			if (fires && prefix.length > 0) targets.push(prefix);
			continue;
		}
		// Deletion target carried by this token: the path prefix before the
		// switch (`rd zzz/s` → `zzz`) and/or the quoted span after the
		// switch letters (`del /s"file.txt"` → `file.txt`).
		if (prefix.length > 0) targets.push(prefix);
		if (quoteIdx >= 0) {
			const rest = afterSlash.slice(quoteIdx).replace(/["']/g, '').trim();
			if (rest.length > 0) targets.push(rest);
		}
	}
	return { fires, targets };
}
