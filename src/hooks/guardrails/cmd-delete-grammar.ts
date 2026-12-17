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
 * Extract bounded cmd.exe statement bodies hidden behind common prefixes.
 * Candidates are never verdicts; callers still pass every result through the
 * normal verb-anchored guard arms. Redirect prefixes are retained as candidates
 * and an additional post-redirect body is exposed for destructive matching.
 */
export function dcCmdStatementPrefixBodies(segment: string): string[] {
	const candidates = new Set<string>();
	const push = (value: string | undefined): void => {
		const body = value?.trim();
		if (body) candidates.add(body);
	};
	let current = segment.trim();
	push(current);
	for (let depth = 0; depth < 8; depth += 1) {
		const before = current;
		current = current.replace(/^@\s*/, '');
		if (current !== before) {
			push(current);
			continue;
		}

		const redirect =
			/^(?:(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)\s*(?:"[^"]*"|\S+)\s*)+/s.exec(
				current,
			);
		if (redirect) {
			push(current.slice(redirect[0].length));
			current = current.slice(redirect[0].length).trim();
			push(current);
			continue;
		}

		const ifHead = /^if\s+/i.exec(current);
		if (ifHead) {
			let rest = current.slice(ifHead[0].length).trimStart();
			// cmd.exe spells the /I flag BEFORE `not` (`if /i not exist …`), so
			// strip /i first, then `not` — stripping `not` first leaves the /i
			// ahead and the body unrecognized (PR #4160, C-01).
			rest = rest.replace(/^\/i\s+/i, '').replace(/^not\s+/i, '');
			let condition: RegExpExecArray | null = null;
			for (const pattern of [
				/^(?:exist|errorlevel|defined)\s+\S+\s+/i,
				/^\S+\s*(?:==|EQU|NEQ|LSS|LEQ|GTR|GEQ)\s*\S+\s+/i,
			]) {
				condition = pattern.exec(rest);
				if (condition) break;
			}
			const body = condition ? rest.slice(condition[0].length) : rest;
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
			current = body.trim();
			continue;
		}

		// cmd.exe spells the FOR loop switch before the variable (/d, /r, /l,
		// /f) — peel it too, or the variable sits ahead of the body and the
		// peel stops (PR #4160, U-03).
		const forHead =
			/^for\s+(?:\/[a-z]+\s+)?%[^\s]+\s+in\s*\([^)]*\)\s+do\s+/i.exec(current);
		if (forHead) {
			current = current.slice(forHead[0].length).trim();
			push(current);
			continue;
		}

		const startHead = /^start\s+/i.exec(current);
		if (startHead) {
			push(current.slice(startHead[0].length));
			const startWords = shellLikeCmdWords(current.slice(startHead[0].length));
			let index = 0;
			// Peel no-argument start switches before the quoted title AND after
			// it — cmd.exe accepts both orders, so `start "t" /wait …` keeps
			// /wait ahead of the payload (PR #4160, SP-01/U-01). /d consumes a
			// directory argument.
			const noArgSwitch =
				/^\/(?:b|wait|min|max|low|high|abovenormal|belownormal|separate)$/i;
			for (let pass = 0; pass < 2; pass += 1) {
				for (;;) {
					const w = startWords[index];
					if (w === undefined) break;
					if (noArgSwitch.test(w)) {
						index += 1;
						continue;
					}
					if (/^\/d$/i.test(w)) {
						index += 2; // consume the /d directory argument
						continue;
					}
					break;
				}
				if (pass === 0 && startWords[index]?.startsWith('"')) {
					index += 1; // skip the quoted title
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
	return [...candidates];
}

/** Split a small cmd prefix body without interpreting quoted whitespace. */
function shellLikeCmdWords(input: string): string[] {
	return input.match(/"[^"]*"|\S+/g) ?? [];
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
 * cmd.exe write builtins the POSIX write detector does not model
 * (`detectPosixWrites` is verb-anchored to the POSIX set — cp, mv, tee, …).
 * A peeled body whose leading verb is in this set would parse cleanly as
 * POSIX with zero writes, silently dropping the fail-closed parse gate the
 * unpeeled shape gave — `for %i in (a) do copy a.md b` was BLOCKED at base
 * (bash-parser throws on the for-loop) and ALLOWED after the peel (PR #4160, F-3).
 *
 * Narrowed contract (PR #4160, R2): the fail-closed return only blocks when
 * the unpeeled segment is itself un-parseable by bash-parser — exactly the
 * bare `for … do` / `if …` shapes. A plain simple-command form (e.g. the
 * bare `start "" /b copy a.md b`) parses cleanly, and a `cmd /c` wrapper-led
 * segment never enters this peel at all (the outer gate only matches
 * @/if/for/start-led segments) — both vacuously allow the write. Both are
 * tracked as follow-ups (see the PR's "Considered, not filed" table and the
 * follow-up issue); this docblock does NOT claim the peel covers them.
 */
const CMD_WRITE_ONLY_VERBS = new Set([
	'copy',
	'xcopy',
	'move',
	'del',
	'rd',
	'erase',
	'ren',
	'md',
	'deltree',
]);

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

/** Build the one prefix-peeled string consumed by write detection. */
export function dcCmdWriteAnalysisCommand(command: string): string {
	// These are bash control-flow words, not cmd.exe statement heads. Preserve
	// the complete command before splitting so THEN/FI/DO clauses cannot be
	// separated from the leading `if`/`for` and accidentally cmd-peeled.
	if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(command)) return command;
	const segments = dcCmdAnalysisSegments(command);
	if (
		!segments.some((segment) =>
			/^(?:@|if\s|for\s|start\s)/i.test(segment.trim()),
		)
	) {
		return command;
	}
	return segments
		.map((segment) => {
			const trimmed = segment.trim();
			if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(trimmed)) return trimmed;
			if (/^(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)/.test(trimmed)) return trimmed;
			if (!/^(?:@|if\s|for\s|start\s)/i.test(trimmed)) return trimmed;
			const bodies = dcCmdStatementPrefixBodies(trimmed);
			// Prefer the LAST non-wrapper body — the fully peeled tail — over the
			// first non-wrapper body. `start /b copy a b` enumerates `/b copy a b`
			// (switch-led, still wrapper-adjacent) before `copy a b`; picking the
			// first keeps the /b head and hides the copy (PR #4160, U-02).
			const nonWrapper = bodies.filter(
				(body) => !/^(?:@|if\s|for\s|start\s)/i.test(body),
			);
			const peeledRaw = nonWrapper.at(-1) ?? bodies.at(-1) ?? trimmed;
			// #4160 F-3 composition: a peeled body that itself starts with a
			// cmd /c wrapper is unwrapped before the verb is judged — the verb
			// the write detector must see is the one the wrapper hands down.
			const peeled = stripCmdWrapperHead(peeledRaw);
			// F-3: a peeled cmd write verb the write detector cannot model would
			// parse cleanly and drop the fail-closed parse gate — hand the segment
			// back unpeeled so the caller's parse gate blocks it exactly as at base.
			// Scoped honestly (PR #4160, R2): this only blocks when the unpeeled
			// segment is itself un-parseable (the bare `for … do` / `if …` shapes);
			// a plain simple-command form (e.g. bare `start "" /b copy a.md b`) and
			// every `cmd /c`-wrapper-led segment (never enters this peel) vacuously
			// allow — tracked as follow-up, not closed here.
			const leadingVerb =
				peeled.match(/^\s*(?:[(]{0,2})([^\s("']+)/)?.[1]?.toLowerCase() ?? '';
			if (CMD_WRITE_ONLY_VERBS.has(leadingVerb)) return trimmed;
			return peeled.replace(/\s+else\s+/i, '; ').trim();
		})
		.filter(Boolean)
		.join('\n');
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
