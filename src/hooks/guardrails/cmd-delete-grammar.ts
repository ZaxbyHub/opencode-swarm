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
 * `start` switches that consume the FOLLOWING word as their argument
 * (`start /d DIR`, `/affinity MASK`, `/node N`, `/machine NAME`). Every other
 * switch-shaped word is a no-argument switch. Both slash spellings (`//d` is
 * the Git Bash form, #3145) and the `-` spelling are accepted: skipping a
 * word too many only exposes an additional candidate body, which is the
 * fail-closed direction (PR #4160, F-2).
 */
const START_ARG_SWITCH = /^(?:\/{1,2}|-)(?:d|affinity|node|machine)$/i;
/** `start /dDIR` — the directory glued to the switch. */
const START_GLUED_DIR_SWITCH = /^(?:\/{1,2}|-)d\S+$/i;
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
	const candidates = new Map<string, boolean>();
	let chdir = false;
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
					if (/d$/i.test(w)) chdir = true;
					index += 2;
					continue;
				}
				if (START_GLUED_DIR_SWITCH.test(w) && !START_NO_ARG_SWITCH.test(w)) {
					chdir = true;
					index += 1;
					continue;
				}
				if (START_NO_ARG_SWITCH.test(w)) {
					// `/dsrc` is all letters, so it also lands here: a glued /d
					// directory spelled with letters only still moves the cwd.
					if (/^(?:\/{1,2}|-)d/i.test(w)) chdir = true;
					index += 1;
					continue;
				}
				if (!titleSkipped && w.startsWith('"')) {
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
	return [...candidates].map(([body, chdir]) => ({ body, chdir }));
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

/**
 * Peel one prefix-led segment to its fixed point for write analysis: the
 * last non-wrapper body of each peel round (and a `cmd /c` head it hands
 * down) is peeled again until nothing changes. One peel call stops after
 * eight steps, so taking its last body alone left `@` ×9 or a ninth nested
 * `if` partially peeled (PR #4160, F-1). Every body seen is reported for the
 * unmodeled-verb scan.
 */
function cmdPeelForWriteAnalysis(segment: string): {
	peeled: string;
	bodies: string[];
} {
	const seen: string[] = [];
	let current = segment;
	for (let round = 0; round < 64; round += 1) {
		const bodies = dcCmdStatementPrefixBodies(current);
		seen.push(...bodies);
		// Prefer the LAST non-wrapper body — the fully peeled tail — over the
		// first non-wrapper body. `start /b copy a b` enumerates `/b copy a b`
		// (switch-led, still wrapper-adjacent) before `copy a b`; picking the
		// first keeps the /b head and hides the copy (PR #4160, U-02).
		const nonWrapper = bodies.filter((body) => !CMD_PREFIX_HEAD.test(body));
		const next = stripCmdWrapperHead(
			nonWrapper.at(-1) ?? bodies.at(-1) ?? current,
		);
		seen.push(next);
		if (next === current || !CMD_PREFIX_HEAD.test(next)) {
			return { peeled: next, bodies: seen };
		}
		current = next;
	}
	// Past the bound the body is still prefix-led; report it unpeeled so the
	// caller's parse gate judges the original text (fail-closed direction for
	// the un-parseable if/for shapes).
	return { peeled: segment, bodies: seen };
}

/** Build the one prefix-peeled string consumed by write detection. */
export function dcCmdWriteAnalysisCommand(command: string): string {
	// These are bash control-flow words, not cmd.exe statement heads. Preserve
	// the complete command before splitting so THEN/FI/DO clauses cannot be
	// separated from the leading `if`/`for` and accidentally cmd-peeled.
	if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(command)) return command;
	const segments = dcCmdAnalysisSegments(command);
	if (!segments.some((segment) => CMD_PREFIX_HEAD.test(segment.trim()))) {
		return command;
	}
	const verbTexts: string[] = [];
	const peeledSegments = segments.map((segment) => {
		const trimmed = segment.trim();
		verbTexts.push(trimmed);
		if (/\b(?:then|fi|done|elif|pushd|popd)\b/i.test(trimmed)) return trimmed;
		if (/^(?:\d+)?(?:>>?|<<?|>&\d+|<&\d+)/.test(trimmed)) return trimmed;
		if (!CMD_PREFIX_HEAD.test(trimmed)) return trimmed;
		const { peeled, bodies } = cmdPeelForWriteAnalysis(trimmed);
		verbTexts.push(...bodies.map(stripCmdWrapperHead));
		return peeled.replace(/\s+else\s+/i, '; ').trim();
	});
	// F-3/W-01: an unmodeled cmd write verb anywhere in a command that had a
	// prefix peeled — in the peeled body, behind a single `&`, or in a sibling
	// segment (`if exist x echo hi && copy a ..\o`) — hands the ORIGINAL
	// command back, so the caller's parse gate judges it exactly as at base.
	if (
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
