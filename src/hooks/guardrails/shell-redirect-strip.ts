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
 */

/** A blank between a redirection operator and its target word. */
const BLANK = /[ \t]/;
/** A character that ends an unquoted bash word. */
const WORD_END = /[\s;&|<>()]/;
/** A character after which the next character starts a word. */
const WORD_BREAK = /[\s;&|()]/;

/** Index after a double-quoted span that opens at `i`. */
function dcDoubleQuoteEnd(s: string, i: number): number {
	let k = i + 1;
	while (k < s.length && s[k] !== '"') k += s[k] === '\\' ? 2 : 1;
	return Math.min(k + 1, s.length);
}

/** Index after a single-quoted span that opens at `i`. */
function dcSingleQuoteEnd(s: string, i: number): number {
	const close = s.indexOf("'", i + 1);
	return close < 0 ? s.length : close + 1;
}

/** Index after the bash word that starts at `i` (`i` itself when none). */
function dcWordEnd(s: string, i: number): number {
	let j = i;
	while (j < s.length) {
		const c = s[j] as string;
		if (c === '\\') j += 2;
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
 * `>|`, `>&`, `<`, `<>`, `<&`, `<<`, `<<-`, `<<<`, `&>` and `&>>`. A `>(` or
 * `<(` is a process substitution, not a redirection.
 */
function dcRedirectOperatorEnd(
	s: string,
	i: number,
	atWordStart: boolean,
): number {
	let k = i;
	if (atWordStart) while (k < s.length && /[0-9]/.test(s[k] as string)) k += 1;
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
 * here-document delimiter), replaced by one blank. Quoted spans and escaped
 * characters are copied as they are. One left-to-right pass: linear in the
 * length of `text`.
 */
export function stripBashRedirects(text: string): string {
	let out = '';
	let i = 0;
	let atWordStart = true;
	while (i < text.length) {
		const c = text[i] as string;
		if (c === '\\' || c === "'" || c === '"') {
			const end =
				c === '\\'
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
