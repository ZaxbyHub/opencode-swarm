/**
 * Bash redirections removed from a command text, for the human-only swarm
 * CLI check in tool-before.ts (#4082 follow-up).
 *
 * The check reads the words after `run` with patterns that stop at `&`, `|`
 * and `;`, and take the first word after `run` as the subcommand. A
 * redirection is not a word of the command bash runs, but it sat between
 * those words: `bunx opencode-swarm run 2>&1 acknowledge-spec-drift` read
 * the subcommand as `2`, and `run >/dev/null acknowledge-spec-drift` as
 * nothing, so both ran a human-only command the gate allowed.
 *
 * The check reads this text as one more variant beside the text as written,
 * so a redirection read wrongly here can only add a refusal.
 *
 * A process substitution that is a redirection's target (`> >(cat)`) is
 * removed with it. Its body is a command of its own, which the gate reads
 * separately as a substitution body (dcCollectSegmentOccurrences), so
 * removing it here hides nothing from the check.
 */

/** A blank between a redirection operator and its target word. */
const BLANK = /[ \t]/;
/** A character that ends an unquoted bash word. */
const WORD_END = /[\s;&|<>()]/;
/** A named handle before a redirection operator (`{fd}` of `{fd}>file`). */
const NAMED_HANDLE = /\{[A-Za-z_][A-Za-z0-9_]*\}(?=[<>])/y;
/** A character after which the next character starts a word. */
const WORD_BREAK = /[\s;&|()]/;

/** Index after a double-quoted span that opens at `i`. */
function dcDoubleQuoteEnd(s: string, i: number): number {
	let k = i + 1;
	while (k < s.length && s[k] !== '"') k += s[k] === '\\' ? 2 : 1;
	return Math.min(k + 1, s.length);
}

/** Index after an ANSI-C quoted span (`$'…'`) whose `$` is at `i`. */
function dcAnsiCQuoteEnd(s: string, i: number): number {
	let k = i + 2;
	while (k < s.length && s[k] !== "'") k += s[k] === '\\' ? 2 : 1;
	return Math.min(k + 1, s.length);
}

/**
 * Whether an ANSI-C quoted span (`$'…'`) opens at `i`: a `$` before a `'`
 * that does not end a run of an even number of `$` (`$$` is the shell's
 * process id, so in `$$'x'` the quote is a plain single quote).
 */
function dcAnsiCQuoteAt(s: string, i: number): boolean {
	if (s[i] !== '$' || s[i + 1] !== "'") return false;
	let run = 1;
	while (i - run >= 0 && s[i - run] === '$') run += 1;
	return run % 2 === 1;
}

/**
 * Index after the process substitution (`<(…)` or `>(…)`) that opens at
 * `i`: its parentheses balanced, quotes and escapes inside skipped. The
 * text's end when it never closes.
 */
function dcProcessSubstitutionEnd(s: string, i: number): number {
	let depth = 1;
	let k = i + 2;
	while (k < s.length) {
		const c = s[k] as string;
		if (c === '\\') k += 2;
		else if (dcAnsiCQuoteAt(s, k)) k = dcAnsiCQuoteEnd(s, k);
		else if (c === "'") k = dcSingleQuoteEnd(s, k);
		else if (c === '"') k = dcDoubleQuoteEnd(s, k);
		else {
			if (c === '(') depth += 1;
			else if (c === ')') {
				depth -= 1;
				if (depth === 0) return k + 1;
			}
			k += 1;
		}
	}
	return s.length;
}

/** Index after a single-quoted span that opens at `i`. */
function dcSingleQuoteEnd(s: string, i: number): number {
	const close = s.indexOf("'", i + 1);
	return close < 0 ? s.length : close + 1;
}

/**
 * Index after the bash word that starts at `i` (`i` itself when none). A
 * word that opens with a process substitution ends where it closes.
 */
function dcWordEnd(s: string, i: number): number {
	if ((s[i] === '<' || s[i] === '>') && s[i + 1] === '(') {
		return dcProcessSubstitutionEnd(s, i);
	}
	let j = i;
	while (j < s.length) {
		const c = s[j] as string;
		if (c === '\\') j += 2;
		else if (dcAnsiCQuoteAt(s, j)) j = dcAnsiCQuoteEnd(s, j);
		else if (c === "'") j = dcSingleQuoteEnd(s, j);
		else if (c === '"') j = dcDoubleQuoteEnd(s, j);
		else if (WORD_END.test(c)) break;
		else j += 1;
	}
	return Math.min(j, s.length);
}

/**
 * Index after the redirection operator that starts at `i`, or -1. A handle
 * number before the operator counts only at the start of a word (`2>&1`;
 * the `2` of `a2>f` is part of the word `a2`). The operators are `>`, `>>`,
 * `>|`, `>&`, `<`, `<>`, `<&`, `<<`, `<<-`, `<<<`, `&>` and `&>>`. A named
 * handle (`{fd}>file`, `{fd}<&-`) counts like a number. A `>(` or `<(` is a
 * process substitution, not a redirection.
 */
function dcRedirectOperatorEnd(
	s: string,
	i: number,
	atWordStart: boolean,
): number {
	let k = i;
	if (atWordStart) {
		if (s[k] === '{') {
			NAMED_HANDLE.lastIndex = k;
			const named = NAMED_HANDLE.exec(s);
			if (named === null) return -1;
			k += named[0].length;
		} else {
			while (k < s.length && /[0-9]/.test(s[k] as string)) k += 1;
		}
	}
	const c = s[k];
	if (c === '&' && k === i && s[k + 1] === '>') {
		k += 2;
		if (s[k] === '>') k += 1;
		return k;
	}
	if (c === '>') {
		if (s[k + 1] === '(') return -1;
		k += 1;
		if (s[k] === '>' || s[k] === '|' || s[k] === '&') k += 1;
		return k;
	}
	if (c === '<') {
		if (s[k + 1] === '(') return -1;
		k += 1;
		if (s[k] === '<') {
			k += 1;
			if (s[k] === '<' || s[k] === '-') k += 1;
		} else if (s[k] === '>' || s[k] === '&') {
			k += 1;
		}
		return k;
	}
	return -1;
}

/**
 * `text` with every unquoted bash redirection, and the word it reads (a
 * file, a handle such as the `1` of `2>&1`, a here-string word or a
 * here-document delimiter, or a process substitution), replaced by one
 * blank. Quoted spans (`'…'`, `"…"`, `$'…'`) and escaped characters are
 * copied as they are. One left-to-right pass: linear in the length of
 * `text`.
 */
export function stripBashRedirects(text: string): string {
	let out = '';
	let i = 0;
	let atWordStart = true;
	while (i < text.length) {
		const c = text[i] as string;
		const ansiC = dcAnsiCQuoteAt(text, i);
		if (ansiC || c === '\\' || c === "'" || c === '"') {
			const end = ansiC
				? dcAnsiCQuoteEnd(text, i)
				: c === '\\'
					? Math.min(i + 2, text.length)
					: c === "'"
						? dcSingleQuoteEnd(text, i)
						: dcDoubleQuoteEnd(text, i);
			out += text.slice(i, end);
			i = end;
			atWordStart = false;
			continue;
		}
		const operatorEnd = dcRedirectOperatorEnd(text, i, atWordStart);
		if (operatorEnd > i) {
			let j = operatorEnd;
			while (j < text.length && BLANK.test(text[j] as string)) j += 1;
			i = dcWordEnd(text, j);
			out += ' ';
			atWordStart = true;
			continue;
		}
		out += c;
		i += 1;
		atWordStart = WORD_BREAK.test(c);
	}
	return out;
}
