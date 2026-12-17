/**
 * Destructive Command Protection Subsystem
 *
 * Cross-platform helpers for detecting and blocking destructive shell commands.
 * Extracted from guardrails.ts (FR-002) — pure mechanical extraction, zero
 * behavior change.
 *
 * Provides:
 *   - Command normalization (homoglyph collapsing, escape decoding)
 *   - Shell wrapper unwrapping (cmd /c, powershell -Command, bash -c, sudo, etc.)
 *   - Compound command segmentation (splitting on ;, &&, ||, |)
 *   - Target validation (vars, remote paths, filesystem roots, lstat ancestor walk)
 *   - Junction/symlink creation detection
 *   - Target extraction for Windows cmd.exe and PowerShell destructive commands
 */

import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sanitizeDiagnosticText } from '../../scope/path-identity';
import { CMD_STRIP_PREFIX, PS_STRIP_PREFIX } from '../shell-executor-context';
import {
	BASH_BUILTIN_COMMANDS,
	expandBraceRaw,
	LOGIN_TAIL_WRITE_WORDS,
	longFlagTakesArg,
	neutralizeQuotedHeredocBodies,
	parseRmOptionTokens,
	procSubSpanBodies,
	SUDO_ARG_TAKING_SHORT,
	SUDO_LONG_ARG_TAKING,
	walkGnuTimeOptions,
	walkLauncherOptions,
	walkShellCommandFlags,
} from '../shell-write-detect';
import {
	CMD_IF_CANDIDATE_TOKENS,
	dcCmdStatementPrefixAnalysis,
	dcIsSwitchClusterText,
	dcScanCmdTokens,
	dcSplitCmdSwitchToken,
} from './cmd-delete-grammar';

// ============================================================================
// Destructive-command constants
// ============================================================================

/**
 * Paranoid absolute bound for the string unwrap chain (#3491 W3). The old
 * fixed DC_MAX_UNWRAP_DEPTH=5 stopped SILENTLY with the verb unreached
 * (`sudo`x6 admitted a wrapped `rm -rf`); the loop is now cursor-bounded
 * (every iteration strips at least the wrapper word) with this absolute
 * backstop, whose exceedance FAILS CLOSED through
 * {@link dcUnwrapWrappersBounded}'s additive depthExceeded flag (consulted
 * by the gate and the explain mirror before every no-write early return).
 */
export const DC_UNWRAP_PARANOID_BOUND = 64;

/**
 * Expanded safe-target allowlist for recursive delete operations.
 * These directory names are safe to delete recursively by name alone.
 * NOTE: Subdirectory paths like node_modules/.cache are NOT safe — the
 * check requires the target be exactly one of these bare names.
 */
export const DC_SAFE_TARGETS = new Set([
	'node_modules',
	'dist',
	'build',
	'coverage',
	'.next',
	'.turbo',
	'.cache',
	'.venv',
	'venv',
	'__pycache__',
	'target',
	'out',
	'.parcel-cache',
	'.svelte-kit',
	'.nuxt',
	'.output',
	'.angular',
	'.gradle',
	'vendor',
]);

/**
 * Path prefixes that are unconditionally blocked as destructive targets.
 * These represent filesystem roots and critical system directories.
 */
const DC_BLOCKED_ABSOLUTE_PREFIXES: readonly string[] = [
	// POSIX roots
	'/root',
	'/home',
	'/Users',
	'/etc',
	'/var',
	'/usr',
	'/opt',
	'/bin',
	'/sbin',
	'/lib',
	'/boot',
	'/proc',
	'/sys',
	'/dev',
	'/run',
	'/System',
	'/Library',
	'/Applications',
	// Windows roots (drive letters)
	'C:\\Windows',
	'C:\\Users',
	'C:\\Program Files',
	'C:\\ProgramData',
	'C:/Windows',
	'C:/Users',
	'C:/Program Files',
	'C:/ProgramData',
];

/** Filesystem roots that are always blocked outright */
const DC_FS_ROOTS = new Set(['/', 'C:\\', 'C:/', 'D:\\', 'D:/', 'E:\\', 'E:/']);

/** Path prefixes indicating a remote or network filesystem (best-effort) */
const DC_REMOTE_PREFIXES: readonly string[] = [
	'\\\\', // UNC paths e.g. \\server\share
	'/Volumes/', // macOS external/network volumes
	'/net/', // autofs network paths
	'/nfs/', // explicit NFS mounts
	'/smb/', // Samba mounts
	'/run/user/', // user session mounts
];

// ============================================================================
// Shared shell word machinery (#3491 W2/W4)
// ============================================================================

/**
 * Quote-aware shell word splitter with bash quote-removal (#3491 W4): splits
 * on unquoted whitespace and returns each word's quote-removed text. Single
 * quotes are fully literal; double quotes honor backslash escapes;
 * backslash outside quotes escapes the next character; adjacent quoted and
 * unquoted spans CONCATENATE into one word (`'a'\''b'` is one word, not
 * three — the same-kind quote-concat shape that defeated the old
 * positional-blind payload regex). An unterminated quote extends the current
 * word to the end of the input (the conservative reading).
 */
export function shellSplitWords(input: string): string[] {
	const words: string[] = [];
	let current = '';
	let hasWord = false;
	const pushWord = () => {
		if (hasWord) {
			words.push(current);
			current = '';
			hasWord = false;
		}
	};
	let i = 0;
	while (i < input.length) {
		const ch = input[i];
		if (ch === "'") {
			hasWord = true;
			i += 1;
			while (i < input.length && input[i] !== "'") {
				current += input[i];
				i += 1;
			}
			i += 1; // closing quote (or end of input)
			continue;
		}
		if (ch === '"') {
			hasWord = true;
			i += 1;
			while (i < input.length && input[i] !== '"') {
				if (
					input[i] === '\\' &&
					i + 1 < input.length &&
					'"\\$`'.includes(input[i + 1])
				) {
					current += input[i + 1];
					i += 2;
					continue;
				}
				current += input[i];
				i += 1;
			}
			i += 1;
			continue;
		}
		if (ch === '\\') {
			hasWord = true;
			if (i + 1 < input.length) {
				current += input[i + 1];
				i += 2;
				continue;
			}
			i += 1;
			continue;
		}
		if (/\s/.test(ch)) {
			pushWord();
			i += 1;
			continue;
		}
		current += ch;
		hasWord = true;
		i += 1;
	}
	pushWord();
	return words;
}

/**
 * Offset-aware sibling of {@link shellSplitWords} (#3491 W3): each word
 * carries the index where it starts in the RAW input. The launcher strip
 * must return the RAW TAIL SLICE — not a re-serialized quote-removed word
 * list — because quote removal is lossy for Windows grammar analysis
 * (`C:\target` dequotes to `C:target` in bash, but the destructive arm
 * judges the raw text under the cmd.exe grammar where the backslash form is
 * the real target spelling).
 */
export function shellSplitWordsWithOffsets(
	input: string,
): Array<{ word: string; start: number; raw: string }> {
	const out: Array<{ word: string; start: number; raw: string }> = [];
	let current = '';
	let hasWord = false;
	let wordStart = -1;
	const pushWord = (rawEnd: number) => {
		if (hasWord) {
			out.push({
				word: current,
				start: wordStart,
				raw: input.slice(wordStart, rawEnd),
			});
			current = '';
			hasWord = false;
		}
	};
	let i = 0;
	while (i < input.length) {
		const ch = input[i];
		if (ch === "'") {
			if (!hasWord) wordStart = i;
			hasWord = true;
			i += 1;
			while (i < input.length && input[i] !== "'") {
				current += input[i];
				i += 1;
			}
			i += 1;
			continue;
		}
		if (ch === '"') {
			if (!hasWord) wordStart = i;
			hasWord = true;
			i += 1;
			while (i < input.length && input[i] !== '"') {
				if (
					input[i] === '\\' &&
					i + 1 < input.length &&
					'"\\$`'.includes(input[i + 1])
				) {
					current += input[i + 1];
					i += 2;
					continue;
				}
				current += input[i];
				i += 1;
			}
			i += 1;
			continue;
		}
		if (ch === '\\') {
			if (!hasWord) wordStart = i;
			hasWord = true;
			if (i + 1 < input.length) {
				current += input[i + 1];
				i += 2;
				continue;
			}
			i += 1;
			continue;
		}
		if (/\s/.test(ch)) {
			pushWord(i);
			i += 1;
			continue;
		}
		if (!hasWord) wordStart = i;
		current += ch;
		hasWord = true;
		i += 1;
	}
	pushWord(input.length);
	return out;
}

/**
 * Serialize one word for safe re-emission into a generated shell command:
 * POSIX single-quote serialization (every `'` becomes `'\''`), so a DIR
 * operand containing spaces, `#`, quotes, or any other metacharacter
 * round-trips as the SAME single word the shell originally parsed
 * (#3491 W2).
 */
export function shSingleQuote(word: string): string {
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Serialize a word list back into one safe shell command string. */
function shSerializeWords(words: string[]): string {
	// Words without any shell metacharacter round-trip unquoted; everything
	// else (spaces, quotes, globs, expansions, redirection characters) is
	// single-quoted. Keeping plain words bare preserves the wrapper-verb
	// spellings (`sh -c`, `rm -rf`) for the legacy re-unwrap pass.
	return words
		.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : shSingleQuote(w)))
		.join(' ');
}

// ============================================================================
// Verb-word normalization (#3539 W6)
// ============================================================================

/**
 * PR #3615 feedback PRR-002: decode ONE raw segment token into the word bash
 * actually hands the executable — matching quote pairs removed (single
 * quotes literal-inner, double quotes honoring backslash escapes) and
 * backslash escapes honored outside quotes — so the DC extractor's
 * quote-PRESERVING token feed classifies OPTIONS identically to the
 * detector's quote-removed AST-word feed. The decoded word is for OPTION
 * CLASSIFICATION ONLY: brace handling (braceBorne / expandBraceRaw) stays
 * on the RAW token, whose quote/escape context is what #3569 4.5 review
 * pinned (a QUOTED brace `rm -f 'src/{a,b}'` stays literal because bash
 * quote removal hides the braces from expansion before the braces are
 * ever seen).
 */
export function dcDecodeShellWord(token: string): string {
	let out = '';
	let i = 0;
	while (i < token.length) {
		const ch = token[i];
		if (ch === "'") {
			// Single quotes: everything to the closing quote is literal.
			const end = token.indexOf("'", i + 1);
			if (end === -1) {
				out += token.slice(i + 1);
				break;
			}
			out += token.slice(i + 1, end);
			i = end + 1;
			continue;
		}
		if (ch === '"') {
			// Double quotes: backslash escapes only $ ` " \ newline.
			i += 1;
			while (i < token.length) {
				const c = token[i];
				if (
					c === '\\' &&
					i + 1 < token.length &&
					'$`"\\\n'.includes(token[i + 1])
				) {
					out += token[i + 1];
					i += 2;
					continue;
				}
				if (c === '"') {
					i += 1;
					break;
				}
				out += c;
				i += 1;
			}
			continue;
		}
		if (ch === '\\' && i + 1 < token.length) {
			out += token[i + 1];
			i += 2;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/**
 * Normalize ONE command word to the verb name bash/PowerShell would resolve
 * (#3539 W6 / RC-6): matched-quote removal plus backslash-escape removal for
 * POSIX spellings (`\rm`, `"rm"`, `'\''rm'`-style), and basename extraction
 * ONLY for ABSOLUTE path-qualified spellings — win32 spellings (drive letter
 * or backslash separator, e.g. `C:\Windows\system32\rmdir.exe`,
 * `C:/Windows/system32/rmdir.exe`) case-INSENSITIVE with an optional
 * extension; POSIX forward-slash absolutes (`/bin/rm`) case-SENSITIVE
 * (`/bin/RM` stays unmatched). RELATIVE spellings (`./rm`, `../rm`) are NOT
 * normalized — they name project-local programs, not the system verbs.
 *
 * Order matters: a win32 absolute spelling is detected BEFORE backslash
 * dequoting (a drive-led word's backslashes are path separators, not bash
 * escapes — dequoting first would collapse `C:\Windows` to `C:Windows`).
 */
export function dcNormalizeVerbWord(word: string): string {
	let w = word;
	// Strip up to two matched surrounding quote pairs (`"rm"`, `"'\''rm'"'`).
	for (let i = 0; i < 2; i++) {
		if (
			w.length >= 2 &&
			((w.startsWith("'") && w.endsWith("'")) ||
				(w.startsWith('"') && w.endsWith('"')))
		) {
			w = w.slice(1, -1);
			continue;
		}
		break;
	}
	if (/^([A-Za-z]:[\\/]|\\\\)/.test(w) || w.startsWith('\\')) {
		// Win32 absolute (drive-led, UNC, or backslash-root): separators are
		// literal, comparison case-insensitive, `.exe` optional.
		const base = w.split(/[\\/]/).filter(Boolean).pop() ?? w;
		return base.replace(/\.[Ee][Xx][Ee]$/, '').toLowerCase();
	}
	if (w.startsWith('/')) {
		// POSIX absolute: case-SENSITIVE basename (no extension stripping —
		// `rm.exe` on POSIX is a different file).
		return w.split('/').filter(Boolean).pop() ?? w;
	}
	// Bare or relative: POSIX backslash-escape removal only (`\rm` → `rm`).
	return w.replace(/\\(.)/g, '$1');
}

/**
 * Match a segment's leading verb word against a lowercase verb list
 * (#3539 W6): tolerant of the #3518 P-5 leading paren/whitespace forms, the
 * verb compared through {@link dcNormalizeVerbWord}. Returns the normalized
 * verb and the remainder of the segment (starting after the raw verb word).
 */
export function dcSegmentVerbMatch(
	segment: string,
	verbs: readonly string[],
	caseInsensitive = true,
): { verb: string; rest: string } | null {
	const lead = /^(?:[({\s])*/.exec(segment);
	const start = lead ? lead[0].length : 0;
	const wordMatch = /\S+/.exec(segment.slice(start));
	if (!wordMatch) return null;
	const raw = wordMatch[0];
	if (!raw) return null;
	const verb = dcNormalizeVerbWord(raw);
	let cmp = caseInsensitive ? verb.toLowerCase() : verb;
	if (!cmp) return null;
	if (!verbs.includes(cmp)) {
		// The cmd.exe gate arms historically matched an optional `.exe`
		// suffix (`rmdir(?:\.exe)?`); keep that for BARE spellings — Git Bash
		// resolves `del.exe`/`rm.exe` to the same programs (ground truth:
		// `rm.exe FILE` deletes). The strip also applies to POSIX-absolute
		// basenames (`/bin/rm.exe` → `rm`): dcNormalizeVerbWord strips the
		// extension only for WIN32 absolutes, so this fallback re-adds it
		// for the POSIX spellings — an over-match in the DENY direction,
		// deliberately accepted (comment and code agree per the #3539
		// review).
		const stripped = cmp.replace(/\.[Ee][Xx][Ee]$/, '');
		if (!stripped || !verbs.includes(stripped)) return null;
		cmp = stripped;
	}
	return { verb: cmp, rest: segment.slice(start + raw.length) };
}

// ============================================================================
// Destructive-command functions
// ============================================================================

/**
 * Normalize a command string for pattern matching:
 * 1. Unicode NFKC normalize (collapses homoglyphs)
 * 2. Detect evasion techniques that exist only to defeat scanners
 *
 * When an evasion technique is detected, the decoded form is returned so
 * that pattern matching can still fire on it. Only fails-closed when the
 * evasion wraps a form we cannot safely decode.
 */
export function dcNormalizeCommand(
	cmd: string,
	options?: { keepBackticks?: boolean; keepCaretBlanks?: boolean },
): string {
	// Step 1: NFKC — collapses Unicode fullwidth letters and homoglyphs
	let s = cmd.normalize('NFKC');

	// Step 2: PowerShell backtick escapes — PS uses ` as escape char inside strings.
	// `r`m`d`i`r decodes to rmdir; R`e`m`o`v`e`-`I`t`e`m decodes to Remove-Item.
	// In PS, backtick before ANY character produces that character (e.g. `- is just -).
	// Strip all backtick-char pairs so pattern matching fires on the decoded form.
	// #4065: `keepBackticks` keeps them for the link-creation check, where a
	// POSIX `...` command substitution is the signal itself (stripping turns
	// `ln -s \`echo /etc\` l` into a literal in-cwd target). Only the empty
	// pair is removed, as POSIX does (`l``n` runs `ln`).
	// #4160 S-01: a pair whose FIRST backtick is backslash-escaped is a
	// literal backtick, not an empty-string splice — deleting it truncated
	// `echo \`echo \\`rm -rf X\\`` to a bare `rm`, which then slipped through
	// every destructive arm (the nested substitution body was no longer
	// visible). Skip such pairs, mirroring collapseUnescapedQuotePairs.
	s = options?.keepBackticks
		? collapseUnescapedBacktickPairs(s)
		: s.replace(/`(.)/g, '$1');

	// Step 3: cmd.exe caret escapes — ^r^m^d^i^r decodes to rmdir.
	// Carets outside quoted strings are escape characters; collapse all
	// caret-letter sequences. `/` is included: cmd decodes `^/` to `/`
	// (`rmdir ^/^s zzz` is `rmdir /s zzz` — verified against real cmd.exe),
	// so a caret-escaped recursion switch must normalize like a literal one.
	// `keepCaretBlanks` keeps `^ `: cmd.exe glues an escaped blank into the
	// token around it (`if exist x^ y rd …` tests `x y` and runs the rd), so
	// decoding it to a plain blank moves a token boundary. The collector
	// reads that form too (PR #4160 round 2, Stage B F-A).
	s = options?.keepCaretBlanks
		? s.replace(/\^([a-zA-Z0-9/])/g, '$1')
		: s.replace(/\^([a-zA-Z0-9 /])/g, '$1');

	// Step 4: quote-splicing evasion e.g. r""m""dir or R''e''m''o''v''e''-''I''t''e''m
	// Collapse both doubled double-quotes and doubled single-quotes (PS single-quote splice).
	// #3570: a pair whose FIRST quote is backslash-ESCAPED can never be an
	// empty-string splice — in POSIX shell an odd-length backslash run before
	// a quote means the quote is a literal (escaped) character, so the pair is
	// part of the standard '\'' embed-a-quote idiom (close, escaped quote,
	// reopen). Collapsing such pairs corrupted nested `sh -c` chains: the
	// splice '\'' degraded to '\' and the downstream unwrap truncated the
	// payload to its first word (executed probe: `sh -c 'sh -c "sh -c
	// '\''rm -rf ../../outside'\''"'` normalized to a bare `rm` and admitted
	// through the real gate while real bash executed the full payload). An
	// EVEN-length backslash run (e.g. \\'' — escaped backslash, then a real
	// empty pair) still collapses. This step runs on raw pre-parse text, so
	// the parity rule is the correct state-independent discriminator here.
	s = collapseUnescapedQuotePairs(s, '"');
	s = collapseUnescapedQuotePairs(s, "'");

	return s;
}

/**
 * #4160 S-01: collapse adjacent ` `` `` pairs EXCEPT pairs whose first
 * backtick is preceded by an odd number of consecutive backslashes (an
 * escaped literal backtick — the `\` + backtick + backtick shape).
 * Implemented with an index-walking replacer, mirroring
 * collapseUnescapedQuotePairs above.
 */
function collapseUnescapedBacktickPairs(s: string): string {
	let out = '';
	let i = 0;
	while (i < s.length) {
		if (s[i] === '`' && s[i + 1] === '`') {
			// Count the backslash run immediately before this pair's first backtick.
			let run = 0;
			let j = i - 1;
			while (j >= 0 && s[j] === '\\') {
				run += 1;
				j -= 1;
			}
			if (run % 2 === 1) {
				// Escaped backtick — keep both characters verbatim.
				out += s[i] + s[i + 1];
				i += 2;
				continue;
			}
			// Real empty-string splice — drop the pair.
			i += 2;
			continue;
		}
		out += s[i];
		i += 1;
	}
	return out;
}

/**
 * #3570: collapse adjacent `qq` pairs EXCEPT pairs whose first quote is
 * preceded by an odd number of consecutive backslashes (an escaped literal
 * quote — the `'\''` splice family). Implemented with an index-walking
 * replacer instead of a variable-length lookbehind (engine-portable).
 */
function collapseUnescapedQuotePairs(s: string, quote: string): string {
	let out = '';
	let i = 0;
	while (i < s.length) {
		if (s[i] === quote && s[i + 1] === quote) {
			// Count the backslash run immediately before this pair's first quote.
			let run = 0;
			let j = i - 1;
			while (j >= 0 && s[j] === '\\') {
				run += 1;
				j -= 1;
			}
			if (run % 2 === 1) {
				// Escaped quote — keep both characters verbatim.
				out += s[i] + (s[i + 1] ?? '');
				i += 2;
				continue;
			}
			// Real empty-string splice — drop the pair.
			i += 2;
			continue;
		}
		out += s[i];
		i += 1;
	}
	return out;
}

/**
 * Execution-form launcher / process-modifier inner command (#3474/#3475).
 *
 * Recognized and unwrapped: `command [-p] CMD…` (execution form only),
 * `builtin CMD…`, `exec [-c|-l] [-a NAME] CMD…`, `timeout [OPTIONS]
 * DURATION CMD…` (own options `--foreground`, `--preserve-status`,
 * `-k/--kill-after DUR`, `-s/--signal SIG`, `=`-glued forms, then one
 * DURATION token), and `stdbuf [-i|-o|-e MODE|--input/--output/--error
 * MODE]… [--] CMD…` (both glued and spaced modes). `command -v` / `-V`
 * (standalone or glued) are QUERY forms and return null — they never
 * execute CMD, so unwrapping them would fabricate a write out of a lookup.
 */
function dcStripExecutionLauncher(t: string): string | null {
	// #3485 (PRR-005): hostile oversized input must not cost quadratic strip
	// time — the option loops below scan a bounded prefix (8 KB). Real
	// launcher option regions are far shorter; anything longer degrades to
	// same-as-base non-detection instead of a multi-second stall. The quote-
	// payload arms (-c/encoded/ps) below run on the FULL string (linear).
	const scanCap = 8192;
	const bounded = t.length > scanCap;
	const head = bounded ? t.slice(0, scanCap) : t;
	const tail = bounded ? t.slice(scanCap) : '';
	const withTail = (inner: string | null): string | null => {
		if (inner === null) return null;
		const joined = `${inner}${tail}`.trim();
		return joined || null;
	};

	const cm = /^command\s+(.*)$/is.exec(head);
	if (cm) {
		let rest = cm[1];
		// #3485 (PRR-015): glued `-pp` clusters are legal bash (getopt).
		while (/^-p+\s+/i.test(rest)) rest = rest.replace(/^-p+\s+/i, '');
		if (/^-[pvP]*[vV](?:\s|$)/.test(rest)) return null;
		// `--` ends command's options; the wrapped command follows
		// (impl-review r1 F2: `command -- rmdir ../x` executes rmdir).
		if (/^--\s+/.test(rest)) rest = rest.replace(/^--\s+/, '');
		return withTail(rest.trim() || null);
	}
	const bm = /^builtin\s+(.+)$/is.exec(head);
	if (bm) {
		// #3485 (PRR-015): `builtin CMD` executes CMD only when CMD is a real
		// shell builtin — for anything external (`builtin rm …`) bash errors
		// "not a shell builtin" and runs nothing, so unwrapping would
		// fabricate destructive/write detections of commands that never ran.
		const rest = bm[1].replace(/^--\s+/, '');
		const wrapped = rest.split(/\s+/)[0] ?? '';
		const leaf =
			wrapped
				.split(/[\\/]/)
				.pop()
				?.replace(/\.exe$/i, '')
				.toLowerCase() ?? '';
		if (!BASH_BUILTIN_COMMANDS.has(leaf)) return null;
		return withTail(rest.trim() || null);
	}
	const em = /^exec\s+(.+)$/is.exec(head);
	if (em) {
		let rest = em[1];
		for (;;) {
			if (/^--\s+/.test(rest)) {
				rest = rest.replace(/^--\s+/, '');
				break;
			}
			// #3485 (PRR-015): glued clusters (`-cl`, `-lc`) and attached
			// `-aNAME` execute the wrapped command (bash internal_getopt).
			if (/^-[cl]+\s+/i.test(rest)) {
				rest = rest.replace(/^-[cl]+\s+/i, '');
				continue;
			}
			if (/^-a\S+\s+/i.test(rest)) {
				rest = rest.replace(/^-a\S+\s+/i, '');
				continue;
			}
			if (/^-a\s+\S+\s+/i.test(rest)) {
				rest = rest.replace(/^-a\s+\S+\s+/i, '');
				continue;
			}
			break;
		}
		return withTail(rest.trim() || null);
	}
	const tm = /^timeout\s+(.+)$/is.exec(head);
	if (tm) {
		let rest = tm[1];
		for (;;) {
			let stripped = true;
			if (/^--foreground\s+/i.test(rest))
				rest = rest.replace(/^--foreground\s+/i, '');
			else if (/^--preserve-status\s+/i.test(rest))
				rest = rest.replace(/^--preserve-status\s+/i, '');
			else if (/^--kill-after=\S+\s+/i.test(rest))
				rest = rest.replace(/^--kill-after=\S+\s+/i, '');
			else if (/^--signal=\S+\s+/i.test(rest))
				rest = rest.replace(/^--signal=\S+\s+/i, '');
			else if (/^--verbose\s+/i.test(rest))
				rest = rest.replace(/^--verbose\s+/i, '');
			// #3485 (PRR-015): glued attached-arg shorts (`-sKILL`, `-k5`)
			// execute the wrapped command exactly like the spaced forms.
			else if (/^-[sk]\S+\s+/i.test(rest))
				rest = rest.replace(/^-[sk]\S+\s+/i, '');
			else if (/^-k\s+\S+\s+/i.test(rest))
				rest = rest.replace(/^-k\s+\S+\s+/i, '');
			else if (/^-s\s+\S+\s+/i.test(rest))
				rest = rest.replace(/^-s\s+\S+\s+/i, '');
			else if (/^--kill-after\s+\S+\s+/i.test(rest))
				rest = rest.replace(/^--kill-after\s+\S+\s+/i, '');
			else if (/^--signal\s+\S+\s+/i.test(rest))
				rest = rest.replace(/^--signal\s+\S+\s+/i, '');
			else if (/^-(?:v)\s+/i.test(rest)) rest = rest.replace(/^-(?:v)\s+/i, '');
			// `--` before the DURATION ends timeout's options (`timeout -- 5
			// CMD`); a `--` AFTER the duration is NOT consumed — GNU timeout
			// then fails to exec `--`, so nothing runs (verified).
			else if (/^--\s+/.test(rest)) rest = rest.replace(/^--\s+/, '');
			else stripped = false;
			if (!stripped) break;
		}
		// No /i on the SUFFIX: real GNU timeout rejects uppercase suffixes
		// (`5M` → invalid interval, rc 125, nothing runs — unwrapping
		// fabricated a detection of a command that never ran, PRR-015). The
		// duration itself is strtod grammar and IS case-insensitive where GNU
		// accepts it (probed on real GNU coreutils, EXT-2 M7): `1e3`/`.5`/
		// `+5`/`5e-1` all run the wrapped command (rc 0), and
		// `inf`/`INF`/`infinity` mean "no time limit" and run it (rc 124 —
		// EXT-01). `nan` is rejected (rc 125, nothing runs) and stays
		// unwrapped.
		const dm =
			/^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?)[smhd]?\s+(.+)$/.exec(
				rest,
			);
		return dm ? withTail(dm[1].trim()) : null;
	}
	const sm = /^stdbuf\s+(.+)$/is.exec(head);
	if (sm) {
		let rest = sm[1];
		for (;;) {
			let m = /^-[ioe](?:[= ]?\S+)?(?:\s+|$)/i.exec(rest);
			if (m) {
				rest = rest.slice(m[0].length);
				continue;
			}
			m = /^--(?:input|output|error)(?:[= ]?\S+)?(?:\s+|$)/i.exec(rest);
			if (m) {
				rest = rest.slice(m[0].length);
				continue;
			}
			if (/^--\s+/.test(rest)) {
				rest = rest.replace(/^--\s+/, '');
				break;
			}
			break;
		}
		return withTail(rest.trim() || null);
	}
	return null;
}

/**
 * Strip one layer of a shell wrapper from a command string.
 * Returns the inner command if a wrapper was found, null otherwise.
 *
 * Handles:
 *   - cmd /c "..."  cmd /k "..."
 *   - powershell -Command "..." / -c "..." / -EncodedCommand <b64> / -enc <b64>
 *   - pwsh -Command / -c / -EncodedCommand / -enc
 *   - bash -c "..." / sh -c / zsh -c
 *   - sudo <...> / env VAR=val <...> / time <...> / nohup <...>
 *   - wsl -e ... / wsl -- ... / wsl.exe -e ...
 *   - PowerShell & { ... } script blocks
 *   - PowerShell iex / Invoke-Expression <...>
 *   - call <...> (batch)
 */
export function dcStripOneWrapper(cmd: string): string | null {
	const t = cmd.trim();

	// cmd.exe wrappers: cmd /c "inner" or cmd /k "inner" — case-insensitive
	// (CMD, cmd, Cmd). Switch-tolerant (#3145 PRR-002): `cmd /d /s /c "…"`
	// must unwrap like bare `cmd /c "…"` or switch-form writes slip past
	// every destructive matcher.
	const cmdExeMatch = new RegExp(
		`${CMD_STRIP_PREFIX.source}"?(.*?)"?\\s*$`,
		'is',
	).exec(t);
	if (cmdExeMatch) return cmdExeMatch[1].trim();

	// PowerShell -Command / -c variants — case-insensitive (POWERSHELL,
	// powershell, pwsh, PWSH). Switch-tolerant (#3145): `powershell
	// -NoProfile -Command "…"` must unwrap like the bare form or the
	// destructive matchers never see the payload.
	const psCommandMatch = new RegExp(
		`${PS_STRIP_PREFIX.source}(.+)$`,
		'is',
	).exec(t);
	if (psCommandMatch)
		return psCommandMatch[1].replace(/^["']|["']$/g, '').trim();

	// PowerShell -EncodedCommand / -enc (base64): decode and return
	const psEncMatch =
		/^(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:EncodedCommand|encodedcommand|enc|e)\s+)([A-Za-z0-9+/=]+)\s*$/.exec(
			t,
		);
	if (psEncMatch) {
		try {
			const decoded = Buffer.from(psEncMatch[1], 'base64').toString('utf16le');
			return decoded.trim();
		} catch {
			// Cannot decode — fail closed by returning the original (pattern match will see -EncodedCommand)
			return t;
		}
	}

	// bash/sh/zsh -c "inner" — case-insensitive for consistency with other wrappers.
	// #3475: single-quoted payloads unwrap identically to double-quoted ones
	// (a `'...'`-quoted -c argument used to survive unwrapped, hiding every
	// write inside it).
	// #3491 W4: the payload is the single quote-removed word the `-c` flag
	// selects (sh's argv[2] contract — the FIRST NON-OPTION word: option
	// parsing CONTINUES past -c, `bash -c '-e' 'code'` runs the second word,
	// and `--`/`-` hand the next operand to the command string; the tail
	// letters are MORE OPTIONS, and bash has NO tail-glued payload spelling —
	// `bash -c'code'` is rc=1 invalid option, fix-round-3 ground truth),
	// extracted by the shared tokenizer — a trailing positional (`sh -c
	// 'payload' sh`) and same-kind quote concatenation (`'\''`) used to
	// defeat the anchored regex and hide every write inside the payload.
	// Words after the payload are $0/$1… and are NEVER scanned as commands.
	// #3491 W4 fix-round-2/4/5: `-c` is honored as a CLUSTER member (`sh -xc`,
	// `bash -lc`, `dash -xc`, `bash -ceu`) or after other arg-consuming flags
	// (`bash -eo pipefail -c`, `bash -c -o pipefail 'code'` — o/O take their
	// next word verbatim; c selects the first non-option word) — via the
	// shared walkShellCommandFlags walk, and the head may be path-qualified
	// (`/bin/sh`). The old anchored `-c`-first regex ADMITTED every cluster
	// spelling while real bash executes the payload (final critic,
	// ground-truthed). An 'uncertain' walk (unknown flag, glued argument,
	// ambiguous multi-arg-taking cluster, long flag after short parsing,
	// pending -c with no operand) keeps the RAW text — no wrapper layer
	// hides the spelling from the detector, and detectInterpreterEval fires
	// on the same uncertainty. A 'script' outcome (script-file operand or
	// `--` without a pending -c) is not a payload wrapper and falls through
	// to the remaining unwrap rules.
	const shellHead = /^(\S+)\s+([\s\S]+)$/i.exec(t);
	if (shellHead) {
		const shellBase = basenameAnySepLike(shellHead[1]);
		if (
			shellBase === 'bash' ||
			shellBase === 'sh' ||
			shellBase === 'zsh' ||
			shellBase === 'dash'
		) {
			const walk = walkShellCommandFlags(shellSplitWords(shellHead[2]));
			if (walk.kind === 'payload' && walk.payload.trim() !== '') {
				return walk.payload;
			}
			if (walk.kind === 'uncertain') return t;
		} else if (shellBase === 'fish') {
			// fish does not cluster flags and spells the payload only as the
			// plain `-c` token: keep exactly that historical contract (now
			// with a path-qualified head); any other fish shape falls through.
			const fishWords = shellSplitWords(shellHead[2]);
			if (fishWords[0] === '-c' && fishWords.length > 1) {
				const payload = fishWords[1];
				if (payload !== undefined && payload.trim() !== '') return payload;
			}
		}
	}

	// eval 'inner' / eval "inner" / eval inner — the POSIX builtin executes its
	// argument as a command, so it must be unwrapped like other wrappers or a
	// destructive/write command hidden inside `eval` slips past every matcher
	// (issue #1778 H3). Case-insensitive for obfuscation parity.
	const evalMatch = /^eval\s+(.+)$/is.exec(t);
	if (evalMatch) return evalMatch[1].replace(/^["']|["']$/g, '').trim();

	// sudo / env VAR=val / time / nohup / nice: strip the leading word plus
	// the launcher's OWN option region (#3491 W3 — per-manual grammar from
	// the shared walkLauncherOptions table; the old bare-word regexes left
	// option words in verb position: `sudo -u root rmdir …` analyzed `-u`).
	// Case-insensitive: SUDO, TIME, NOHUP, NICE are valid spellings. Benign
	// query forms (sudo -l/-v/-V, bare-option no-run shapes) return null —
	// no unwrap, nothing executes; deny-on-uncertainty shapes return the
	// potential execution tail so every detector sees it (the gate ALSO
	// denies through dcAnalyzeLauncherUncertainty).
	// #3343: the env strip must consume env's OWN flags before the payload —
	// argument-less flags (-i, --ignore-environment, any short flag), arg-taking
	// flags WITH their separate argument (-u/-U/-C/-S/--split-string + one
	// word), and VAR=VALUE assignments — or `env -u FOO python -c …` unwraps
	// to `-u FOO python -c …`, whose `-u` command word detects no writes, and
	// the gate would evaluate the (worse) unwrapped analysis instead of the
	// primary one (impl-review r3 finding 2).
	const envPrefix =
		/^env(?:\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+|(?:-[i0vVh]*[uUCSaP]|--u(?:n(?:s(?:e(?:t)?)?)?)?|--c(?:h(?:d(?:i(?:r)?)?)?)?|--a(?:r(?:g(?:v(?:0)?)?)?)?|--s(?:p(?:l(?:i(?:t(?:-(?:s(?:t(?:r(?:i(?:n(?:g)?)?)?)?)?)?)?)?)?)?)?|--e(?:n(?:v(?:0(?:-(?:f(?:r(?:o(?:m)?)?)?)?)?)?)?)?)\s+\S+|-\S+|--[A-Za-z][A-Za-z0-9-]*))*\s+(.+)$/is;
	// #3572 N-29: env -S/--split-string RE-PARSES its payload as a command
	// line — consuming `-S <payload>` as flag-args MANGLED the detection
	// command and hid the whole payload family from both arms. Walk env's
	// words (quote-aware), splice the -S payload words in place of the
	// flag, and unwrap to the reconstructed command.
	const envWords = shellSplitWords(t);
	if (
		envWords.length > 0 &&
		basenameAnySepLike(envWords[0] as string) === 'env'
	) {
		let cursor = 1;
		let spliced = false;
		while (cursor < envWords.length) {
			const token = envWords[cursor] as string;
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
				cursor += 1;
				continue;
			}
			// #3572 review (delta): the GLUED `--split-string=VALUE` long form
			// is GNU-getopt-legal and was silently consumed as an env flag.
			const gluedSplit =
				token.startsWith('--split-string=') && token.length > 15
					? token.slice('--split-string='.length)
					: undefined;
			if (
				token === '-S' ||
				token === '--split-string' ||
				gluedSplit !== undefined
			) {
				const payload = gluedSplit ?? envWords[cursor + 1];
				if (payload === undefined) break;
				const splitWords = shellSplitWords(payload);
				if (
					splitWords.some(
						(x) =>
							x === '-S' ||
							x === '--split-string' ||
							x.startsWith('--split-string='),
					)
				) {
					break; // nested split-string: keep the raw text (fail closed)
				}
				if (gluedSplit !== undefined) {
					// The payload is INSIDE the token: splice the serialized
					// words and drop only the flag token itself.
					envWords.splice(cursor, 1, shSerializeWords(splitWords));
				} else {
					// Review Critical: a bare-space join destroyed the
					// `sh -c "script"` quote grouping the shell-wrapper walk
					// depends on — splice the serialized form instead.
					envWords.splice(cursor, 2, shSerializeWords(splitWords));
				}
				spliced = true;
				// Do NOT advance cursor: the spliced payload words are
				// re-examined in place (the payload may itself start with
				// env flags or another wrapper).
				continue;
			}
			if (token.startsWith('--') && token.includes('=') && token.length > 3) {
				cursor += 1;
				continue;
			}
			if (token.startsWith('-') && token !== '-') {
				cursor += 1;
				if (
					/^-[i0vVh]*[uUCSaP]$/i.test(token) &&
					cursor < envWords.length &&
					!/^[A-Za-z_][A-Za-z0-9_]*=/.test(envWords[cursor] as string)
				) {
					cursor += 1;
				}
				continue;
			}
			break;
		}
		if (spliced) {
			const tail = envWords.slice(cursor).join(' ');
			if (tail.trim() !== '') return tail.trim();
		}
	}
	// #3475/#3474: execution-form launcher and process-modifier prefixes.
	// `command -v`/`-V` (standalone or glued into a short cluster) are QUERY
	// forms and are deliberately NOT unwrapped — unwrapping would fabricate a
	// write out of a read-only lookup (plan-critic r2 B3); the same
	// execution-only rule the detector-level canonical walk applies.
	const launcherInner = dcStripExecutionLauncher(t);
	const prefixMatch =
		dcStripLauncherWrapper(t) ??
		envPrefix.exec(t) ??
		(launcherInner !== null && launcherInner !== ''
			? [t, launcherInner]
			: null);
	if (prefixMatch) return prefixMatch[1].trim();

	// WSL cross-OS bridge: wsl -e ... / wsl -- ... / wsl.exe -e ...
	// Case-insensitive: WSL.EXE is commonly written uppercase on Windows.
	// These execute commands in the Linux subsystem — paths like /mnt/c/ map to C:\
	const wslMatch = /^wsl(?:\.exe)?\s+(?:-e|--)\s+(.+)$/is.exec(t);
	if (wslMatch) return wslMatch[1].trim();

	// PowerShell script block: & { ... } or & { ... } ; & { ... }
	const scriptBlockMatch = /^&\s*\{(.+)\}$/s.exec(t);
	if (scriptBlockMatch) return scriptBlockMatch[1].trim();

	// PowerShell Invoke-Expression / iex
	const iexMatch = /^(?:Invoke-Expression|iex)\s+(.+)$/is.exec(t);
	if (iexMatch) return iexMatch[1].replace(/^["'`]|["'`]$/g, '').trim();

	// PowerShell Invoke-Command -ScriptBlock { ... }
	const invokeCommandMatch =
		/^Invoke-Command\s+.*-ScriptBlock\s*\{(.+)\}$/is.exec(t);
	if (invokeCommandMatch) return invokeCommandMatch[1].trim();

	// batch: call <command>
	const callMatch = /^call\s+(.+)$/is.exec(t);
	if (callMatch) return callMatch[1].trim();

	return null;
}

/**
 * Strip one launcher wrapper layer (#3491 W3) through the shared per-manual
 * option table (walkLauncherOptions): sudo(8)/time (bash-keyword vs GNU
 * binary by spelling)/nice/nohup. Returns `[original, inner]` (regex-match
 * shape) when an execution tail exists — on deny-on-uncertainty the tail is
 * the REMAINING words after the unknown option ("every remaining word is a
 * potential execution tail") — and null for benign/query forms (sudo -l/-v/
 * -V alone, option-only no-run shapes, sudo -e whose operands are
 * write-class, not an execution tail).
 */
function dcStripLauncherWrapper(t: string): [string, string] | null {
	// Offset-aware split: the returned tail is the RAW text slice from the
	// first execution-tail word — byte-identical to the legacy regex's `(.+)`
	// capture, so Windows backslash spellings survive to the cmd/PS grammar
	// arms (quote-removed re-serialization would mangle `C:\target`).
	const words = shellSplitWordsWithOffsets(t);
	const first = words[0];
	if (first === undefined) return null;
	const walk = walkLauncherOptions(
		first.word,
		words.slice(1).map((w) => w.word),
		first.raw,
	);
	if (walk === null) return null;
	if (walk.kind === 'inner') {
		// #3572 N-02: GNU `time -o FILE` keeps the segment WHOLE here —
		// unwrapping to the timed tail would drop the launcher context the
		// cd-tracking model uses to resolve relative operands (`cd src &&
		// /usr/bin/time -o ok.txt true` would resolve ok.txt at the workspace
		// ROOT instead of the tracked src/). The timed command is instead
		// surfaced to the destructive arms by {@link dcLauncherTimedTail},
		// which the gate pushes as an extra 'uncertain' occurrence.
		if (walk.timeOutputFile !== undefined) return null;
		const tail = words[1 + walk.innerIndex];
		if (tail === undefined) return null;
		return [t, t.slice(tail.start).trim()];
	}
	if (walk.kind === 'uncertain') {
		const tail = words[1 + walk.tailIndex];
		if (tail === undefined) return null;
		return [t, t.slice(tail.start).trim()];
	}
	return null;
}

/**
 * Count consecutive `sh -c` shell layers in a command chain (#3570) using
 * WORD-RECURSING extraction: every level's payload is the quote-removed
 * word the `-c` flag selects, so same-kind quote concatenation and
 * alternating quote kinds cannot degrade the count across levels the way
 * the iterative text unwrap does. Returns the layer count (the withdrawal
 * decision itself compares the iterative product's token shape, not this
 * walk's payload).
 */
function dcShellChainAnalysis(text: string): {
	layers: number;
} {
	let layers = 0;
	let cur = text.trim();
	for (let hop = 0; hop < 8; hop++) {
		// Tokenize the WHOLE current level first: the head may itself be
		// quoted (`'sh'`) and a raw-span payload always is — matching on the
		// quote-removed word keeps the count faithful at every level.
		const toks = shellSplitWordsWithOffsets(cur);
		if (toks.length === 0) break;
		const headTok = toks[0];
		if (
			!headTok ||
			!['bash', 'sh', 'zsh', 'dash'].includes(basenameAnySepLike(headTok.word))
		) {
			break;
		}
		const walk = walkShellCommandFlags(toks.slice(1).map((t) => t.word));
		if (walk.kind !== 'payload' || walk.payload.trim() === '') break;
		// Map the payload word back to its token (first whose quote-removed
		// word equals the payload — the walk selects the first non-option
		// word, so index order preserves the mapping) and recurse on the
		// WORD: a nested chain rides inside ONE quoted argument, so the next
		// level's `sh -c` head is visible only after quote removal. Re-parse
		// degradation can only UNDERCOUNT layers (degraded text stops looking
		// shell-shaped), which falls through to the unwrap's own verdicts —
		// it can never over-deny.
		const tok = toks.slice(1).find((t) => t.word === walk.payload);
		if (!tok) break;
		layers += 1;
		cur = tok.word;
	}
	return { layers };
}

/** #3570: three or more nested `sh -c` layers is the withdrawal-review
 * threshold — such a chain withdraws fail-closed only when its iterative
 * unwrap product contains NO LITERAL SPACE (the truncation signature);
 * multi-token products keep their normal verdicts (levels 1-2 always
 * do). */
const DC_SH_C_WITHDRAW_LAYERS = 3;
/** Human-readable label for the withdrawal threshold (deny message). */
export const DC_SH_C_WITHDRAW_LAYERS_LABEL = '3';

/**
 * Recursively unwrap all shell wrappers (#3491 W3): cursor-bounded loop (no
 * fixed cap — every iteration consumes at least the wrapper word, so `sudo`x6
 * and `command`x14 reach their verbs) with the paranoid absolute bound
 * {@link DC_UNWRAP_PARANOID_BOUND}, whose exceedance is reported through the
 * additive `depthExceeded` flag the gate and explain consult BEFORE any
 * no-write early return (fail closed). The legacy string signature is kept
 * for every existing caller.
 *
 * #3570 (4.5 r3 narrowing): a chain nesting >= 3 `sh -c` layers withdraws
 * ONLY on the truncation signature — the iterative unwrap's product
 * contains no literal space (`shCWithdrawal: true`; same-kind and
 * 4-level quote structures degrade this way). Multi-token products keep
 * normal verdicts: escaping payloads reach the verb arms and deny naming
 * the real target, and in-scope 3-level writes ADMIT. Levels 1-2 are
 * untouched.
 */
export function dcUnwrapWrappersBounded(
	cmd: string,
	trackCmd = false,
): {
	command: string;
	depthExceeded: boolean;
	shCWithdrawal?: boolean;
	/**
	 * Set when `trackCmd` is: some layer the unwrap read, the innermost
	 * included, is a cmd.exe launcher (`CMD_STRIP_PREFIX`, or one
	 * {@link dcCmdLauncherNormalize} reads), so cmd.exe runs the product.
	 */
	crossedCmd?: boolean;
} {
	const chain = dcShellChainAnalysis(cmd);
	const iterative = dcUnwrapWrappersIterative(cmd, trackCmd);
	if (iterative.boundExceeded) {
		return { command: iterative.command, depthExceeded: true };
	}
	if (
		chain.layers >= DC_SH_C_WITHDRAW_LAYERS &&
		!iterative.command.trim().includes(' ')
	) {
		// 4.5 r2 narrowing (reviewer-proven): withdraw ONLY the truncation
		// signature — the iterative product collapsed to a SINGLE token
		// while a real multi-word payload hides inside the chain. Chains
		// whose iterative product kept their tokens keep normal verdicts:
		// escaping payloads reach the verb arms (deny on the real target)
		// and in-scope 3-level writes ADMIT.
		return { command: cmd.trim(), depthExceeded: true, shCWithdrawal: true };
	}
	return {
		command: iterative.command,
		depthExceeded: false,
		...(trackCmd ? { crossedCmd: iterative.crossedCmd } : {}),
	};
}

/**
 * The legacy iterative unwrap loop (paranoid bound reported, no sh-c logic).
 * With `trackCmd`, every layer it reads is also checked for a cmd.exe
 * launcher, so whether the product runs on cmd.exe comes from the same walk
 * (PR #4160 round 6: a second walk had a fallthrough no input reached).
 */
function dcUnwrapWrappersIterative(
	cmd: string,
	trackCmd = false,
): {
	command: string;
	boundExceeded: boolean;
	crossedCmd: boolean;
} {
	let current = cmd.trim();
	let crossedCmd = false;
	for (let depth = 0; ; depth++) {
		if (depth >= DC_UNWRAP_PARANOID_BOUND) {
			return { command: current, boundExceeded: true, crossedCmd };
		}
		if (
			trackCmd &&
			!crossedCmd &&
			(CMD_STRIP_PREFIX.test(current) ||
				dcCmdLauncherNormalize(current) !== null)
		) {
			crossedCmd = true;
		}
		const inner = dcStripOneWrapper(current);
		if (inner === null || inner === current) break;
		current = inner.trim();
	}
	return { command: current, boundExceeded: false, crossedCmd };
}

/**
 * Legacy string form of {@link dcUnwrapWrappersBounded} (depth flag dropped).
 */
export function dcUnwrapWrappers(cmd: string): string {
	return dcUnwrapWrappersBounded(cmd).command;
}

/**
 * #3572 N-02: when a GNU `time -o FILE` launcher holds a segment, the strip
 * side keeps the segment whole ({@link dcStripLauncherWrapper} returns null —
 * unwrapping would erase the cd-tracking context that resolves the -o target
 * and the timed command's relative operands), so the timed command text is
 * invisible to every verb-anchored destructive arm. This helper surfaces that
 * tail (`time -o ok.txt rm -rf ../out` → `rm -rf ../out`) so the gate can
 * push it as an additional 'uncertain' occurrence — the same role as the
 * procsub span-body push. Returns null when the segment holds no timed tail.
 */
export function dcLauncherTimedTail(segment: string): string | null {
	const words = shellSplitWordsWithOffsets(segment);
	const head = words[0];
	if (head === undefined) return null;
	const walk = walkLauncherOptions(
		head.word,
		words.slice(1).map((w) => w.word),
		head.raw,
	);
	let transparent = segment.trim();
	for (let hop = 0; hop < 8; hop += 1) {
		const headWord = shellSplitWords(transparent)[0];
		if (
			!headWord ||
			!/^(?:env|command|builtin)$/i.test(basenameAnySepLike(headWord))
		)
			break;
		const inner = dcStripOneWrapper(transparent);
		if (inner === null || inner === transparent) break;
		transparent = inner;
	}
	const effectiveWords =
		transparent === segment.trim()
			? words
			: shellSplitWordsWithOffsets(transparent);
	const effectiveWalk =
		transparent === segment.trim()
			? walk
			: walkLauncherOptions(
					effectiveWords[0]?.word ?? '',
					effectiveWords.slice(1).map((w) => w.word),
					effectiveWords[0]?.raw,
				);
	// #4160 U-05 (follow-through): a bare keyword-shaped `time` head whose
	// option region carries a GNU-only spelling (any dash word other than the
	// keyword's alone `-p`) is a GNU-binary invocation, not the bash keyword.
	// The keyword grammar drops those spellings, so the timed tail would never
	// surface and every arm downstream would see only the wrapper. Re-walk with
	// the GNU grammar in that case; it is the same deny-direction choice
	// walkLauncherOptions makes for keyword-suppressed spellings. Only the
	// tail extraction is redone — the outer strip path keeps the keyword
	// grammar exactly as shared.
	const effectiveHeadBase = basenameAnySepLike(effectiveWords[0]?.word ?? '');
	const hasGnuOnlyOption =
		(effectiveHeadBase === 'time' || effectiveHeadBase === 'gtime') &&
		effectiveWords.slice(1).some((w) => {
			const word = w.word;
			return word.startsWith('-') && word !== '-p';
		});
	const effectiveWalkFinal =
		effectiveWalk !== null &&
		effectiveWalk.kind === 'inner' &&
		effectiveWalk.timeOutputFile === undefined &&
		hasGnuOnlyOption
			? walkGnuTimeOptions(effectiveWords.slice(1).map((w) => w.word))
			: effectiveWalk;
	if (
		effectiveWalkFinal !== null &&
		effectiveWalkFinal.kind === 'inner' &&
		effectiveWalkFinal.timeOutputFile !== undefined
	) {
		// U-05 / F-7: the GNU walk sets `timeOutputFile` ONLY for GNU-only
		// spellings (`-o FILE`, `--output[=]`, `-a -o`), which is what makes
		// this tail exist — the keyword grammar never sets it. The tail index
		// always comes from the walk so the tail no longer depends on a
		// hardcoded position (`time -o out.txt -p ln …` silently produced
		// `-p …` as the tail under the old `tailIndex = 3`, which no destructive
		// arm could match). The keyword grammar (`time -p …`) surfaces its
		// tail through the strip path instead, never here.
		const tail = effectiveWords[1 + effectiveWalkFinal.innerIndex];
		if (tail === undefined) return null;
		return transparent.slice(tail.start).trim();
	}
	return null;
}

/**
 * Deny-on-uncertainty report for launcher segments (#3491 W3): any segment
 * whose sudo/time/nice/nohup option region contains an UNKNOWN option with a
 * remaining execution tail, or an interactive `sudo -i`/`-s` with no command
 * word. The gate (destructive arm AND write path) and the explain mirror
 * consult this and deny — the advisory alone was ruled insufficient by the
 * plan critic; the recorded decision is deny-on-uncertainty.
 */
/**
 * #3648 AC7 (D5, #3652 item 2): strip a LEADING opener run — standalone
 * delimiter words (`(`, `((`, `{`) and glued opener prefixes (`(sudo …`) —
 * from a word list, mirroring dcSegmentVerbMatch's leading open-bracket
 * character class and the
 * rm extractor's standalone+glued skip (2810-2821). SEGMENT-START only:
 * `>(cat)` / `2>(wc)` redirect openers never match (a leading `>` fails the
 * character class), and mid-segment parens are untouched. Returns the words
 * (mutated copy) with the openers removed.
 */
function dcStripLeadingOpeners(words: string[]): string[] {
	// FB-001 (#3689 review): the peel must NOT mutate the caller's array.
	// The caller in dcAnalyzeLauncherUncertainty detects whether anything
	// was stripped by comparing the returned words against its own copy —
	// an in-place glued rewrite (`(sudo` → `sudo`) made both sides equal
	// and the strip a silent no-op, admitting `(sudo -i)`/`((sudo -i))`
	// while `( sudo -i )` denied.
	const out = [...words];
	let start = 0;
	while (start < out.length) {
		const w = out[start];
		if (w === undefined) break;
		if (/^[({]+$/.test(w)) {
			start += 1;
			continue;
		}
		const glued = /^([({]+)(.*)$/.exec(w);
		if (glued !== null && glued[2] !== '') {
			out[start] = glued[2] as string;
			break;
		}
		break;
	}
	return out.slice(start);
}

/**
 * FB-001: whether dcStripLeadingOpeners WOULD consume a glued opener
 * (`(sudo …`, `{(sudo …` — a run of standalone openers followed by a
 * glued one) as opposed to only standalone opener tokens. Callers gate the
 * mirrored CLOSER trim on this so the standalone form keeps its closer
 * token (whose option-walk uncertainty carries pinned denies).
 */
function dcGluedOpenerConsumed(words: string[]): boolean {
	let start = 0;
	while (start < words.length) {
		const w = words[start];
		if (w === undefined) return false;
		if (/^[({]+$/.test(w)) {
			start += 1;
			continue;
		}
		const glued = /^([({]+)(.*)$/.exec(w);
		return glued !== null && glued[2] !== '';
	}
	return false;
}

export function dcAnalyzeLauncherUncertainty(command: string): {
	deny: boolean;
	reason: string;
} {
	for (const segment of dcSplitSegments(command)) {
		// #3572 review N-25: the uncertainty channel must see THROUGH the
		// transparent env/command/builtin/exec heads it also strips elsewhere
		// — `env -i sudo -i` skipped the channel while its bare twin denied.
		// Unwrap only those transparent heads (bounded), then walk.
		let seg = segment;
		// #3648 AC7 (D5): a leading `(`/`{` wrapper (standalone or glued)
		// must not hide the launcher head from the uncertainty channel —
		// `( sudo -i sh -c '…' )` denies exactly like its bare twin.
		{
			const segWords = shellSplitWords(seg);
			const strippedWords = dcStripLeadingOpeners(segWords);
			if (
				strippedWords.length !== segWords.length ||
				segWords[0] !== strippedWords[0]
			) {
				// FB-001: a glued CLOSER run (`(sudo -i)` → last token
				// '-i)') would poison the launcher option walk the same way
				// the glued opener poisoned detection — trim trailing
				// subshell/brace closers from the final word. The trim is
				// gated on the GLUED opener form only: in the standalone
				// form the trailing closer is its own token whose option-walk
				// uncertainty carries a pinned deny (`( sudo -i make build )`
				// — the bounds-pinned safe-direction bound), and removing it
				// there flipped that pin to ADMITTED.
				if (dcGluedOpenerConsumed(segWords)) {
					// FB-001 closeout critic (finding #1): the earlier trim
					// reached only the LAST word, so `( (sudo -i) )` (standalone
					// opener wrapping a glued one) cleared the trailing `)` but
					// left the glued `-i)` — regressing a shape that BLOCKED at
					// the intake head to ADMITTED. Drop trailing STANDALONE
					// closer runs first, THEN strip any glued closer on the new
					// last word. Pure closer tokens carry no write semantics, so
					// dropping them only unwraps the subshell/brace group.
					while (
						strippedWords.length > 0 &&
						/^[})\];]+$/.test(strippedWords[strippedWords.length - 1] ?? '')
					) {
						strippedWords.pop();
					}
					const lastIdx = strippedWords.length - 1;
					if (lastIdx >= 0) {
						strippedWords[lastIdx] = (strippedWords[lastIdx] ?? '').replace(
							/[})\];]+$/,
							'',
						);
					}
				}
				seg = strippedWords.join(' ');
			}
		}
		// #3572 review (delta): the hop bound is the shared paranoid unwrap
		// bound — 8 transparent heads were machine-generatable and left
		// `env`×9 + `sudo -i` admitted; beyond this bound the shared
		// dcUnwrapWrappersBounded depthExceeded channel denies anyway.
		for (let hop = 0; hop < DC_UNWRAP_PARANOID_BOUND; hop += 1) {
			const probe = shellSplitWordsWithOffsets(seg);
			const probeHead = probe[0];
			if (probeHead === undefined) break;
			const probeBase = basenameAnySepLike(probeHead.word);
			if (
				probeBase !== 'env' &&
				probeBase !== 'command' &&
				probeBase !== 'builtin' &&
				probeBase !== 'exec'
			) {
				break;
			}
			const inner = dcStripOneWrapper(seg);
			if (inner === null || inner === seg) break;
			seg = inner.trim();
		}
		const words = shellSplitWordsWithOffsets(seg);
		const head = words[0];
		if (head === undefined) continue;
		// #3588 item 2 (Fix 3): a launcher walk whose execution tail HEADS
		// with another launcher is re-walked in a bounded loop — mirroring the
		// detector's hop loop (Fix 2) on the deny channel. `sudo sudo -i`,
		// `sudo FOO=bar sudo -i`, `nice sudo -i` and `nice sudo -z true`
		// previously stopped at the outer 'inner' outcome and never reached
		// the inner deny. Each hop consumes at least the tail head word, so
		// the DC_UNWRAP_PARANOID_BOUND loop is structurally terminating; a
		// NON-launcher tail head stops the re-walk (transparent env/command/
		// builtin/exec heads were already stripped above).
		let hopWords = words;
		let hopHead = head;
		for (let hop = 0; hop < DC_UNWRAP_PARANOID_BOUND; hop += 1) {
			const walk = walkLauncherOptions(
				hopHead.word,
				hopWords.slice(1).map((w) => w.word),
				hopHead.raw,
			);
			if (walk === null) break;
			// #3491 closure F-5(d): `hopHead` is an offset-splitter entry —
			// render its WORD, not the object (the critic's `[object Object]`
			// defect).
			if (walk.kind === 'interactive') {
				return {
					deny: true,
					// #3572 review N-26: the launcher word is untrusted source
					// text — sanitize control characters and bound its length
					// before it reaches the operator-facing denial (and the
					// explain mirror).
					reason: `BLOCKED: launcher "${sanitizeDiagnosticText(hopHead.word, 160)}" opens an interactive shell (-i/-s) that cannot be statically inspected`,
				};
			}
			if (walk.kind === 'uncertain' && walk.tailIndex < hopWords.length - 1) {
				return {
					deny: true,
					// #3572 review N-26: same untrusted-word channel as above.
					reason: `BLOCKED: launcher "${sanitizeDiagnosticText(hopHead.word, 160)}" carries an unrecognized option — every remaining word is a potential execution tail (deny-on-uncertainty)`,
				};
			}
			if (walk.kind !== 'inner') break;
			const tailHead = hopWords[1 + walk.innerIndex];
			if (tailHead === undefined) break;
			const tailBase = basenameAnySepLike(tailHead.word);
			if (
				tailBase !== 'sudo' &&
				tailBase !== 'time' &&
				tailBase !== 'gtime' &&
				tailBase !== 'nice' &&
				tailBase !== 'nohup'
			) {
				break;
			}
			hopWords = hopWords.slice(1 + walk.innerIndex);
			hopHead = hopWords[0] ?? tailHead;
		}
	}
	return { deny: false, reason: '' };
}

// ============================================================================
// Child-scoped chdir wrapper transform (#3491 W2)
// ============================================================================

/** Rewrite/nesting bound for the chdir transform (mirrors DC_MAX_UNWRAP_DEPTH). */
const DC_CHDIR_REWRITE_MAX_DEPTH = 5;

/**
 * File-target redirect operator WORDS (fd-prefixed N>/N>>, clobber >|,
 * stdout+stderr &>/&>>, read-write <>, plain >/>>) as the wrapper-rewrite
 * redirect hoist recognizes them.
 */
const DC_FILE_REDIRECT_OP = /^(?:\d*(?:>|>>|>\|)|<>|&>|&>>)$/;

/** Payload text GNU env -S would expand or unescape at run time. */
const DC_ENV_SPLIT_DYNAMIC = /[$`\\]/;

/**
 * #3616 D5: env flags that provably cannot change the working directory or
 * re-split the command line — the ONLY flags the launcher peel in
 * matchChdirWrapperSegment may step over (`-u`/`--unset` consume one word).
 * Everything else (`-C`, `-S`, `--chdir`, `--split-string`, clusters, BSD
 * `-P`, unknown flags) keeps `env` as the chdir-wrapper head.
 */
const ENV_PEELABLE_FLAGS = new Set([
	// No lone `-` here: it is env's -i alias, and the walk in
	// matchEnvChdir consumes it (keeping env as the head so the command
	// after it is re-emitted for judgment).
	'--',
	'-i',
	'--ignore-environment',
	'-0',
	'--null',
	'-v',
	'--debug',
	'-u',
	'--unset',
]);

/** env short flags whose argument may ride INSIDE the token (`-Cdir`). */
const ENV_SHORT_ARG_CHARS = new Set(['u', 'U', 'C', 'S', 'a', 'P']);

/**
 * A chdir-bearing wrapper segment match (#3491 W2): `env [-flags] -C DIR
 * cmd…` (including the GNU `-S`/`--split-string` form whose split argv
 * carries a `-C`) or `sudo [-D DIR | --chdir DIR | --chdir=DIR] cmd…`.
 *
 * - `static`: DIR is a literal, serializable directory; `innerWords` are the
 *   quote-removed words of the wrapped command.
 * - `uncertain`: DIR is expansion-bearing or dynamic ($VAR, ${…}, ~,
 *   backticks, $(…), globs, %VAR%) — NEVER serialized; the caller withdraws.
 * - `failClosed`: DIR is empty or contains NUL, or the wrapper shape is too
 *   ambiguous to model — the caller fails closed.
 * - null: not a chdir-bearing wrapper segment (legacy unwrap path).
 */
type DcChdirMatch =
	| {
			kind: 'static';
			dir: string;
			innerWords: string[];
			/**
			 * #3572 delta: the pre-serialized inner subshell text when the
			 * first inner word must keep a NON-PLAIN spelling (the nested
			 * GNU `time` word is emitted quoted so the re-detection selects
			 * the binary grammar instead of the bash keyword) — shSerializeWords
			 * would double-escape it.
			 */
			chdirInnerText?: string;
	  }
	| { kind: 'uncertain'; innerWords: string[] }
	| { kind: 'failClosed' }
	| null;

/** Word starts with `~` or holds any expansion/glob construct. */
function dcIsDynamicChdirOperand(dir: string): boolean {
	if (dir.startsWith('~')) return true;
	if (/[$`]/.test(dir)) return true;
	if (/[*?[\]]/.test(dir)) return true;
	if (/%[^%\s]+%/.test(dir)) return true;
	return false;
}

/** Basename of a possibly path-qualified, possibly .exe-suffixed spelling. */
function basenameAnySepLike(word: string): string {
	const base = word.split(/[\\/]/).pop() ?? word;
	return base.replace(/\.exe$/i, '').toLowerCase();
}

/**
 * Match one chdir-bearing env/sudo wrapper segment. The env walk mirrors the
 * envPrefix/envFlag grammar: VAR=VALUE assignments, argument-less flags,
 * arg-taking flags with their separate argument, attached `-C<dir>` /
 * `--chdir=<dir>` spellings, and the `-S`/`--split-string` payload whose
 * GNU-split argv is scanned for the chdir. The sudo walk models ONLY the
 * -D/--chdir chdir options — any other dash option bails to null (its arity
 * table is the W3 launcher workstream).
 */
function matchChdirWrapperSegment(segment: string): DcChdirMatch {
	const trimmed = segment.trim();
	if (trimmed === '') return null;
	let words = shellSplitWords(trimmed);
	if (words.length === 0) return null;
	// #3648 AC7 (D5): tolerate a leading `(`/`{` wrapper (standalone or
	// glued) so `( sudo -i sh -c 'cd src && rm -rf x' )` reaches the login
	// withdrawal exactly like the bare form.
	words = dcStripLeadingOpeners(words);
	if (words.length === 0) return null;
	// #3567 review P-F3: an unquoted $(...) command substitution SPLITS into
	// fragments (the quote-removal tokenizer is not a shell grammar), so the
	// wrapper walk would consume `$(git` as a literal DIR and serialize a
	// mangled rewrite the parser then rejects. Fail closed instead — the
	// operand is dynamic and the existing uncertain channel is stricter.
	// Reviewer revision: fail closed ONLY for a mangled `$(`-headed word in
	// the FLAG REGION (before the first plain word) — a substitution in the
	// WRAPPED COMMAND's own arguments (`env -C src echo $(date) > out`) is
	// ordinary shell and must keep flowing (the hoisted redirect resolves it).
	let head = basenameAnySepLike(words[0]);
	// #3616 D5 (item 5): a launcher prefix (time/nice/nohup — and env, whose
	// own flags/assignments are peeled with the same grammar as the env walk)
	// hides the chdir-bearing head from the rewrite. Peel one launcher word
	// at a time and RETRY: `time sudo -D /etc tee …` must reach
	// matchSudoChdir exactly like its plain twin. A `bash -c "sudo -D …"`
	// payload reaches this function as the unquoted inner text (the
	// preprocessing splices the payload as a parenthesized subshell), so the
	// same retry covers it. Bounded: each peel consumes at least one word.
	const peeledHead = dcPeelLauncherWords(words, true);
	if (peeledHead === null) return null;
	head = peeledHead;
	if (head !== 'env' && head !== 'sudo') return null;
	// Flag-region scan runs ONLY for wrapper heads — the nested re-walk of a
	// rewritten payload must never see this check (a $() argument there is
	// ordinary shell).
	const firstPlainWord = (() => {
		for (let idx = 1; idx < words.length; idx += 1) {
			const w = words[idx] as string;
			if (w.startsWith('-')) continue;
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
			if (w.startsWith('$(') || w.startsWith('`')) continue;
			return idx;
		}
		return words.length;
	})();
	// Backticks mangle the same way $() fragments do (the tokenizer consumes
	// the backtick as a quote char), so a backtick-headed flag-region word
	// fails closed alongside the $() case (final-critic round).
	if (
		words
			.slice(1, firstPlainWord)
			.some((w) => w.startsWith('$(') || w.startsWith('`'))
	) {
		return { kind: 'failClosed' };
	}
	if (head === 'env') return matchEnvChdir(words);
	return matchSudoChdir(words);
}

/**
 * #3616 (final-critic round 3 (a)): peel leading launcher words — time/
 * nice/nohup (their flags; nice -n consumes one word) and env (assignments
 * plus the provably chdir-free flag whitelist) — MUTATING `words` down to
 * the first non-launcher head. Returns the new head's basename, or null
 * when the peel consumed everything. `stopAtEnvFlags` keeps the historical
 * matchChdirWrapperSegment behavior of STOPPING with env as the head on a
 * non-peelable env flag (env is then the chdir wrapper and must be judged);
 * when false (the shell-payload site) the env flag region is simply stepped
 * over because the SHELL, not env, is what we are looking for.
 */
function dcPeelLauncherWords(
	words: string[],
	stopAtEnvFlags: boolean,
): string | null {
	for (;;) {
		const head = basenameAnySepLike(words[0] ?? '');
		if (
			head === 'time' ||
			// FB-019 (closeout round 2): gtime (Homebrew GNU time) must peel
			// as a launcher head like `time` — otherwise `gtime sudo -D /etc
			// tee src/x` stops the peel at gtime and the chdir/authority
			// backstop never reaches the wrapped write (the `time` twin
			// BLOCKS with AUTHORITY_ROOT_ESCAPE).
			head === 'gtime' ||
			head === 'nice' ||
			head === 'nohup' ||
			head === 'env' ||
			head === 'exec' ||
			head === 'command' ||
			head === 'builtin' ||
			head === 'timeout' ||
			head === 'stdbuf'
		) {
			let next = 1;
			if (head !== 'env') {
				// #3616 feedback round (PR #3651 review F-03/F-04): the option
				// region must consume EXACTLY what the real launchers consume —
				// GNU time's arg-taking -o FILE / -f FMT / --output / --format
				// (a skipped VALUE word left it as the launcher head and the
				// wrapped sudo -D / env -C chdir was lost), nice's -n N /
				// --adjustment N / --adjustment=N (real coreutils accepts the
				// --adj abbreviation too), timeout's option region + DURATION
				// positional, stdbuf's -i/-o/-e MODE (glued or separate), and
				// the argless exec/command/builtin transparent prefixes
				// (dcStripExecutionLauncher vocabulary — the legacy unwrap
				// strips these, so the peel must reach the same head).
				let sawTimeoutOptions = false;
				while (next < words.length) {
					const w = words[next] as string;
					if (!w.startsWith('-')) {
						// timeout's DURATION is its first positional argument
						// (C3: float/scientific/inf forms per GNU timeout and
						// dcStripExecutionLauncher's duration grammar).
						if (head === 'timeout' && /^[0-9]*\.?[0-9]+[a-z]?$/i.test(w)) {
							next += 1;
							continue;
						}
						break;
					}
					if (w === '--') {
						// C3: `timeout -- 5 cmd` — `--` ends OPTIONS, not the
						// duration; keep scanning so the DURATION positional
						// is consumed.
						if (head === 'timeout') {
							next += 1;
							continue;
						}
						next += 1;
						break;
					}
					if (head === 'timeout') sawTimeoutOptions = true;
					if (w.startsWith('--')) {
						const eq = w.indexOf('=');
						const headW = eq === -1 ? w : w.slice(0, eq);
						const takesValue =
							((head === 'time' || head === 'gtime') &&
								(headW === '--output' || headW === '--format')) ||
							(head === 'nice' && headW === '--adjustment') ||
							(head === 'timeout' &&
								(headW === '--kill-after' || headW === '--signal')) ||
							(head === 'stdbuf' &&
								(headW === '--input' ||
									headW === '--output' ||
									headW === '--error'));
						if (takesValue && eq === -1) next += 2;
						else next += 1;
						continue;
					}
					// Short options: arg-taking members consume the NEXT word;
					// glued attached values (`-oFILE`, `-oL`, `-n5`, `-k5`) and
					// plain numeric nice adjustments consume only the token.
					const c = w[1];
					if (
						(head === 'time' || head === 'gtime') &&
						(c === 'o' || c === 'f') &&
						w.length === 2
					)
						next += 2;
					else if (head === 'nice' && c === 'n' && w.length === 2) next += 2;
					else if (
						head === 'timeout' &&
						(c === 'k' || c === 's') &&
						w.length === 2
					)
						next += 2;
					else if (head === 'stdbuf' && c !== undefined && 'ioe'.includes(c))
						next += w.length === 2 ? 2 : 1;
					else if (head === 'exec' && c === 'a' && w.length === 2) next += 2;
					else next += 1;
				}
				// C3: timeout with ONLY options and no DURATION yet — the
				// duration follows the option region (also after `--`).
				if (
					head === 'timeout' &&
					sawTimeoutOptions &&
					next < words.length &&
					!(words[next] as string).startsWith('-') &&
					/^[0-9]*\.?[0-9]+[a-z]?$/i.test(words[next] as string)
				) {
					next += 1;
				}
			} else {
				while (next < words.length) {
					const w = words[next] as string;
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
						next += 1;
						continue;
					}
					if (!w.startsWith('-')) break;
					if (
						ENV_PEELABLE_FLAGS.has(w) ||
						w.startsWith('--unset=') ||
						/^-[uU][A-Za-z_]/.test(w) ||
						// C3: argless clusters (-i0v) and glued -u inside a
						// cluster (-iuHOME: -u is last -> next word is its
						// argument; -uHOME glued swallows the tail).
						/^-[i0vV]+$/.test(w) ||
						/^-[i0vV]*[uU][A-Za-z_]/.test(w)
					) {
						next += 1;
						if (w === '-u' || w === '--unset') next += 1;
						else if (/[uU]$/.test(w)) next += 1;
						continue;
					}
					if (stopAtEnvFlags) return head; // env stays the head
					break;
				}
			}
			if (next >= words.length) return null;
			words.splice(0, next);
			continue;
		}
		// #3616 (review r15 finding 2): at the SHELL-PAYLOAD site only
		// (stopAtEnvFlags false — the chdir matcher keeps routing sudo to
		// matchSudoChdir), a non-chdir sudo prefix is transparent: peel
		// sudo's own option region so `sudo sh -c "sudo -i tee x"` reaches
		// the shell head. Reached only when the chdir matcher already
		// returned null, so a -D/-i sudo never lands here.
		if (head === 'sudo' && !stopAtEnvFlags) {
			const w = walkLauncherOptions(words[0] ?? '', words.slice(1));
			if (w !== null && w.kind === 'inner') {
				words.splice(0, 1 + w.innerIndex);
				continue;
			}
			return null;
		}
		return head;
	}
}

function matchEnvChdir(words: string[]): DcChdirMatch {
	let cursor = 1;
	let dir: string | undefined;
	// Set when the walk consumed a lone `-` (the -i alias) — see the
	// no-chdir exit for why the command must then be re-emitted.
	let dashAliasConsumed = false;
	// GNU/BSD env: a lone `-` is the obsolete spelling of `-i` (an option,
	// not the command word — executed ground truth: `env -S '-' CMD` runs
	// CMD with the environment cleared). Translate it when re-emitting
	// option words so downstream peels only ever see canonical flags.
	const dashAlias = (w: string): string => (w === '-' ? '-i' : w);
	// #3616 F1 (final-critic round 2): GNU env (and BSD -S) splits the
	// -S/--split-string payload into argv and processes those words as its
	// own arguments in place of the option — for EVERY spelling (exact
	// separate/glued, unambiguous abbreviation, cluster-last, glued cluster
	// `-SPAYLOAD`). Each spelling recurses through this one path; a nested
	// split spelling inside a payload fails closed. A chdir captured BEFORE
	// the split option carries into the payload walk. When no chdir is found
	// the split is an argv SPLICE (env's getopt stops at the first
	// non-option word, so words after a payload command are that command's
	// arguments):
	// - with NOTHING after the split option, the canonical single-argument
	//   form `env -S 'P'` is exact for any payload — the write detector's own
	//   env arm splits it as literal argv (a payload `>` stays a literal
	//   argument, exactly as env passes it) and refuses dynamic payload
	//   words — so a non-canonical spelling is rewritten to it;
	// - with words AFTER it, a literal payload is spliced into the plain form
	//   `env PRE… PAYLOAD-WORDS… POST…` — `env -S '' CMD…` IS `env CMD…`, and
	//   `env -S sh -c SCRIPT` IS `env sh -c SCRIPT` — so the ordinary env
	//   walk judges the command; a payload env would EXPAND or unescape at
	//   run time (`$`, backtick, backslash), or one carrying a literal
	//   redirect-operator word, cannot be spliced faithfully and fails
	//   closed.
	// Words before the split option (assignments, flags) are preserved in
	// every rewrite so text-level scans still see them.
	const recurseSplit = (
		payload: string,
		restIndex: number,
		canonical: boolean,
	): DcChdirMatch => {
		// #3616 feedback round (PR #3651 review F-06): GNU env splits `\_`
		// as a word separator in -S payloads (executed ground truth:
		// `rm\_-rf\_../v` runs `rm -rf ../v`). Translate UNQUOTED `\_` to a
		// space before the generic shell split; quoted `\_` stays literal.
		let translated = '';
		let q: string | null = null;
		for (let i = 0; i < payload.length; i++) {
			const ch = payload[i];
			if (q !== null) {
				translated += ch;
				if (ch === q) q = null;
				continue;
			}
			if (ch === '"' || ch === "'") {
				q = ch;
				translated += ch;
				continue;
			}
			if (ch === '\\' && payload[i + 1] === '_') {
				translated += ' ';
				i += 1;
				continue;
			}
			translated += ch;
		}
		const splitWords = shellSplitWords(translated);
		// F-06 (PR #3651 critic round 12): the `\_` translation changes the
		// payload — the splice re-emission cannot faithfully represent it,
		// so fail closed instead of judging a translated command.
		if (translated !== payload) return { kind: 'failClosed' };
		// Only env's own option region (before the command word) can carry
		// a nested split spelling; the wrapped command's flags are its own.
		for (const w of splitWords) {
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
			if (!w.startsWith('-') || w === '-') break;
			if (w === '--') break;
			if (w.startsWith('--s') || /^-[A-Za-z0-9]*S/.test(w)) {
				return { kind: 'failClosed' };
			}
		}
		// #3616 feedback round (PR #3651 review F-05): a payload carrying its
		// own chdir-bearing wrapper (sudo -D/-i/--login/--chdir or env
		// -C/--chdir) moves the landing the argv splice cannot model — the
		// spliced words would be judged at the ambient cwd. Fail closed.
		const payloadHasChdirWrapper = (): boolean => {
			for (let x = 0; x < splitWords.length; x++) {
				const sw = splitWords[x] ?? '';
				const base = sw.replace(/^.*[/\\]/, '');
				if (base !== 'sudo' && base !== 'env') continue;
				for (let y = x + 1; y < splitWords.length; y++) {
					const t = splitWords[y] ?? '';
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
					if (!t.startsWith('-') || t === '-') break;
					if (t === '--') break;
					if (base === 'sudo') {
						if (
							t === '-D' ||
							t.startsWith('-D') ||
							t === '-i' ||
							t.startsWith('-i') ||
							t === '--login' ||
							t === '--chdir' ||
							t.startsWith('--chdir=')
						)
							return true;
					} else if (
						t === '-C' ||
						t.startsWith('-C') ||
						t === '--chdir' ||
						t.startsWith('--chdir=')
					)
						return true;
				}
			}
			return false;
		};
		if (payloadHasChdirWrapper()) return { kind: 'failClosed' };
		const after = words.slice(restIndex);
		const pre = words.slice(1, cursor);
		const carried = dir !== undefined ? ['-C', dir] : [];
		const inner = matchEnvChdir(['env', ...carried, ...splitWords, ...after]);
		if (inner !== null) return inner;
		if (after.length === 0) {
			// Nothing follows the split option: the canonical single-argument
			// form is exact for any payload (the detector arm splits it as
			// literal argv and refuses dynamic words).
			if (canonical || splitWords.length === 0) return null;
			return {
				kind: 'static',
				dir: '.',
				innerWords: ['env', ...pre.map(dashAlias), '-S', payload],
			};
		}
		// Words follow the split option: argv splice. A payload env would
		// expand/unescape, or one carrying a literal redirect-operator word
		// (which the redirect hoist could not tell from a real redirect),
		// cannot be represented — fail closed.
		if (
			DC_ENV_SPLIT_DYNAMIC.test(payload) ||
			splitWords.some((w) => DC_FILE_REDIRECT_OP.test(w))
		) {
			return { kind: 'failClosed' };
		}
		// Let this same walk find where the command starts (a forced `-C .`
		// makes it return the command words, or null when nothing runs), and
		// emit `env ASSIGNMENTS… COMMAND…`: env's own option words — `-`
		// (the `-i` alias), `--`, `-u NAME`, … — are consumed here and never
		// re-emitted, so no downstream wrapper peel has to step over them.
		// Assignments are kept so text-level scans still see them.
		const merged = [...splitWords, ...after];
		const forced = matchEnvChdir(['env', '-C', '.', ...merged]);
		if (forced === null) return null; // nothing runs
		if (forced.kind !== 'static' || forced.dir !== '.') return forced;
		const command = forced.innerWords;
		const optionRegion = merged.slice(0, merged.length - command.length);
		if (
			command.length > merged.length ||
			command.some((w, i) => w !== merged[optionRegion.length + i])
		) {
			return { kind: 'failClosed' };
		}
		return {
			kind: 'static',
			dir: '.',
			innerWords: [
				'env',
				...[...pre, ...optionRegion].filter((w) =>
					/^[A-Za-z_][A-Za-z0-9_]*=/.test(w),
				),
				...command,
			],
		};
	};
	while (cursor < words.length) {
		const token = words[cursor];
		if (token === undefined) break;
		if (token === '-') {
			// The -i alias (see dashAlias): an option, never the command.
			dashAliasConsumed = true;
			cursor += 1;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			cursor += 1;
			continue;
		}
		if (token.startsWith('--')) {
			if (token === '--chdir') {
				const arg = words[cursor + 1];
				if (arg === undefined) return { kind: 'failClosed' };
				dir = arg;
				cursor += 2;
				continue;
			}
			const glued = /^--chdir=(.*)$/.exec(token);
			if (glued) {
				dir = glued[1];
				cursor += 1;
				continue;
			}
			if (token === '--split-string') {
				const arg = words[cursor + 1];
				if (arg === undefined) return { kind: 'failClosed' };
				return recurseSplit(arg, cursor + 2, false);
			}
			// Other long flags: arg-taking when unambiguously abbreviating one
			// (mirrors envFlagConsumesNextWord); otherwise argument-less.
			const argTaking = [
				'--unset',
				'--chdir',
				'--split-string',
				'--argv0',
				'--env0-from',
			];
			// #3567 review P-R1: GNU env resolves abbreviations (`--c`,
			// `--ch`, `--chd`…) and accepts a GLUED value (`--ch=DIR`); the
			// old walk consumed both shapes without capturing the directory,
			// so `env --ch src cmd` chdir'd outside the model.
			const eq = token.indexOf('=');
			if (eq > 2) {
				const abbrev = `--${token.slice(2, eq)}`;
				const gluedMatch = argTaking.filter((flag) => flag.startsWith(abbrev));
				if (
					abbrev.length >= 3 &&
					gluedMatch.length === 1 &&
					gluedMatch[0] === '--chdir'
				) {
					dir = token.slice(eq + 1);
					cursor += 1;
					continue;
				}
				if (
					abbrev.length >= 3 &&
					gluedMatch.length === 1 &&
					gluedMatch[0] === '--split-string'
				) {
					// `--split-string=P` and abbreviations `--split=P`/`--spl=P`.
					return recurseSplit(token.slice(eq + 1), cursor + 1, false);
				}
				if (abbrev.length >= 3 && gluedMatch.length === 1) {
					cursor += 1;
					continue;
				}
			}
			const unambiguous = argTaking.filter((flag) => flag.startsWith(token));
			if (token.length >= 3 && unambiguous.length === 1) {
				if (unambiguous[0] === '--chdir') {
					const arg = words[cursor + 1];
					if (arg === undefined) return { kind: 'failClosed' };
					dir = arg;
				}
				if (unambiguous[0] === '--split-string') {
					// Separate-argument abbreviation `--split P` / `--s P`.
					const arg = words[cursor + 1];
					if (arg === undefined) return { kind: 'failClosed' };
					return recurseSplit(arg, cursor + 2, false);
				}
				cursor += 2;
				continue;
			}
			cursor += 1;
			continue;
		}
		if (token.startsWith('-') && token !== '-') {
			if (token === '-C') {
				const arg = words[cursor + 1];
				if (arg === undefined) return { kind: 'failClosed' };
				dir = arg;
				cursor += 2;
				continue;
			}
			const glued = /^-C(.+)$/.exec(token);
			if (glued) {
				dir = glued[1];
				cursor += 1;
				continue;
			}
			const chars = token.slice(1).split('');
			const firstArgIndex = chars.findIndex((c) => ENV_SHORT_ARG_CHARS.has(c));
			if (
				firstArgIndex !== -1 &&
				chars.slice(0, firstArgIndex).every((c) => 'i0vVh'.includes(c))
			) {
				// Cluster whose FIRST arg-taking member either is last (its
				// argument is the NEXT word) or swallows the token's tail.
				if (firstArgIndex === chars.length - 1) {
					const arg = words[cursor + 1];
					if (arg === undefined) return { kind: 'failClosed' };
					if (chars[firstArgIndex] === 'S') {
						return recurseSplit(arg, cursor + 2, token === '-S');
					}
					if (chars[firstArgIndex] === 'C') dir = arg;
					cursor += 2;
					continue;
				}
				if (chars[firstArgIndex] === 'S') {
					// Glued cluster payload: `-SPAYLOAD` / `-iSPAYLOAD`.
					return recurseSplit(
						chars.slice(firstArgIndex + 1).join(''),
						cursor + 1,
						false,
					);
				}
				if (chars[firstArgIndex] === 'C') {
					dir = chars.slice(firstArgIndex + 1).join('');
				}
				cursor += 1;
				continue;
			}
			cursor += 1;
			continue;
		}
		break; // the command word
	}
	const rest = words.slice(cursor);
	// A split payload with no chdir needs no rewrite: the detector's own
	// env walk already analyzes it (`env -S 'tee ../x'` is denied at base),
	// and env passes payload text such as `>` through as literal argv.
	if (dir === undefined) {
		// #3616 (review round 8, pre-existing): when the walk consumed a
		// lone `-` (env's -i alias) the legacy envPrefix peel cannot step
		// over it, so the post-`-` command was never judged (`env -u X -
		// sh -c "echo x > ../x"` ADMITTED while real env writes). Re-emit
		// the command the same way the split splice does: env's own option
		// words are dropped (detection-neutral), assignments are kept.
		if (!dashAliasConsumed || rest.length === 0) return null;
		// #3616 (review round 10): a bare `time` command word must keep a
		// NON-PLAIN spelling in the rewrite — unquoted, it re-enters the
		// bash-keyword grammar at the subshell start and the unwrap consumes
		// `-o FILE` as the timed command. Emitted quoted (the #3572 nested-
		// time precedent), the GNU binary grammar analyzes the payload while
		// the dash-aware original analysis still emits the launcher write.
		// FB-019 (closeout round 3): the branch keyed on the EXACT `time`
		// word, so `gtime` (and path-qualified `/usr/bin/time`,
		// `/opt/homebrew/bin/gtime`) fell through to the env-retaining branch,
		// which left the wrapped `sh -c` payload unspliced — `env - gtime -o
		// src/t.txt sh -c "echo x > ../x"` ADMITTED while the bare-time twin
		// BLOCKED. Key on the command BASENAME instead; only the bare `time`
		// keyword spelling needs quoting (a path/gtime spelling is never a
		// bash keyword, so it passes through verbatim to matchTimeWrapperSegment).
		const envDashHeadBase = basenameAnySepLike(rest[0] ?? '');
		if (envDashHeadBase === 'time' || envDashHeadBase === 'gtime') {
			const headEmit =
				rest[0] === 'time' ? shSingleQuote(rest[0]) : (rest[0] as string);
			return {
				kind: 'static',
				dir: '.',
				innerWords: rest,
				chdirInnerText: `${headEmit} ${shSerializeWords(rest.slice(1))}`,
			};
		}
		return {
			kind: 'static',
			dir: '.',
			innerWords: [
				'env',
				...words
					.slice(1, cursor)
					.filter((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)),
				...rest,
			],
		};
	}
	if (dir === '' || dir.includes('\0')) return { kind: 'failClosed' };
	if (rest.length === 0) {
		// Chdir with no command: nothing runs — not a wrapper to rewrite.
		return null;
	}
	if (dcIsDynamicChdirOperand(dir)) {
		return { kind: 'uncertain', innerWords: rest };
	}
	return { kind: 'static', dir, innerWords: rest };
}

function matchSudoChdir(words: string[]): DcChdirMatch {
	// #3491 W3: the sudo walk now models the FULL option table
	// (walkLauncherOptions) — every other option (-u/-g/-p/-E/…) is consumed
	// with the right arity while -D/--chdir is captured, instead of bailing
	// to the legacy unwrap on the first non-chdir option.
	const head = words[0];
	if (head === undefined) return null;
	const walk = walkLauncherOptions(head, words.slice(1));
	// #3616 (review r15 finding 3): `-i` followed by a shell-looking word
	// classifies as kind 'interactive' (no innerIndex), so the login arm
	// below never sees `sudo -i sh -c 'tee x'`. For that shape run the
	// same withdrawal scan over the raw words (flags skipped; only when a
	// login flag is actually present — `-s` alone maps to 'inner' or
	// benign and must keep its cwd semantics).
	const interactiveTail = (() => {
		if (walk !== null && walk.kind === 'interactive') {
			const hasLoginFlag = words.slice(1).some((w) => {
				if (w === '-i' || w === '--login') return true;
				if (typeof w !== 'string' || !w.startsWith('-') || w.startsWith('--'))
					return false;
				return w.slice(1).includes('i');
			});
			if (hasLoginFlag) return words.slice(1);
		}
		return null;
	})();
	if (walk === null || (walk.kind !== 'inner' && interactiveTail === null))
		return null;
	const dir = walk.kind === 'inner' ? walk.sudoChdir : undefined;
	// #3648 AC8 (D6): `sudo -R/--chroot DIR` re-bases the tail under the
	// chroot root (sudo exec_setup: chroot(dir) then chdir("/")) — BOTH
	// relative and absolute targets land under it. A login shell (-i)
	// stays with the login arm below (unresolvable home INSIDE the chroot,
	// the strictly stronger withdrawal). Otherwise: relative-only tails
	// take the existing cd-rewrite at the chroot root; a tail containing
	// ANY absolute write spelling (absolute operand word, embedded
	// of=<abs>-style target, or a redirect inside the tail) withdraws the
	// WHOLE tail — generic absolute re-rooting was rejected by the plan
	// critic (round 3 probed `dd of=/abs` fail-open under it); -D and -R
	// together are an unresolvable base (withdrawal); a dynamic chroot
	// root withdraws too.
	const chrootBase = walk.kind === 'inner' ? walk.sudoChroot : undefined;
	if (
		chrootBase !== undefined &&
		walk.kind === 'inner' &&
		walk.loginShell !== true
	) {
		const restCh = words.slice(1 + (walk.chdirTailIndex ?? walk.innerIndex));
		if (restCh.length === 0) return null;
		if (dir !== undefined) return { kind: 'uncertain', innerWords: restCh };
		if (dcIsDynamicChdirOperand(chrootBase)) {
			return { kind: 'uncertain', innerWords: restCh };
		}
		const hasAbsoluteWriteSpelling = restCh.some((w) => {
			if (typeof w !== 'string') return false;
			// 4.5 review r1: detect an absolute-path TOKEN ANYWHERE in the
			// word — an sh -c payload arrives as one multi-word token
			// (`cp a /abs`), so a startsWith('/') whole-word test missed it
			// and the chroot cd-rewrite judged the payload at the invoking
			// root (fail-open). r2: the preceding character may also be a
			// QUOTE or '=' — inner quotes stay literal inside the payload
			// token (`cp a '<ws>/ok'`, `dd of='<ws>/ok'`) and the round-1
			// [\s>] class missed them. Deny-direction over-deny: any
			// absolute spelling in the tail withdraws the whole tail.
			if (/(?:^|[\s>'"=])\//.test(w)) return true;
			if (/(?:^|[\s>'"=])[A-Za-z]:[\\/]/.test(w)) return true;
			if (/of=['"]?\//.test(w)) return true; // embedded dd-style absolute target
			return /\S?>\S?\//.test(w); // redirect carrying an absolute path
		});
		if (hasAbsoluteWriteSpelling) {
			return { kind: 'uncertain', innerWords: restCh };
		}
		return { kind: 'static', dir: chrootBase, innerWords: restCh };
	}
	if (dir === undefined) {
		// #3616 (final-critic round 4 (e)): a LOGIN sudo (`-i`/`--login`)
		// chdirs to the target user's home — unresolvable statically — so a
		// write-bearing tail with a RELATIVE operand must withdraw fail-closed
		// HERE (the shared funnel for direct, launcher-prefixed, env-peeled and
		// shell-payload spellings), or the legacy unwrap strips the sudo words
		// and the detector's D6 withdrawal can never fire (`sh -c "sudo -i
		// tee src/ok"` spliced to `( tee src/ok )`). No-write tails, `-s`
		// tails, and absolute-only tails stay null so the C6 controls keep
		// their exact verdicts.
		if (walk.kind === 'inner' && walk.loginShell === true) {
			const tail = words.slice(1 + (walk.innerIndex ?? 0));
			// Shared with the detector's D6 arm (LOGIN_TAIL_WRITE_WORDS).
			const loginWriteWords = LOGIN_TAIL_WRITE_WORDS;
			// A tail word may be a quote-stripped multi-word payload
			// (`tee ../x` from sh -c 'tee ../x') — classify by its FIRST
			// token. A nested shell head (`sudo -i sh -c 'tee …'`) is
			// write-bearing when its payload word is.
			const isShellHeadWord = (word: string): boolean => {
				const tok = word.split(/\s+/)[0] ?? word;
				return (
					tok === 'sh' ||
					tok === 'bash' ||
					tok === 'zsh' ||
					tok === 'dash' ||
					tok.startsWith('ksh')
				);
			};
			const wordBearsWrite = (word: string): boolean => {
				const tok = word.split(/\s+/)[0] ?? word;
				if (loginWriteWords.has(basenameAnySepLike(tok))) return true;
				return /\S?>\S?/.test(word); // glued or bare redirect
			};
			const hasWriteVector = tail.some((word, idx) => {
				if (typeof word !== 'string') return false;
				if (isShellHeadWord(word)) {
					// `sh -c <payload>`: ANY payload is write-bearing
					// (review r16 finding 2) — a compound payload
					// ('cd src && tee ok', 'env tee x') hides the write
					// behind a non-write first token, so the safe
					// direction is unconditional withdrawal; a no-write
					// payload over-denies, disclosed. The payload is
					// located with the SHARED shell flag walk, not a
					// literal next-word `-c` — clustered (`sh -ec`) and
					// ordered (`sh -e -c`) spellings select the same
					// payload (review r17 finding 3).
					const shellWalk = walkShellCommandFlags(tail.slice(idx + 1));
					return (
						shellWalk.kind === 'payload' &&
						typeof shellWalk.payload === 'string'
					);
				}
				if (wordBearsWrite(word)) return true;
				if (idx > 0 && /^[0-9]?>>?$/.test(tail[idx - 1] ?? '')) return true;
				return false;
			});
			// #3616 final-critic round 5: a NESTED GNU time inner word
			// (`sudo -i time -o src/t.txt true`) hides the write in the
			// walk's timeOutputFile — the tail starts past `-o FILE` and
			// carries no write word, so a RELATIVE report file under the
			// login home escaped the withdrawal here too (absolute keeps
			// the ordinary judged path).
			const nestedTimeFile =
				typeof walk.timeOutputFile === 'string' && walk.timeOutputFile !== ''
					? walk.timeOutputFile
					: null;
			const nestedTimeFileRelative =
				nestedTimeFile !== null &&
				!nestedTimeFile.startsWith('/') &&
				!nestedTimeFile.startsWith('~/') &&
				nestedTimeFile !== '~' &&
				!/^[A-Za-z]:[\\/]/.test(nestedTimeFile);
			// Relative-OPERAND check (review r15 finding 4): the command
			// word (idx 0) and flags never count; for the multi-operand
			// copiers only the LAST operand (the write target) counts.
			const copiers = new Set(['cp', 'mv', 'install', 'ln']);
			const isRelativeWord = (word: string): boolean =>
				!word.startsWith('/') &&
				!word.startsWith('~/') &&
				word !== '~' &&
				!/^[A-Za-z]:[\\/]/.test(word) &&
				!word.startsWith('-');
			const commandWord = (tail[0] ?? '').split(/\s+/)[0] ?? '';
			const operandWords = tail
				.slice(1)
				.filter((w) => typeof w === 'string' && !w.startsWith('-'));
			const relevantOperands = copiers.has(basenameAnySepLike(commandWord))
				? operandWords.slice(-1)
				: operandWords;
			const hasRelativeOperand = relevantOperands.some(
				(w) => typeof w === 'string' && isRelativeWord(w),
			);
			if (
				(hasWriteVector || nestedTimeFileRelative) &&
				(hasRelativeOperand || nestedTimeFileRelative) &&
				tail.length > 0
			) {
				return { kind: 'uncertain', innerWords: tail };
			}
		}
		// interactive login tail (finding 3): the same withdrawal scan over
		// the raw words; flags are skipped so `-i` itself never counts as
		// the command word or an operand.
		if (interactiveTail !== null) {
			const tail = interactiveTail;
			const loginWriteWords = LOGIN_TAIL_WRITE_WORDS;
			const isShellHeadWord = (word: string): boolean => {
				const tok = word.split(/\s+/)[0] ?? word;
				return (
					tok === 'sh' ||
					tok === 'bash' ||
					tok === 'zsh' ||
					tok === 'dash' ||
					tok.startsWith('ksh')
				);
			};
			const wordBearsWrite = (word: string): boolean => {
				const tok = word.split(/\s+/)[0] ?? word;
				if (loginWriteWords.has(basenameAnySepLike(tok))) return true;
				return /\S?>\S?/.test(word);
			};
			const nonFlag = tail.filter(
				(w) => typeof w === 'string' && !w.startsWith('-'),
			) as string[];
			const hasWriteVector = tail.some((word, idx) => {
				if (typeof word !== 'string' || word.startsWith('-')) return false;
				if (isShellHeadWord(word)) {
					// `sh -c <payload>`: ANY payload is write-bearing
					// (review r16 finding 2) — a compound payload hides
					// the write behind a non-write first token; the safe
					// direction is unconditional withdrawal (a no-write
					// payload over-denies, disclosed). The payload is
					// located with the SHARED shell flag walk so clustered
					// (`sh -ec`) and ordered (`sh -e -c`) spellings select
					// the same payload (review r17 finding 3).
					const shellWalk = walkShellCommandFlags(tail.slice(idx + 1));
					return (
						shellWalk.kind === 'payload' &&
						typeof shellWalk.payload === 'string'
					);
				}
				if (wordBearsWrite(word)) return true;
				if (idx > 0 && /^[0-9]?>>?$/.test(tail[idx - 1] ?? '')) return true;
				return false;
			});
			// The first non-flag word is sudo's COMMAND; operands are the
			// rest (flags skipped, so `-c` never counts).
			const operands = nonFlag.slice(1);
			const hasRelativeOperand = operands.some(
				(w) =>
					!w.startsWith('/') &&
					!w.startsWith('~/') &&
					w !== '~' &&
					!/^[A-Za-z]:[\\/]/.test(w),
			);
			if (hasWriteVector && hasRelativeOperand && operands.length > 0) {
				// innerWords keeps the raw tail FROM THE COMMAND WORD (sudo's
				// own option region skipped) so the serialized `sh -c
				// '<payload>'` survives for detection. The skip consumes
				// EXACTLY what the detector's walkSudoOptions consumes —
				// from the SHARED tables via longFlagTakesArg (exact long
				// names, `=`-glued values, GNU unambiguous prefix
				// abbreviations like `--use root`) and the getopt short
				// cluster rule (the first arg-taking member either is last
				// and takes the next word — `-Eu root` — or swallows the
				// token tail) — never a mirrored list that can drift
				// (review r17 finding 2).
				let start = 0;
				while (start < tail.length) {
					const w = tail[start];
					if (typeof w !== 'string') break;
					// Assignments are interspersed with sudo's options
					// (parse_args.c:284, pinned by the 3572 feedback suite):
					// consume the run and RESUME the option walk — stopping
					// HERE would serialize the option word into command
					// position (`FOO=bar --user root sh -c …` parses `--user`
					// as the command), hiding the write (review r18).
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
						start += 1;
						continue;
					}
					if (!w.startsWith('-')) break;
					if (w === '--') {
						start += 1;
						break;
					}
					if (w.startsWith('--')) {
						const arg = longFlagTakesArg(w, SUDO_LONG_ARG_TAKING);
						start += arg.takes && !arg.glued ? 2 : 1;
						continue;
					}
					if (w.length > 1) {
						const members = w.slice(1);
						let skipNext = false;
						for (let m = 0; m < members.length; m++) {
							const ch = members[m];
							if (ch === undefined) break;
							if (SUDO_ARG_TAKING_SHORT.has(ch)) {
								skipNext = m === members.length - 1;
								break;
							}
						}
						start += skipNext ? 2 : 1;
						continue;
					}
					start += 1;
				}
				const inner = tail.slice(start);
				if (inner.length > 0) {
					return { kind: 'uncertain', innerWords: inner };
				}
			}
		}
		return null;
	}
	if (dir === '' || dir.includes('\0')) return { kind: 'failClosed' };
	if (walk.kind !== 'inner') return null; // -D path needs the inner walk
	// #3572 delta: a NESTED GNU `time -o` outcome carries chdirTailIndex —
	// the word index the rewritten subshell must slice from (the `time`
	// word, keeping the timed launcher and its -o operand INSIDE the child
	// cwd); the plain innerIndex points past it at the timed command, which
	// dropped the -o write from the rewrite and falsely denied
	// `sudo -D src time -o ok.txt true`.
	const rest = words.slice(1 + (walk.chdirTailIndex ?? walk.innerIndex));
	if (rest.length === 0) {
		// -D with no command: nothing runs.
		return null;
	}
	if (dcIsDynamicChdirOperand(dir)) {
		return { kind: 'uncertain', innerWords: rest };
	}
	if (walk.chdirTailIndex !== undefined) {
		// The nested time word is bash-QUOTED in the rewritten subshell: a
		// bare `time` at the subshell pipeline start would re-enter the
		// bash-KEYWORD grammar (-o is not a keyword flag) and the -o write
		// would vanish from the re-detection (the union-back then regained
		// the root-resolved emission and falsely denied). Quoted spellings
		// select the GNU grammar (N-03 raw-spelling routing). The inner text
		// is built here because shSerializeWords would double-escape the
		// already-quoted word.
		return {
			kind: 'static',
			dir,
			innerWords: rest,
			chdirInnerText: `${shSingleQuote(rest[0])} ${shSerializeWords(rest.slice(1))}`,
		};
	}
	return { kind: 'static', dir, innerWords: rest };
}

/**
 * The withdrawal-form synthetic cd operand (#3491 W2, fix-round-1 F-1): a
 * single-quoted word the directory-state walk classifies as a DYNAMIC cd
 * operand (`isDynamicPath` — it contains `$…`), so the walk withdraws
 * UNCONDITIONALLY. The first round used `cd -`, whose withdrawal depended on
 * no prior cd having modeled OLDPWD — a preceding `cd src`/`pushd src` made
 * the synthetic `cd -` LAND at OLDPWD and resolve the wrapped writes there
 * (fail-open). Never a real directory: this text exists only inside the
 * generated detection command.
 */
const DC_UNRESOLVED_CHDIR_OPERAND = '$__swarm_unresolved_chdir';

/**
 * The additive structured wrapper-preprocessing result (#3491 W2): the
 * detection command with every chdir-bearing wrapper segment rewritten as a
 * CORRECTLY QUOTED subshell `( cd -- 'DIR' && <re-unwrapped inner> )`, and
 * every other wrapper segment unwrapped exactly as the legacy
 * `dcSplitSegments`+`dcUnwrapWrappers` pipeline did. The subshell form is
 * bash-true for env/sudo child cwd: the wrapped command's writes resolve
 * under the child directory while following siblings stay at the parent
 * directory. A dynamic DIR is never serialized — the segment rewrites to
 * the withdrawal form `( cd '<DC_UNRESOLVED_CHDIR_OPERAND>' && <inner> )`,
 * whose synthetic dynamic operand withdraws every inner write
 * UNCONDITIONALLY (fail-closed, independent of any modeled prevCwd).
 * Nested chdir wrappers compose as nested subshells, so relative child
 * cwds resolve against the parent child cwd.
 */
export interface DcWrapperPreprocess {
	/** Preprocessed command (segments joined by '\n' when anything changed). */
	command: string;
	/** True when any segment was rewritten or unwrapped (the didUnwrap flag). */
	changed: boolean;
	/** True when at least one chdir subshell rewrite happened. */
	rewrote: boolean;
	/** True when a rewrite used the withdrawal form (dynamic DIR). */
	uncertain: boolean;
	/** True when a static DIR was empty/NUL or the shape was unmodellable. */
	failClosed: boolean;
}

/**
 * #3648 AC9 / #3652 item 4 (D7, plan-critic rounds 1-5): the GNU-`time`
 * payload rewrite. The timed command after `time`'s own options is invisible
 * to detection (`sh -c` payload splices key on the LEAF head, which is
 * `time`, and the launcher hop only re-enters launcher-headed tails), so an
 * in-scope `-o` decoy — or the keyword spelling's tail — masks the payload's
 * escaping write. This matcher runs on the RAW segment text (the spelling
 * distinction needs the original bytes):
 *
 * - BARE `time` (keyword grammar; r4: NO `-o` write may EVER be emitted for
 *   the bare spelling — `time -o x true` (nest-3588) and the glued-brace
 *   `writes: []` pins require admission, and the keyword walker never sets
 *   timeOutputFile): the shared GNU walk (raw spelling UNDEFINED → GNU
 *   grammar) locates the timed tail; the segment rewrites to
 *   `( <timed tail> )`. No tail (e.g. `time -o ../secret` alone) → no
 *   rewrite (GNU time usage-errors before opening the file — A5e admits).
 * - GNU SPELLINGS (path-qualified `/…/time`, backslash-escaped `	ime`,
 *   quoted `'time'`/`"time"` — r5: the ORIGINAL spelling must survive the
 *   rewrite or the first leaf re-enters the keyword grammar, emits nothing,
 *   and the -o write orphans into the starting-cwd fallback): the segment
 *   rewrites to `( <original invocation verbatim> ; <timed tail> )` — the
 *   first leaf keeps emitting and cwd-resolving `time -o` exactly as today,
 *   the duplicated tail leaf gets FULL standalone analysis (payload splice,
 *   redirects, cd tracking). Tail duplication is verdict-idempotent
 *   (identical writes resolve identically; round-4 critic nth-occurrence
 *   probe confirmed pairing survives).
 *
 * Outer segment-level redirects are HOISTED out of the subshell (bash opens
 * them in the invoking cwd — the same rule preprocessWrapperText applies).
 * Leading `(`/`{` openers (standalone or glued) are tolerated (D5 family).
 */
function matchTimeWrapperSegment(
	text: string,
	depth: number,
): {
	text: string;
	rewrote: boolean;
	uncertain: boolean;
	failClosed: boolean;
} | null {
	// Strip a leading opener run: standalone and glued `(`/`{` only — a
	// leading `>`/`2>` redirect opener never matches (D5 family rule).
	const stripped = text.trim().replace(/^[({\s]+/, '');
	// BARE keyword spelling only.
	const bare = /^(time)(?=[\s]|$)([\s\S]*)$/.exec(stripped);
	// GNU spellings: path-qualified, backslash-escaped, or quoted. 4.5
	// review: the escaped form needs a LITERAL backslash in the regex
	// (`\\time`) — a single `\t` in a JS regex literal is the TAB character
	// and matched nothing. FB-019 (#3689 review): `gtime` (macOS/Homebrew
	// coreutils GNU time) joins the GNU class — it is always a real binary,
	// never the bash keyword, so it never rides the bare-keyword branch.
	const gnu =
		bare === null
			? /^(\/[^\s]*g?time|\\g?time|['"]g?time['"]|gtime)(?=[\s]|$)([\s\S]*)$/.exec(
					stripped,
				)
			: null;
	const m = bare ?? gnu;
	if (m === null) return null;
	const rawFirst = m[1] as string;
	const restText = m[2] as string;
	const words = shellSplitWords(restText);
	if (words.length === 0) return null;
	// Force the GNU grammar for TAIL LOCATION ONLY (raw spelling undefined →
	// binary grammar): glued `-oFILE`, `--output=`, `-v`, every GNU spelling
	// rides the one shared walk (r4: no head whitelist).
	const walk = walkLauncherOptions('time', words, undefined);
	if (walk === null || walk.kind !== 'inner') return null;
	const tail = words.slice(walk.innerIndex);
	if (tail.length === 0) return null;
	// #3616 regression guard (launcher-3616 suite, live-caught): when the
	// GNU walk consumed NOTHING (no time options at all) and the tail head is
	// not a shell interpreter, the EXISTING machinery (the env-dash
	// quoted-time hop and the launcher peel) already analyzes that tail —
	// rewriting here changes the denial REASON without adding coverage
	// (`env - time env -S '...'` flipped AUTHORITY_ROOT_ESCAPE to a dynamic
	// marker). A shell-headed tail keeps the rewrite: the payload splice is
	// the only way its redirect becomes visible.
	const tailHeadToken = (tail[0] ?? '').split(/\s+/)[0] ?? '';
	const tailIsShellHeaded = /^(sh|bash|zsh|dash|ksh)/.test(tailHeadToken);
	if (
		walk.innerIndex === 0 &&
		walk.timeOutputFile === undefined &&
		!tailIsShellHeaded
	) {
		return null;
	}
	// Hoist trailing file-redirect pairs OUT of the tail (bash opens them in
	// the invoking cwd, outside the timed payload's semantics).
	const FD_DUP = /^&\d+$/;
	const tailWords: string[] = [];
	const hoisted: string[] = [];
	for (let i = 0; i < tail.length; i++) {
		const w = tail[i] as string;
		if (
			DC_FILE_REDIRECT_OP.test(w) &&
			i + 1 < tail.length &&
			!FD_DUP.test(tail[i + 1] as string)
		) {
			hoisted.push(`${w} ${shSingleQuote(tail[i + 1] as string)}`);
			i += 1;
			continue;
		}
		tailWords.push(w);
	}
	if (tailWords.length === 0) return null;
	const tailText = shSerializeWords(tailWords);
	// The tail gets the #3616 sh-c PAYLOAD SPLICE first — a `sh -c` tail
	// leaf would otherwise route only through the eval-cwd arm, which cannot
	// see the payload's OWN redirect when the tracked cwd is in scope
	// (`cd src && /usr/bin/time -o ok.txt sh -c 'echo x > ../esc'` admitted
	// at the first cut). No payload (plain commands) keeps the raw tail.
	let innerTail = tailText;
	let tailUncertain = false;
	let tailFailClosed = false;
	// The FALLBACK must be the UNWRAPPED payload text (dcUnwrapWrappers)
	// — dcShellPayloadRewrite only splices through its fallback when the
	// payload has no nested chdir wrapper; passing the raw tail text made
	// the splice a no-op wrap and the payload's redirect stayed invisible.
	const spliced = dcShellPayloadRewrite(
		tailText,
		dcUnwrapWrappers(tailText),
		depth + 1,
	);
	if (spliced.text !== null) {
		innerTail = spliced.text;
		tailUncertain = spliced.uncertain;
		tailFailClosed = spliced.failClosed;
	} else {
		const nested = preprocessWrapperText(tailText, depth + 1);
		if (nested !== null) {
			innerTail = nested.text;
			tailUncertain = nested.uncertain;
			tailFailClosed = nested.failClosed;
		}
	}
	const hoistSuffix = hoisted.length > 0 ? ` ${hoisted.join(' ')}` : '';
	if (bare !== null) {
		// D7a: drop the `time` node entirely — nothing to preserve for the
		// bare spelling (NO -o emission ever; the keyword walker sets no
		// timeOutputFile and the rewritten text contains no `time` word).
		return {
			text: `( ${innerTail} )${hoistSuffix}`,
			rewrote: true,
			uncertain: tailUncertain,
			failClosed: tailFailClosed,
		};
	}
	// D7b: the first leaf is the COMPLETE original invocation (options AND
	// the timed command) with its original spelling — a leaf ending at the
	// options walks benign and emits nothing, orphaning the -o write (the
	// round-4 critic's spelling-erasure probe, caught live again here: the
	// first cut sliced words[0..innerIndex] and `time -o ok.txt true` lost
	// its -o emission entirely). rawFirst keeps its path/backslash/quotes.
	const firstLeaf = `${rawFirst} ${shSerializeWords(words)}`;
	return {
		text: `( ${firstLeaf} ; ${innerTail} )${hoistSuffix}`,
		rewrote: true,
		uncertain: tailUncertain,
		failClosed: tailFailClosed,
	};
}

function preprocessWrapperText(
	text: string,
	depth: number,
): {
	text: string;
	rewrote: boolean;
	uncertain: boolean;
	failClosed: boolean;
} | null {
	if (depth >= DC_CHDIR_REWRITE_MAX_DEPTH) {
		return { text, rewrote: false, uncertain: false, failClosed: true };
	}
	// #3648 AC9 (D7): the GNU-time payload rewrite runs BEFORE the chdir
	// match (a `time`-headed segment is never a chdir wrapper; without this
	// arm its payload stays invisible to detection).
	const timeRewrite = matchTimeWrapperSegment(text, depth);
	if (timeRewrite !== null) return timeRewrite;
	const match = matchChdirWrapperSegment(text);
	if (match === null) return null;
	if (match.kind === 'failClosed') {
		return { text, rewrote: false, uncertain: false, failClosed: true };
	}
	// #3567 review PRR-008: bash opens a wrapper segment's OWN redirects in
	// the PARENT cwd (`env -C src echo x > f` writes f at the wrapper's
	// caller directory), but serializing the payload as words quoted the
	// `>` operator so the redirect vanished from the rewritten AST and the
	// union-back restored it resolved at the starting cwd. Hoist top-level
	// `>` / `>>` word pairs OUT of the subshell so the rewritten command
	// carries the redirect where bash applies it (the tracked cwd).
	const payloadWords: string[] = [];
	const hoistedRedirects: string[] = [];
	{
		const words = match.innerWords;
		// File-target redirect operators (fd-prefixed N>/N>>, clobber >|,
		// stdout+stderr &>/&>>, read-write <>, and the plain >/>> pair). An
		// fd-DUPLICATION target (2>&1) is not a file and stays inside — bash
		// dups the descriptor, nothing is written.
		const FILE_REDIRECT_OP = DC_FILE_REDIRECT_OP;
		const FD_DUP_TARGET = /^&\d+$/;
		let i = 0;
		while (i < words.length) {
			const w = words[i] as string;
			if (
				FILE_REDIRECT_OP.test(w) &&
				i + 1 < words.length &&
				!FD_DUP_TARGET.test(words[i + 1] as string)
			) {
				hoistedRedirects.push(`${w} ${shSingleQuote(words[i + 1] as string)}`);
				i += 2;
				continue;
			}
			payloadWords.push(w);
			i += 1;
		}
	}
	// #3572 delta: a nested GNU `time` inner word carries a PRE-SERIALIZED
	// inner text (the word is quoted so both the re-detection and the
	// legacy unwrap select the GNU grammar — bare `time` at the subshell
	// pipeline start re-enters the keyword grammar and the unwrap consumes
	// `-o FILE` as the timed command, dropping the write from the rewrite).
	const chdirInnerText =
		match.kind === 'static' ? match.chdirInnerText : undefined;
	const innerRaw = chdirInnerText ?? shSerializeWords(payloadWords);
	const nested = preprocessWrapperText(innerRaw, depth + 1);
	const inner =
		nested !== null
			? nested
			: (() => {
					// #3616 (final-critic round 3 (a)): the inner text may itself
					// be a (launcher-prefixed) shell wrapper whose payload carries
					// a chdir (`'time' sh -c 'env -C .. tee x'` from the dash
					// rewrite). The legacy unwrap strips the wrapper and DISCARDS
					// the chdir — route through the shell-payload recursion first.
					// The recursion's flags ride along (review r17 question 1):
					// a withdrawal inside the payload keeps its `uncertain` on
					// this result, not just the sentinel text.
					const spliced = dcShellPayloadRewrite(
						innerRaw,
						dcUnwrapWrappers(innerRaw),
						depth + 1,
					);
					return {
						text: spliced.text ?? dcUnwrapWrappers(innerRaw),
						rewrote: false,
						uncertain: spliced.uncertain,
						failClosed: spliced.failClosed,
					};
				})();
	const hoistSuffix =
		hoistedRedirects.length > 0 ? ` ${hoistedRedirects.join(' ')}` : '';
	if (match.kind === 'uncertain') {
		return {
			text: `( cd ${shSingleQuote(DC_UNRESOLVED_CHDIR_OPERAND)} && ${inner.text} )${hoistSuffix}`,
			rewrote: true,
			uncertain: true,
			failClosed: inner.failClosed,
		};
	}
	return {
		text: `( cd -- ${shSingleQuote(match.dir)} && ${inner.text} )${hoistSuffix}`,
		rewrote: true,
		uncertain: inner.uncertain,
		failClosed: inner.failClosed,
	};
}

/**
 * Preprocess a command for write-path detection (#3491 W2). Segment order is
 * preserved; only changed commands differ from the input.
 */
/**
 * #3616 (final-critic round 3 (a)): when `text` is a (possibly launcher-
 * prefixed) shell -c wrapper whose flag walk yields a payload, rewrite it as
 * the parenthesized subshell `( <payload analysis> )` — recursing
 * preprocessWrapperText on the ONE-LEVEL payload so a chdir-bearing wrapper
 * inside it (sudo -D / env -C) is rewritten instead of discarded by the
 * legacy unwrap. Returns text null when text is not such a wrapper;
 * `fallback` is the legacy-unwrapped text used when the payload itself has
 * no chdir match (byte-identical to the pre-#3616 behavior). The payload
 * recursion's `uncertain`/`failClosed` flags ride along (review r17,
 * question 1) — a withdrawal inside the payload must reach the caller's
 * DcWrapperPreprocess flags instead of surviving only as the sentinel text.
 */
function dcShellPayloadRewrite(
	text: string,
	fallback: string,
	depth: number,
): { text: string | null; uncertain: boolean; failClosed: boolean } {
	const words = shellSplitWords(text);
	const shellHead = dcPeelLauncherWords(words, false);
	const isShellHead =
		shellHead === 'bash' ||
		shellHead === 'sh' ||
		shellHead === 'zsh' ||
		shellHead === 'dash' ||
		(shellHead ?? '').startsWith('ksh');
	if (!isShellHead) return { text: null, uncertain: false, failClosed: false };
	const payloadWords = words.slice(1);
	const walk = walkShellCommandFlags(payloadWords);
	if (walk.kind !== 'payload')
		return { text: null, uncertain: false, failClosed: false };
	const payloadResult = preprocessWrapperText(walk.payload, depth);
	return {
		text: `( ${payloadResult === null ? fallback : payloadResult.text} )`,
		uncertain: payloadResult?.uncertain ?? false,
		failClosed: payloadResult?.failClosed ?? false,
	};
}

export function dcPreprocessWrappers(command: string): DcWrapperPreprocess {
	const segments = dcSplitSegments(command);
	const processed: string[] = [];
	let changed = false;
	let rewrote = false;
	let uncertain = false;
	let failClosed = false;
	for (const segment of segments) {
		const result = preprocessWrapperText(segment, 0);
		if (result === null) {
			const unwrapped = dcUnwrapWrappers(segment);
			if (unwrapped !== segment) {
				changed = true;
				// Final-critic round (P-B write path): the payload of a shell
				// -c wrapper runs in a CHILD shell — splice it as a
				// parenthesized subshell so its inner `cd` cannot move the
				// parent walk state (`bash -c 'cd src'; echo x > f` must
				// resolve f at the session cwd, never at src).
				// #3616 (final-critic round 3 (a)): a launcher prefix
				// (time/nice/nohup/env) hides the shell head — peel it with
				// the same grammar before the shell check, so
				// `time bash -c "sudo -D /etc tee x"` reaches the payload
				// recursion too instead of unwrapping to a chdir-less text.
				// The peel MUTATES a copy; what remains after the head is the
				// shell's flag region + payload.
				const peeledWords = shellSplitWords(segment);
				const shellHead = dcPeelLauncherWords(peeledWords, false);
				const isShellHead =
					shellHead === 'bash' ||
					shellHead === 'sh' ||
					shellHead === 'zsh' ||
					shellHead === 'dash' ||
					(shellHead ?? '').startsWith('ksh');
				const payloadWordsSource = peeledWords.slice(1);
				if (
					isShellHead &&
					walkShellCommandFlags(payloadWordsSource).kind === 'payload'
				) {
					// #3616 D5 (item 5): the payload itself may carry a
					// chdir-bearing wrapper (bash -c "sudo -D /etc tee x") —
					// recurse on the ONE-LEVEL payload (the segment's own
					// quote-stripped argument), not on `unwrapped` (the full
					// unwrap already discarded the sudo -D chdir).
					const walk = walkShellCommandFlags(payloadWordsSource);
					const payloadText = walk.kind === 'payload' ? walk.payload : '';
					const payloadResult = preprocessWrapperText(payloadText, 1);
					const payloadInner =
						payloadResult === null ? unwrapped : payloadResult.text;
					// Review r17 question 1: OR the payload recursion's flags
					// into the aggregate — the withdrawal used to survive only
					// as sentinel text in the pushed string, so callers gating
					// on `.uncertain` missed it.
					uncertain = uncertain || (payloadResult?.uncertain ?? false);
					failClosed = failClosed || (payloadResult?.failClosed ?? false);
					processed.push(`( ${payloadInner} )`);
					continue;
				}
			}
			processed.push(unwrapped);
			continue;
		}
		changed = true;
		rewrote = rewrote || result.rewrote;
		uncertain = uncertain || result.uncertain;
		failClosed = failClosed || result.failClosed;
		processed.push(result.text);
	}
	if (!changed) {
		return {
			command,
			changed: false,
			rewrote: false,
			uncertain: false,
			failClosed: false,
		};
	}
	return {
		command: processed.join('\n'),
		changed: true,
		rewrote,
		uncertain,
		failClosed,
	};
}

/** One destructive-arm segment with its evolving directory context. */
export interface DcDestructiveSegmentContext {
	segment: string;
	/**
	 * The absolute directory this segment's path operands resolve against.
	 * null: the session workspace directory (base behavior).
	 * 'uncertain': the child cwd is unresolvable (dynamic/expansion DIR or an
	 * unrepresentable inner mutation) — relocate targets to the escaping
	 * sentinel so any destructive pattern denies (fail-closed).
	 */
	resolveFrom: string | 'uncertain' | null;
}

/** The escaping sentinel for uncertain child cwds (never inside a workspace). */
const DC_UNRESOLVED_CHDIR_SENTINEL = '../__swarm_unresolved_chdir__';

/**
 * Relocate one destructive target operand from a wrapper's child cwd to a
 * session-root-relative form (#3491 W2), so the shared delete evaluator
 * (which resolves AND contains against the session root) judges the target
 * where the wrapped command actually runs. Escaping landings keep their
 * `../…` form and deny as outside-workspace; an uncertain cwd lands every
 * target on the sentinel (outside any workspace).
 */
export function dcRelocateDestructiveTarget(
	target: string,
	resolveFrom: string | 'uncertain' | null,
	sessionRoot: string,
): string {
	if (resolveFrom === null) return target;
	if (resolveFrom === 'uncertain') {
		return `${DC_UNRESOLVED_CHDIR_SENTINEL}/${target.replace(/^[./\\]+/, '')}`;
	}
	const absolute = path.resolve(resolveFrom, target);
	const relative = path.relative(path.resolve(sessionRoot), absolute);
	if (relative === '') return '.';
	return relative.replace(/\\/g, '/');
}

/**
 * Evolve a text-level directory context across one sub-segment of a
 * rewritten wrapper's inner command (#3491 W2): literal cd/pushd operands
 * move the context; every word form the W1 AST rules resolve specially
 * (bare cd, `~`, `cd -`, dynamic operands, popd, stack forms) degrades to
 * 'uncertain' — deny-on-uncertainty is the sanctioned direction for
 * destructive evaluation.
 */
function evolveTextDirectoryCwd(
	subSegment: string,
	cwd: string,
): string | 'uncertain' {
	// #3567 review PRR-005: the 'uncertain' marker is a STATE, never a
	// directory — the old code let `path.resolve('uncertain', operand)`
	// fabricate a real directory named "uncertain" and silently re-admit
	// writes after an unresolvable cd. Stickiness keeps every later segment
	// on the sentinel (fail-closed).
	if (cwd === 'uncertain') return 'uncertain';
	const words = shellSplitWords(subSegment);
	if (words.length === 0) return cwd;
	const head = words[0];
	if (head !== 'cd' && head !== 'pushd' && head !== 'popd') return cwd;
	const operand = words[1];
	if (operand === undefined || operand === '-' || operand.startsWith('-')) {
		return 'uncertain';
	}
	if (operand === '~' || operand.startsWith('~/')) {
		// #3567 review PRR-009: align the destructive-arm text model with the
		// W1 word-form grammar — `~`/`~/x` resolve to the same HOME landing
		// the write arm tracks instead of degrading to uncertain (the
		// over-block made wrapped destructive commands deny while the write
		// arm admitted the identical shape).
		const home = os.homedir();
		return path.resolve(home, operand === '~' ? '' : operand.slice(2));
	}
	if (dcIsDynamicChdirOperand(operand)) {
		return 'uncertain';
	}
	return path.resolve(cwd, operand);
}

function expandChdirInnerSegments(
	innerText: string,
	resolveFrom: string | 'uncertain',
	out: DcDestructiveSegmentContext[],
	depth = 0,
): void {
	// #3567 review PRR-004: bound the nested-wrapper recursion (the sibling
	// write path caps at DC_CHDIR_REWRITE_MAX_DEPTH); the old unbounded
	// expansion re-tokenized per level and measured 11s at 5,000 nested
	// `env -C` hops — a hot-path availability hazard. Past the cap the
	// remaining text degrades to the escaping sentinel (fail-closed).
	if (depth > DC_CHDIR_REWRITE_MAX_DEPTH) {
		out.push({
			segment: dcUnwrapWrappers(innerText),
			resolveFrom: 'uncertain',
		});
		return;
	}
	if (resolveFrom === 'uncertain') {
		// The context is already unresolvable: every sub-segment evaluates on
		// the sentinel.
		for (const sub of dcSplitSegments(dcUnwrapWrappers(innerText))) {
			out.push({ segment: sub, resolveFrom: 'uncertain' });
		}
		return;
	}
	const nested = matchChdirWrapperSegment(innerText);
	if (nested !== null) {
		if (nested.kind !== 'static') {
			// failClosed and uncertain nested wrappers both degrade the whole
			// inner context to the sentinel (failClosed carries no words).
			const innerWords = nested.kind === 'uncertain' ? nested.innerWords : [];
			expandChdirInnerSegments(
				shSerializeWords(innerWords),
				'uncertain',
				out,
				depth + 1,
			);
			return;
		}
		// Relative child cwds compose against the parent child cwd.
		expandChdirInnerSegments(
			shSerializeWords(nested.innerWords),
			path.resolve(resolveFrom, nested.dir),
			out,
			depth + 1,
		);
		return;
	}
	let current: string | 'uncertain' = resolveFrom;
	for (const sub of dcSplitSegments(dcUnwrapWrappers(innerText))) {
		out.push({ segment: sub, resolveFrom: current });
		current = evolveTextDirectoryCwd(sub, current);
	}
}

/**
 * Expand a command's chdir-bearing wrapper segments into destructive-arm
 * segments carrying an EVOLVING per-segment directory context (#3491 W2):
 * the wrapped command's rm/rmdir/del targets are relocated from the CHILD
 * cwd (and from the tracked evolution of any inner cd) to session-root
 * relative forms, so containment and safe-artifact judgment happen against
 * the real workspace. An unresolvable context (dynamic/expansion DIR, or an
 * inner directory mutation the W1 word-form rules cannot represent)
 * relocates to the escaping sentinel — any destructive pattern then denies.
 */
export function dcExpandDestructiveSegments(
	command: string,
	baseCwd: string,
): DcDestructiveSegmentContext[] {
	const out: DcDestructiveSegmentContext[] = [];
	for (const segment of dcSplitSegments(command)) {
		const match = matchChdirWrapperSegment(segment);
		if (match === null) {
			out.push({ segment, resolveFrom: null });
			continue;
		}
		if (match.kind === 'failClosed') {
			out.push({ segment: '', resolveFrom: 'uncertain' });
			continue;
		}
		if (match.kind === 'uncertain') {
			expandChdirInnerSegments(
				shSerializeWords(match.innerWords),
				'uncertain',
				out,
			);
			continue;
		}
		expandChdirInnerSegments(
			match.chdirInnerText ?? shSerializeWords(match.innerWords),
			path.resolve(baseCwd, match.dir),
			out,
		);
	}
	return out;
}

/**
 * Split a compound command into individual segments, splitting on:
 *   ; && || | newlines
 * Respects double-quoted strings (does not split inside quotes).
 * Returns array of trimmed non-empty segments.
 */
export function dcSplitSegments(cmd: string): string[] {
	const segments: string[] = [];
	let current = '';
	let inDoubleQuote = false;
	let inSingleQuote = false;
	// A bash comment (`#` at a word start, outside quotes) runs to the end of
	// the line, and the quotes in it are literal. Toggling on them let an
	// apostrophe in a comment swallow the next line, so `echo x # it's` then
	// a newline and `rm -rf ../x` hid the rm (PR #4160 round 2, addendum B3).
	// The comment text is still split like any other text — cmd.exe has no
	// `#` comment — so this only ever adds segments.
	let inComment = false;

	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i];
		const next = cmd[i + 1];

		if (inComment) {
			if (ch === '\n' || ch === '\r') inComment = false;
		} else if (
			ch === '#' &&
			!inDoubleQuote &&
			!inSingleQuote &&
			(i === 0 || /[\s;&|()]/.test(cmd[i - 1] ?? ''))
		) {
			inComment = true;
		}
		if (inComment) {
			if (ch === ';' || ch === '|' || ch === '&') {
				segments.push(current.trim());
				current = '';
				continue;
			}
			current += ch;
			continue;
		}

		// #3567 review P-A (backslash-quote desync): bash honors backslash
		// escapes OUTSIDE single quotes, and before `"` / `\` inside double
		// quotes — the old scanner toggled quote state on the escaped
		// character, so `echo '; rm -rf ../dist; echo '` desynced into one
		// phantom quoted segment and the destructive arm never saw the rm.
		if (!inSingleQuote && ch === '\\' && next !== undefined) {
			current += ch + next;
			i += 1;
			continue;
		}
		if (ch === '"' && !inSingleQuote) {
			inDoubleQuote = !inDoubleQuote;
			current += ch;
			continue;
		}
		if (ch === "'" && !inDoubleQuote) {
			inSingleQuote = !inSingleQuote;
			current += ch;
			continue;
		}

		if (!inDoubleQuote && !inSingleQuote) {
			// A `|` preceded by `>` is the CLOBBER redirect `>|`, not a pipe —
			// splitting there desynced the wrapper rewrite (`( … )` + bare
			// `src/f`) and admitted the out-of-workspace write at the session
			// cwd (final-critic round). No manual i bump: the loop's own i++
			// must stay the only advance or the following space is swallowed.
			if (ch === '|' && cmd[i - 1] === '>') {
				current += ch;
				continue;
			}
			// Check for && or ||
			if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
				segments.push(current.trim());
				current = '';
				i++; // skip second char
				continue;
			}
			// Single | (pipe) or ; or newline
			if (ch === '|' || ch === ';' || ch === '\n' || ch === '\r') {
				segments.push(current.trim());
				current = '';
				continue;
			}
			// Single & (background / command separator) — but NOT part of `&&`
			// (handled above) and NOT a POSIX fd-duplication redirect
			// (`2>&1`, `>&`, `&>`). Splitting an fd-redirect would corrupt the
			// command and make the guard reject legitimate commands, while a
			// destructive command after a lone `&` must NOT evade the
			// `^`-anchored matchers (issue #1778 H3).
			if (ch === '&' && next !== '&') {
				const prev = cmd[i - 1];
				const isFdRedirect = prev === '>' || next === '>';
				if (!isFdRedirect) {
					segments.push(current.trim());
					current = '';
					continue;
				}
			}
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments.filter((s) => s.length > 0);
}

/**
 * #3567 review PRR-003: report the first segment whose shell-family launcher
 * (`bash`/`sh`/`zsh`/`dash`, path-qualified spellings included) carries a
 * flag cluster the W4 walk cannot model. Ground truth: `bash -oc pipefail
 * 'payload'` EXECUTES the payload (the option cluster does not disable it),
 * but the uncertain walk leaves the payload invisible to every verb-anchored
 * destructive arm — the gate now denies on that uncertainty instead of
 * admitting an uninspectable tail. Returns null when no segment is affected.
 */
export function dcShellFlagClusterUncertain(command: string): string | null {
	for (const segment of dcSplitSegments(command)) {
		// Transparent execution prefixes do not change the payload semantics
		// (`env bash -oc …` still runs the payload) — unwrap them before the
		// head check or the deny channel is one spelling away from bypass.
		let text = segment;
		for (let i = 0; i < 8; i += 1) {
			const m = /^(?:command|exec|env)\s+/i.exec(text);
			if (!m) break;
			text = text.slice(m[0].length);
		}
		const head = /^(\S+)\s+([\s\S]+)$/.exec(text);
		if (!head) continue;
		const base = basenameAnySepLike(head[1] as string);
		const isShellFamily =
			base === 'bash' ||
			base === 'sh' ||
			base === 'zsh' ||
			base === 'dash' ||
			base === 'ksh' ||
			base.startsWith('ksh');
		if (!isShellFamily) continue;
		const walk = walkShellCommandFlags(shellSplitWords(head[2] as string));
		if (walk.kind === 'uncertain') return segment;
	}
	return null;
}

/**
 * #3567 review P-B: a MULTI-statement `sh -c` payload runs in a child shell
 * whose inner `cd` re-bases every LATER payload statement on a directory the
 * destructive arm cannot track (`bash -c 'cd ..; rm -rf x'` deletes the
 * PARENT's parent — the spliced-into-parent model judged `x` at the session
 * cwd). Returns true when the segment is a shell-family `-c` invocation
 * whose payload splits into more than one statement; its segments must be
 * evaluated with an uncertain child-cwd context (fail-closed).
 */
export function dcShellPayloadRunsIsolated(segment: string): boolean {
	const head = /^(\S+)\s+([\s\S]+)$/.exec(segment);
	if (!head) return false;
	const base = basenameAnySepLike(head[1] as string);
	if (base !== 'bash' && base !== 'sh' && base !== 'zsh' && base !== 'dash') {
		return false;
	}
	const walk = walkShellCommandFlags(shellSplitWords(head[2] as string));
	if (walk.kind !== 'payload' || walk.payload.trim() === '') return false;
	return dcSplitSegments(walk.payload).length > 1;
}

/**
 * Extract targets from an `rm` command whose leading option set requests
 * recursive or forced deletion. Accepts stacked short flags and long flags in
 * any leading order. Quoted targets remain one token. Returns null when the
 * segment is not a destructive rm form.
 */
export function dcExtractRecursiveRmTargets(segment: string): string[] | null {
	const tokens: string[] =
		segment.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) ?? [];
	// #3518 P-5 (class, final-critic round 1): tolerate leading
	// open-parens/braces — a parenthesized segment runs the same rm in a
	// POSIX subshell, whether the paren GLUES to the verb (`(rm`) or stands
	// alone (`( rm`). Index-based scan (parallel-review A5: token.shift() in
	// a while loop is quadratic on Node for delimiter-flooded segments —
	// 160k tokens ~24s; an index cursor is linear) — drop standalone
	// delimiter tokens, then strip a glued prefix from what remains.
	let start = 0;
	while (
		start < tokens.length &&
		tokens[start] !== undefined &&
		tokens[start].length > 0 &&
		/^[({\s]*$/.test(tokens[start])
	) {
		start += 1;
	}
	if (start < tokens.length && tokens[start] !== undefined) {
		tokens[start] = tokens[start].replace(/^[({\s]+/, '');
	}
	const verbTokens = tokens.slice(start);
	// #3539 W6 (RC-6): the verb is the command word bash actually resolves —
	// quote-removed / escape-decoded / basename-normalized for ABSOLUTE
	// path-qualified spellings (`\rm`, `"rm"`, `/bin/rm`,
	// `C:\Windows\system32\rm.exe`); `./rm` stays a project-local program.
	// Case-sensitive (POSIX `rm`): `RM` and `/bin/RM` do not match.
	// #3539 W6 review advisory 2: a trailing `.exe` (case-insensitive) is
	// stripped from the normalized verb — on Git Bash the bare `rm.exe` IS rm
	// (ground truth: `rm.exe FILE` deletes), and `/bin/rm.exe` matching rm is
	// the same over-match in the deny direction; `RM.exe` / `/bin/RM.exe`
	// keep their case and stay unmatched.
	const normalizedRmVerb = dcNormalizeVerbWord(verbTokens[0] ?? '').replace(
		/\.[Ee][Xx][Ee]$/,
		'',
	);
	// #3648 AC3 (D2): `xargs [flags] rm …` (also rmdir/unlink/shred) feeds
	// the verb STDIN-SUPPLIED targets — statically unknowable. Withdraw
	// fail-closed through the unconditional-refusal marker (the same shape
	// dcEvaluateRecursiveDeleteTargets rejects for brace refusals). xargs
	// getopt: value-taking short members {a d E e I L l n P s} consume a
	// glued tail or the next word; flags {0 r t x}; an unknown option scans
	// every remaining token (deny-direction).
	if (normalizedRmVerb === 'xargs' && verbTokens.length >= 2) {
		// e/l ride the optional-glued branch below, not this set.
		const XARGS_VALUE_SHORT = new Set(['a', 'd', 'E', 'I', 'L', 'n', 'P', 's']);
		const XARGS_FLAG_SHORT = new Set(['0', 'r', 't', 'x']);
		const XARGS_LONG_VALUE_DETACHED = new Set([
			'--arg-file',
			'--delimiter',
			'--max-args',
			'--max-procs',
			'--max-chars',
		]);
		// 4.5 review: GNU xargs --replace[=STR] takes an OPTIONAL GLUED
		// value only — bare --replace is a single-word flag (the glued form
		// rides the t.includes('=') branch above); advancing two words
		// skipped the real verb (`xargs --replace rm -rf` admitted).
		const XARGS_LONG_FLAG = new Set([
			'--null',
			'--no-run-if-empty',
			'--verbose',
			'--exit',
		]);
		const deleteVerbs = new Set(['rm', 'rmdir', 'unlink', 'shred']);
		const normalizeVerb = (w: string): string =>
			dcNormalizeVerbWord(w).replace(/\.[Ee][Xx][Ee]$/, '');
		let vi = 1;
		let unknownOption = false;
		while (vi < verbTokens.length) {
			const t = verbTokens[vi];
			if (t === undefined) break;
			if (t === '--') {
				vi += 1;
				break;
			}
			if (t.startsWith('--')) {
				if (XARGS_LONG_FLAG.has(t)) {
					vi += 1;
					continue;
				}
				if (t.includes('=')) {
					vi += 1;
					continue;
				}
				if (XARGS_LONG_VALUE_DETACHED.has(t)) {
					vi += 2;
					continue;
				}
				unknownOption = true;
				break;
			}
			if (t.startsWith('-') && t !== '-') {
				const members = t.slice(1);
				let consumedNext = false;
				let valueOption = false;
				for (let mi = 0; mi < members.length; mi++) {
					const ch = members[mi];
					if (ch === undefined) break;
					if (XARGS_FLAG_SHORT.has(ch)) continue;
					// 4.5 r2: GNU xargs `-e`/`-l` take OPTIONAL GLUED values
					// only (getopt `e::`, `l::`) — they never consume the
					// next word (consuming it swallowed the verb:
					// `xargs -e rm ../x` admitted on this arm).
					if (ch === 'e' || ch === 'l') {
						valueOption = true;
						break;
					}
					if (XARGS_VALUE_SHORT.has(ch)) {
						consumedNext = mi === members.length - 1;
						valueOption = true;
						break;
					}
					unknownOption = true;
					break;
				}
				if (unknownOption) break;
				// 4.5 review: a value-taking short option consumes its value
				// and the walk CONTINUES — breaking made the following flag
				// the "verb" (`xargs -n 5 -0 rm -rf` admitted on this arm
				// too).
				vi += valueOption ? (consumedNext ? 2 : 1) : 1;
				continue;
			}
			break;
		}
		if (unknownOption) {
			const hit = verbTokens.find(
				(w) => typeof w === 'string' && deleteVerbs.has(normalizeVerb(w)),
			);
			if (hit !== undefined) {
				return [`__swarm_brace_refusal__/xargs-fed ${normalizeVerb(hit)}`];
			}
			return null;
		}
		const fedVerb = verbTokens[vi];
		if (fedVerb !== undefined && deleteVerbs.has(normalizeVerb(fedVerb))) {
			return [`__swarm_brace_refusal__/xargs-fed ${normalizeVerb(fedVerb)}`];
		}
		return null;
	}
	// 4.6 final critic (rounds 1-2): a GNU-time wrapper hides the timed
	// command from the DESTRUCTIVE arm — under the DEFAULT config
	// (block_destructive on), recursive-rm targets are judged here, and
	// `time -o src/t sh -c "rm -rf ../y"` (also behind command/nice, also
	// `rm -rf /`) admitted because the write-side fix never fed this
	// extractor. Two-layer remedy: (1) peel launcher words + the time word
	// + its FULL GNU option grammar (value-taking -o F/-f F/--output
	// F/--format F and glued --output=F/-oF forms, argless -a -p -v -q
	// --quiet --append --portability --verbose, `--` ends options) and
	// re-run the extractor on the tail so an in-scope tail keeps its
	// scoped ADMIT (the 3572 N-02 pin); (2) FAIL CLOSED: when anything
	// about the tail is not statically resolvable — an UNKNOWN option, or
	// a tail the single-segment rm extractor cannot own (env/timeout/nice
	// after time, multi-statement or cd-bearing sh -c payloads, clustered
	// shell flags) yet still CONTAINS a recursive-rm spelling — withdraw
	// via the unconditional refusal marker.
	{
		const isTimeWord = (w: string): boolean => {
			const bare = w.replace(/^["'\\]+/, '').replace(/["']$/, '');
			// FB-019 (#3689 review): `gtime` is the GNU time binary name on
			// macOS/Homebrew coreutils (and a real executable, never the bash
			// keyword) — it must peel exactly like /usr/bin/time.
			return (
				bare === 'time' ||
				bare === 'gtime' ||
				/(^|\/|\\)time$/.test(bare) ||
				/(^|\/|\\)gtime$/.test(bare)
			);
		};
		let wi = 0;
		let sawTime = false;
		let unknownOption = false;
		// FB-002 (#3689 review): the peel is ITERATIVE — `time` heads, their
		// options, and the transparent launcher heads are all consumed in ONE
		// pass here. The previous design recursed per time-prefix (each level
		// re-tokenizing the shrinking tail), which made this synchronous
		// pre-execution hook O(n²) in command length (measured 2 ms → 13.9 s
		// at 111 KB). One recursion remains at the bottom of this block for
		// the final tail (the 3572 N-02 scoped-ADMIT path).
		// FB-009: the hop bound is the shared paranoid bound (the #3572 lesson
		// — 8 heads are machine-generatable); exhausting it with a peelable
		// head still in front fails closed below.
		let boundExhaustedWithHeadPeelable = false;
		for (let hop = 0; hop < DC_UNWRAP_PARANOID_BOUND; hop += 1) {
			const w = verbTokens[wi];
			if (w === undefined) break;
			const bare = w.replace(/^["'\\]+/, '').replace(/["']$/, '');
			if (bare === 'command' || bare === 'nohup') {
				wi += 1;
				continue;
			}
			if (bare === 'nice') {
				// FB-008: `nice` consumed the -n flag but NOT its value, so
				// 'nice -n 5 time …' left '5' as the tail head and the peel
				// stopped. Consume flag+value (detached) or the glued form.
				// Stage-B reviewer round 2 executed two more admissions:
				// glued '--adjustment=5' matched no branch, and 'nice -n -5'
				// refused the negative value at the startsWith('-') guard —
				// both stranded the peel before the time word.
				wi += 1;
				const nx = verbTokens[wi];
				if (nx === '-n' || nx === '-g' || nx === '--adjustment') {
					wi += 1; // the flag itself
					const val = String(verbTokens[wi] ?? '');
					if (/^[+-]?\d+$/.test(val)) {
						wi += 1; // numeric adjustment, INCLUDING negative
					} else if (val !== '' && !val.startsWith('-')) {
						wi += 1; // GNU rejects non-numeric, but the value is
						// positionally the next word either way
					}
				} else if (
					nx !== undefined &&
					(/^-[ng](\d+|-\d+)$/.test(nx) || nx.startsWith('--adjustment='))
				) {
					wi += 1; // glued -n5 / -n-5 / --adjustment=5
				} else if (nx !== undefined && /^[+-]?\d+$/.test(nx)) {
					wi += 1; // bare nice -5 / nice 5 adjustment
				}
				continue;
			}
			if (bare === 'env') {
				// FB-009: env heads hid the time word (the critic's
				// `env time -o … rm -rf ../outside` bypass). Peel env plus
				// leading assignments and its argless flags; an unknown env
				// option stops the peel and leaves the residue scan to fail
				// closed.
				wi += 1;
				while (wi < verbTokens.length) {
					const e = verbTokens[wi];
					if (e === undefined) break;
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(e)) {
						wi += 1;
						continue;
					}
					if (
						e === '-i' ||
						e === '--ignore-environment' ||
						e === '-0' ||
						e === '--null' ||
						e === '-v' ||
						e === '--debug' ||
						e === '--help' ||
						e === '--version'
					) {
						wi += 1;
						continue;
					}
					if (e === '--') {
						wi += 1;
						break;
					}
					break;
				}
				continue;
			}
			if (isTimeWord(w)) {
				sawTime = true;
				wi += 1;
				// GNU time option grammar (r2 critic: value-taking singles
				// MUST be tested before the argless class or an argless regex
				// shadows `-o` and leaves its FILE word as the tail head).
				while (wi < verbTokens.length) {
					const t = verbTokens[wi];
					if (t === undefined || t === '-') break;
					if (t === '--') {
						wi += 1; // end of options; the tail follows
						break;
					}
					if (!t.startsWith('-')) break;
					const body = t.replace(/^--?/, '');
					if (body === '') break;
					const isLong = t.startsWith('--');
					if (
						body === 'o' ||
						body === 'f' ||
						body === 'output' ||
						body === 'format'
					) {
						wi += isLong && body.includes('=') ? 1 : 2; // glued vs detached
						continue;
					}
					if (
						/^o./.test(body) ||
						/^f./.test(body) ||
						body.startsWith('output=') ||
						body.startsWith('format=')
					) {
						wi += 1; // glued -oF / -fF / --output=F / --format=F
						continue;
					}
					if (
						/^[apqv]+$/.test(body) ||
						body === 'quiet' ||
						body === 'append' ||
						body === 'portability' ||
						body === 'verbose' ||
						body === 'help' ||
						body === 'version'
					) {
						wi += 1;
						continue;
					}
					// r2 critic: an UNKNOWN option fails closed — the tail's
					// option boundary is unknowable, so any recursive-rm
					// spelling in the remaining words withdraws.
					unknownOption = true;
					break;
				}
				if (unknownOption) break;
				continue; // FB-002: keep peeling — a second time/launcher head
				// after the options is consumed in THIS pass, not by recursion.
			}
			break;
		}
		// FB-009: bound exhaustion WITH a still-peelable head in front (a
		// time/launcher chain beyond the shared bound) must not quietly return
		// "no targets" — the residue scan below withdraws recursive-rm shapes.
		{
			const stuck = verbTokens[wi];
			if (stuck !== undefined && sawTime) {
				const stuckBare = stuck.replace(/^["'\\]+/, '').replace(/["']$/, '');
				if (
					stuckBare === 'command' ||
					stuckBare === 'nohup' ||
					stuckBare === 'nice' ||
					stuckBare === 'env' ||
					isTimeWord(stuck)
				) {
					boundExhaustedWithHeadPeelable = true;
				}
			}
		}
		if (sawTime) {
			// Deny-direction residue scan (covers unknownOption and tails the
			// single-segment extractor cannot own): a recursive-rm spelling
			// anywhere in the remaining text withdraws. r3 critic: split on
			// SHELL SEPARATORS too (`true;rm`, `..&&rm`) and match recursive
			// flags CASE-INSENSITITVELY (`-R`, `-Rf`, `-fR` are recursive
			// in GNU rm; only the verb itself is case-sensitive).
			const residueHasRecursiveRm = (toks: string[]): boolean => {
				const joined = toks
					.map((t) =>
						typeof t === 'string' ? t.replace(/^["']|["']$/g, '') : '',
					)
					.join(' ');
				const words = joined.split(/[\s;&|()]+/);
				for (let k = 0; k < words.length; k++) {
					if (
						dcNormalizeVerbWord(words[k] ?? '').replace(
							/\.[Ee][Xx][Ee]$/,
							'',
						) !== 'rm'
					) {
						continue;
					}
					const flags = words.slice(k + 1).join(' ');
					if (
						/(^|\s)-[A-Za-z]*[rRf]/.test(flags) ||
						/--recursive/i.test(flags)
					) {
						return true;
					}
				}
				return false;
			};
			let rest = verbTokens.slice(wi);
			const headBare = (rest[0] ?? '')
				.replace(/^["'\\]+/, '')
				.replace(/["']$/, '');
			if (
				(headBare === 'sh' ||
					headBare === 'bash' ||
					headBare === 'zsh' ||
					headBare === 'dash' ||
					headBare.startsWith('ksh')) &&
				(rest[1] === '-c' || rest[1] === '-ec' || rest[1] === '-ce')
			) {
				const payload = rest[2];
				if (payload !== undefined) {
					rest = [payload];
				}
			}
			if (rest.length === 0) return null;
			if (
				(unknownOption || boundExhaustedWithHeadPeelable) &&
				residueHasRecursiveRm(rest)
			) {
				return ['__swarm_brace_refusal__/time-masked rm'];
			}
			// Peel-and-recurse for the clean shapes: the timed tail runs in
			// the current shell, so its targets get the SAME scoped evaluation
			// as an unmasked tail (the 3572 N-02 pin requires `cd src &&
			// /usr/bin/time -o r.txt rm -rf build` to ADMIT). The caller
			// evaluates the extracted targets with the OUTER segment's cwd
			// context. If the extractor cannot own the tail (env/timeout/nice
			// interposed, multi-statement payloads) yet the residue carries a
			// recursive rm, withdraw instead of returning null.
			const tailText = rest
				.map((tok) =>
					typeof tok === 'string' ? tok.replace(/^["']|["']$/g, '') : '',
				)
				.join(' ');
			const inner = dcExtractRecursiveRmTargets(tailText);
			if (inner !== null) return inner;
			if (residueHasRecursiveRm(rest)) {
				return ['__swarm_brace_refusal__/time-masked rm'];
			}
			return null;
		}
	}
	if (verbTokens.length < 2 || normalizedRmVerb !== 'rm') {
		return null;
	}
	tokens.length = 0;
	tokens.push(...verbTokens);

	// PRR-010: a trailing `)` stays glued to the LAST operand of a
	// parenthesized segment (`(rm -rf dist)` extracted `dist)`), so strip
	// trailing close-paren delimiters and drop standalone delimiter tokens —
	// the allowlisted safe form `(rm -rf dist)` must extract `dist`, and the
	// blocked reason for `(rm -rf ../../outside)` must name the real target.
	// #3569 residual 1: `}` is NOT stripped — a trailing brace is
	// brace-expansion syntax (`rm -f src/{a,../esc}` used to extract the
	// mangled `src/{a,../esc`) and must survive to the expansion step below;
	// a stray unmatched `}` is a literal filename character for bash and
	// judging it verbatim is the faithful behavior.
	for (let i = 1; i < tokens.length; i += 1) {
		tokens[i] = tokens[i].replace(/[)]+$/, '');
	}
	const delimStripped = tokens.filter((t) => t.length > 0);
	tokens.length = 0;
	tokens.push(...delimStripped);
	if (
		tokens.length < 2 ||
		dcNormalizeVerbWord(tokens[0] ?? '').replace(/\.[Ee][Xx][Ee]$/, '') !== 'rm'
	)
		return null;

	// PR #3615 feedback PRR-002 (delta round): decode the operand/option
	// tokens into the words bash hands rm — matching quote pairs removed and
	// backslash escapes honored — SOLELY for the option/target
	// classification. The DECODED array feeds parseRmOptionTokens so a
	// quoted destructive flag (`rm "-rf" x`, `rm '-rf' x`) and an
	// escape-decoded one (`rm \-rf x`) classify identically to the
	// detector's quote-removed AST words (previously: an option to the
	// detector, a target to this extractor — no layer owned the shape and
	// the protected-.git, filesystem-root, and allowlist guards were all
	// defeated). The RAW tokens stay authoritative for brace handling:
	// expandBraceRaw is quote-aware (#3569 4.5 review — a QUOTED brace
	// `rm -f 'src/{a,b}'` stays literal because bash quote-removal hides
	// the braces from expansion), and decoding first would destroy that
	// context (delta-review round 2: benign quoted in-scope literal deletes
	// flipped ADMIT → DENY). The verb word stays normalized through
	// dcNormalizeVerbWord (basename/.exe handling) above.
	const decodedTokens = tokens.map((token) =>
		token === undefined ? token : dcDecodeShellWord(token),
	);

	// #3591 ABSORB (Fix 6b): GNU getopt permutation — options may appear
	// AFTER operands, so the old leading-token-only flag read missed
	// `rm foo -rf ../../outside` (returned null while `rm -rf foo
	// ../../outside` extracted both targets). Two-pass parse shared with the
	// detector's non-destructive rm arm (parseRmOptionTokens): pass 1
	// collects ALL option tokens anywhere before `--` and classifies the
	// recursive/forced ones; pass 2 extracts every remaining token as a
	// target. A late-flag rm is therefore treated as recursive
	// (fail-closed). No POSIXLY_CORRECT detection (fail-closed per the
	// #3591 ABSORB decision).
	const rmParse = parseRmOptionTokens(decodedTokens.slice(1));
	const destructive = rmParse.destructive;
	const rmTargetTokens = rmParse.targetIndices.map(
		(idx) => tokens[idx + 1] ?? '',
	);
	// #3569 residual 1: a target word carrying an unquoted brace region is
	// destructive REGARDLESS of the recursive/forced flag state — real bash
	// expands `src/{a,../esc}` and deletes BOTH branches (no -r/-f needed),
	// and the flagless spelling is exactly the reported evasion. A flagless
	// rm with only literal single targets keeps today's behavior (a
	// different, separately-tracked coverage class).
	if (!destructive) {
		const braceBorne = rmTargetTokens.some(
			(t) => expandBraceRaw(t).kind !== 'none',
		);
		if (!braceBorne) return null;
	}

	// #3569 residual 1 + W8 parity: expand brace regions on the target words
	// (ALL branches — the conservative superset; an escaping branch denies).
	// A dynamic/refused expansion (nested braces, ranges beyond the cap,
	// expansion-bearing branches) withdraws fail-closed via the synthetic
	// marker target — dcEvaluateRecursiveDeleteTargets rejects the marker
	// prefix UNCONDITIONALLY (PRR-001: evaluated as an ordinary path it was
	// scope-contingent, admitting workspace-escaping deletes under a
	// marker-covering scope).
	const out: string[] = [];
	for (const target of rmTargetTokens) {
		// #3569 4.5 review: expand on the RAW token — expandBraceRaw is
		// quote-aware, so a QUOTED brace (`rm -f 'src/{a,b}'`) stays LITERAL
		// (bash-true); dequoting first wrongly expanded quoted literals.
		const expansion = expandBraceRaw(target);
		if (expansion.kind === 'branches') {
			out.push(...expansion.branches);
		} else if (expansion.kind === 'dynamic') {
			out.push(`__swarm_brace_refusal__/${target}`);
		} else {
			out.push(target.replace(/^(["'])|(["'])$/g, ''));
		}
	}
	return out;
}

/**
 * Returns true if a path string contains unexpanded environment variable
 * references that we cannot resolve at check time.
 */
export function dcHasUnresolvableVars(p: string): boolean {
	// %VAR% (cmd.exe), $VAR or ${VAR} or $env:VAR (PS/bash)
	return /(%[A-Za-z_][A-Za-z0-9_]*%|\$\{?[A-Za-z_]|\$env:)/i.test(p);
}

/**
 * Returns true if the path looks like a remote/network filesystem path.
 */
export function dcIsRemotePath(p: string): boolean {
	return DC_REMOTE_PREFIXES.some((pfx) => p.startsWith(pfx));
}

/**
 * Walk from target path up to (but not beyond) cwd using synchronous lstat,
 * checking each ancestor for symlinks, junctions, or reparse points.
 *
 * Returns a block reason string if a suspicious ancestor is found, null otherwise.
 * Skips silently on ENOENT (target does not exist — nothing to delete).
 * Fails closed on unexpected lstat errors.
 */
export function dcLstatAncestorWalk(
	targetPath: string,
	cwd: string,
): string | null {
	// Normalize separators to the platform convention
	const normalizedTarget = path.resolve(cwd, targetPath);
	const normalizedCwd = path.resolve(cwd);

	// Collect ancestor chain from target up to (and including) cwd
	const ancestors: string[] = [];
	let current = normalizedTarget;
	while (true) {
		const rel = path.relative(normalizedCwd, current);
		if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
			break;
		ancestors.push(current);
		if (rel === '') break;
		const parent = path.dirname(current);
		if (parent === current) break; // filesystem root
		current = parent;
	}

	for (const ancestor of ancestors) {
		let stat: ReturnType<typeof fsSync.lstatSync> | null = null;
		try {
			stat = fsSync.lstatSync(ancestor);
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') {
				// Target does not exist — nothing to delete at this point
				// Continue upward: a missing leaf may still sit below an existing
				// symlink/junction ancestor (issue #2096).
				continue;
			}
			// Unexpected error (EPERM, EACCES, etc.) — fail closed
			return `lstat failed on "${dcSafeDiagnosticValue(ancestor)}": ${dcSafeDiagnosticValue(String(err))} — refusing to allow destructive operation on unverifiable path`;
		}

		if (stat.isSymbolicLink()) {
			return `BLOCKED: "${dcSafeDiagnosticValue(ancestor)}" is a symlink/junction — deleting recursively through it would destroy the link target. Use platform-specific junction deletion (fsutil reparsepoint delete, Remove-Item without -Recurse) instead.`;
		}
	}

	return null; // all clear
}

/**
 * Given a set of raw target strings from a destructive command, apply:
 * 1. Unresolvable-var check (fail closed)
 * 2. Safe-target allowlist check (allow through)
 * 3. Remote filesystem check (block)
 * 4. Unconditional system-path block
 * 5. lstat ancestor walk (block on symlink/junction in chain)
 *
 * Returns a block reason string or null if targets are acceptable.
 */
export function dcValidateTargets(
	targets: string[],
	cwd: string,
): string | null {
	for (const raw of targets) {
		const t = raw.trim().replace(/^["']|["']$/g, '');
		if (!t || t === '.') continue;

		// Check for unexpanded vars — fail closed (cannot verify safety)
		if (dcHasUnresolvableVars(t)) {
			return `BLOCKED: Destructive command targets path with unexpanded variable "${dcSafeDiagnosticValue(t, 160)}" — cannot verify safety. Resolve variables before using destructive operations.`;
		}

		// Check remote filesystem prefixes
		if (dcIsRemotePath(t)) {
			return `BLOCKED: Destructive command targets remote/network filesystem path "${dcSafeDiagnosticValue(t)}" — refusing to execute remote destructive operations.`;
		}

		// UNC path \\server\share or extended \\?\
		if (/^\\\\/.test(t)) {
			return `BLOCKED: Destructive command targets UNC path "${dcSafeDiagnosticValue(t)}" — UNC paths in destructive operations are not allowed.`;
		}

		// lstat ancestor walk: MUST run before safe-target allowlist.
		// An LLM can create a junction named "node_modules" (or "dist", etc.) pointing to
		// important data, then run "rm -rf node_modules". Without this check, the safe-target
		// allowlist would permit the deletion — this is the K2.6 incident mechanism replayed
		// with a safe-named junction.
		const filesystemTarget = t.replace(/[\\/]+/g, path.sep);
		const lstatBlock = dcLstatAncestorWalk(filesystemTarget, cwd);
		if (lstatBlock) return lstatBlock;

		// Safe bare-name targets (after lstat confirms no junction/symlink): skip path checks
		const basename = path.basename(filesystemTarget);
		if (dcPathComponents(t).length === 1 && DC_SAFE_TARGETS.has(basename)) {
			continue; // Allowed — lstat confirmed no junction/symlink in ancestor chain
		}

		// Filesystem roots — unconditional block
		if (DC_FS_ROOTS.has(t) || DC_FS_ROOTS.has(t.replace(/\//g, '\\'))) {
			return `BLOCKED: Destructive command targets filesystem root "${dcSafeDiagnosticValue(t)}"`;
		}

		// Absolute path: check against blocked system prefixes
		if (path.isAbsolute(t) || /^[A-Za-z]:/.test(t)) {
			for (const blocked of DC_BLOCKED_ABSOLUTE_PREFIXES) {
				if (t.startsWith(blocked)) {
					return `BLOCKED: Destructive command targets system path "${dcSafeDiagnosticValue(t)}" which is under protected prefix "${dcSafeDiagnosticValue(blocked)}"`;
				}
			}
		}
	}
	return null;
}

export interface DcVerifiedScope {
	bindingId: string;
	generationId: string;
	files: string[];
}

export type DcRecursiveDeleteDecision =
	| {
			allowed: true;
			kind: 'bare-safe-artifact' | 'scoped-nested-safe-artifact';
			targets: string[];
	  }
	| {
			allowed: false;
			code:
				| 'DESTRUCTIVE_TARGET_INVALID'
				| 'DESTRUCTIVE_TARGET_PROTECTED'
				| 'DESTRUCTIVE_TARGET_OUTSIDE_WORKSPACE'
				| 'DESTRUCTIVE_TARGET_NOT_SAFE_ARTIFACT'
				| 'DESTRUCTIVE_TARGET_SCOPE_REQUIRED'
				| 'DESTRUCTIVE_TARGET_OUT_OF_SCOPE';
			reason: string;
	  };

function dcIsUntrustedCodePoint(codePoint: number): boolean {
	return (
		codePoint <= 0x1f ||
		(codePoint >= 0x7f && codePoint <= 0x9f) ||
		(codePoint >= 0x202a && codePoint <= 0x202e) ||
		(codePoint >= 0x2066 && codePoint <= 0x2069)
	);
}

function dcHasUntrustedText(value: string): boolean {
	return Array.from(value).some((character) =>
		dcIsUntrustedCodePoint(character.codePointAt(0) ?? 0),
	);
}

function dcPathComponents(value: string): string[] {
	return value.replace(/\\/g, '/').split('/').filter(Boolean);
}

/**
 * #3616 D13: bounded, control-neutralized diagnostic rendering DELEGATES to the
 * canonical sanitizeDiagnosticText (code-point-safe truncation; the canonical
 * also neutralizes the bidi marks the old local scanner missed). The local
 * `?`-replacement semantics are preserved via the canonical's own replacement;
 * no separate sanitizer implementation remains in this module.
 */
function dcSafeDiagnosticValue(value: string, maxLength = 512): string {
	return sanitizeDiagnosticText(value, maxLength);
}

/**
 * #3616 D11: platform-parameterized protected-component compare. darwin folds
 * case (macOS default filesystems are case-insensitive; on case-sensitive
 * volumes this only over-denies — fail-closed). Other platforms stay exact.
 * dcComponentEquals delegates with process.platform so the production call
 * sites inherit the platform behavior; the exported form exists for the seam.
 */
export function dcProtectedComponentEqualsForPlatform(
	platform: NodeJS.Platform,
): (left: string, right: string) => boolean {
	if (platform === 'win32' || platform === 'darwin') {
		return (left: string, right: string) =>
			left.toLowerCase() === right.toLowerCase();
	}
	return (left: string, right: string) => left === right;
}

function dcComponentEquals(left: string, right: string): boolean {
	return dcProtectedComponentEqualsForPlatform(process.platform)(left, right);
}

function dcScopeContains(scopeEntry: string, target: string): boolean {
	const normalize = (value: string): string => {
		const normalized = path.posix
			.normalize(value.replace(/\\/g, '/'))
			.replace(/^\.\//, '')
			.replace(/\/$/, '');
		return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
	};
	const scope = normalize(scopeEntry);
	const candidate = normalize(target);
	return candidate === scope || candidate.startsWith(`${scope}/`);
}

/**
 * Evaluate recursive-delete targets as one atomic set.
 *
 * Bare safe artifact names remain statically allowable after common target
 * validation. Nested targets require an allowlisted final component and a
 * resolver-produced active binding identity covering the target. Arbitrary
 * in-scope directories are never exempt, and `.git`/`.swarm` are protected at
 * every depth.
 */
export function dcEvaluateRecursiveDeleteTargets(input: {
	targets: string[];
	cwd: string;
	verifiedScope?: DcVerifiedScope;
}): DcRecursiveDeleteDecision {
	if (input.targets.length === 0) {
		return {
			allowed: false,
			code: 'DESTRUCTIVE_TARGET_INVALID',
			reason: 'BLOCKED: Recursive delete has no statically verifiable target.',
		};
	}

	const commonBlock = dcValidateTargets(input.targets, input.cwd);
	if (commonBlock) {
		return {
			allowed: false,
			code: 'DESTRUCTIVE_TARGET_INVALID',
			reason: commonBlock,
		};
	}

	// #3590 feedback (PRR-001, swarm-pr-review + 2-pass critic): the
	// synthetic refusal marker from the brace-expansion refusal path is a
	// SIGNAL, never a real filename — but evaluated as an ordinary
	// workspace-relative target its token basename passed DC_SAFE_TARGETS
	// and a scope entry covering the marker prefix passed containment, so
	// `rm -rf {a..c}/node_modules` was ADMITTED (base denied; real bash
	// deletes workspace-escaping directories) with the audit trail showing
	// only the synthetic token. Reject the prefix UNCONDITIONALLY, before
	// scope/basename evaluation — fail closed regardless of scope.
	for (const target of input.targets) {
		// #4160 F-8: the unresolved-chdir sentinel is a synthetic marker, never
		// a real filename — evaluate it before the phase-one traversal check,
		// which would otherwise deny with the internal synthetic path quoted
		// in the message ("contains traversal") and leak the sentinel.
		if (target.includes(`${DC_UNRESOLVED_CHDIR_SENTINEL}/`)) {
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_INVALID',
				reason:
					"BLOCKED: Recursive delete target is not statically resolvable — the wrapped command's working directory is uncertain (refused dynamically, not a resolvable filename).",
			};
		}
		if (target.includes('__swarm_brace_refusal__/')) {
			// FB-016 (#3689 review): the refusal reason must name the ACTUAL
			// unknowable composition. The xargs-fed and time-masked markers
			// ride this channel but carry no brace expansion (and the fed
			// verb may be non-recursive `rmdir`/`unlink`/`shred`) — a brace
			// diagnosis sent operators chasing a nonexistent brace. The
			// original brace wording stays byte-identical for genuine brace
			// markers (explain mirror + audit consumers share this evaluator).
			const suffix = target.split('__swarm_brace_refusal__/')[1] ?? '';
			const refusalDetail = suffix.startsWith('xargs-fed ')
				? `BLOCKED: "${dcSafeDiagnosticValue(suffix)}" runs with stdin-supplied operands under xargs — its targets are not statically resolvable (refused dynamically, not a resolvable filename).`
				: suffix.startsWith('time-masked ')
					? 'BLOCKED: Recursive delete is masked behind a time wrapper the option grammar cannot statically resolve (refused dynamically, not a resolvable filename).'
					: 'BLOCKED: Recursive delete target carries an unresolvable brace expansion (refused dynamically, not a resolvable filename).';
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_INVALID',
				reason: refusalDetail,
			};
		}
	}

	// #3591 ABSORB (Fix 6c): TWO-PHASE evaluation. Phase 1 runs the
	// pre-allowlist checks (per-target traversal/invalid, then protected
	// .git/.swarm components, then workspace containment — the CURRENT
	// per-target order) over EVERY target FIRST; phase 2 evaluates the
	// allowlist and nested-scope rules over the survivors. Both
	// `rm -rf foo ../../outside` and `rm foo -rf ../../outside` (the GNU
	// permutation form Fix 6b now extracts) then fail phase 1 on
	// ../../outside and the denial NAMES the escaping target instead of the
	// first non-allowlisted operand.
	interface PhaseOneTarget {
		target: string;
		safeTarget: string;
		components: string[];
		resolved: string;
		relative: string;
	}
	const survivors: PhaseOneTarget[] = [];
	for (const raw of input.targets) {
		const target = raw.trim().replace(/^['"]|['"]$/g, '');
		const safeTarget = dcSafeDiagnosticValue(target);
		if (
			!target ||
			target === '.' ||
			dcHasUntrustedText(target) ||
			dcPathComponents(target).includes('..')
		) {
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_INVALID',
				reason: `BLOCKED: Recursive delete target "${safeTarget}" is empty, the workspace root, contains traversal, or contains control characters.`,
			};
		}

		const components = dcPathComponents(target);
		if (
			components.some(
				(component) =>
					dcComponentEquals(component, '.git') ||
					dcComponentEquals(component, '.swarm'),
			)
		) {
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_PROTECTED',
				reason: `BLOCKED: Recursive delete target "${safeTarget}" contains protected .git or .swarm state.`,
			};
		}

		// Shell syntax can carry either slash on every host (cmd commands may be
		// inspected on POSIX and POSIX forms on Windows). Normalize both before
		// filesystem operations so security decisions are host-independent.
		const filesystemTarget = target.replace(/[\\/]+/g, path.sep);
		const resolved = path.resolve(input.cwd, filesystemTarget);
		const relative = path.relative(path.resolve(input.cwd), resolved);
		if (
			relative === '' ||
			relative === '..' ||
			relative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relative)
		) {
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_OUTSIDE_WORKSPACE',
				reason: `BLOCKED: Recursive delete target "${safeTarget}" is not strictly contained by the workspace.`,
			};
		}

		survivors.push({ target, safeTarget, components, resolved, relative });
	}

	const normalizedTargets: string[] = [];
	let hasNested = false;
	for (const { safeTarget, components, resolved, relative } of survivors) {
		const basename = path.basename(resolved);
		if (!DC_SAFE_TARGETS.has(basename)) {
			return {
				allowed: false,
				code: 'DESTRUCTIVE_TARGET_NOT_SAFE_ARTIFACT',
				reason: `BLOCKED: Recursive delete target "${safeTarget}" is not an allowlisted build/cache artifact.`,
			};
		}

		const normalizedRelative = relative.replace(/\\/g, '/');
		const isBare = components.length === 1;
		if (!isBare) {
			hasNested = true;
			if (
				!input.verifiedScope?.bindingId ||
				!input.verifiedScope.generationId
			) {
				return {
					allowed: false,
					code: 'DESTRUCTIVE_TARGET_SCOPE_REQUIRED',
					reason: `BLOCKED: Nested safe artifact "${safeTarget}" requires a verified active coder scope binding.`,
				};
			}
			if (
				!input.verifiedScope.files.some((entry) =>
					dcScopeContains(entry, normalizedRelative),
				)
			) {
				return {
					allowed: false,
					code: 'DESTRUCTIVE_TARGET_OUT_OF_SCOPE',
					reason: `BLOCKED: Nested safe artifact "${safeTarget}" is outside the verified active coder scope.`,
				};
			}
		}
		normalizedTargets.push(normalizedRelative);
	}

	return {
		allowed: true,
		kind: hasNested ? 'scoped-nested-safe-artifact' : 'bare-safe-artifact',
		targets: normalizedTargets,
	};
}

/**
 * The link-creation check on the command with its backticks KEPT (#4065).
 * The gate and the explain service run dcCheckJunctionCreation on segments of
 * dcNormalizeCommand output, which strips every backtick pair, so a POSIX
 * command substitution target (`ln -s \`echo /etc\` l`) reaches the check as
 * a literal in-cwd word. This pass builds the backtick-kept form's segment
 * set with dcCollectSegmentOccurrences, the builder the gate and explain
 * use, so it sees the same process-substitution bodies, chdir expansions,
 * and `time -o` tails, and runs the same check on each segment. It is
 * additive: callers block if either pass blocks. An unwrap past the
 * inspection bound in the kept form fails closed. Returns null when the
 * command has no backtick (both forms are then identical).
 */
export function dcCheckJunctionCreationBacktickForm(
	rawCommand: string,
	cwd: string,
): string | null {
	if (!rawCommand.includes('`')) return null;
	const kept = dcNormalizeCommand(rawCommand, { keepBackticks: true });
	const collected = dcCollectSegmentOccurrences(kept, cwd);
	// Decode an escaped item type only when no POSIX substitution is possible.
	const decodeTypeEscapes = kept.split('`').length === 2;
	if (collected.depthFailure !== null) {
		return `BLOCKED: Junction/symlink creation could not be verified: with its backticks kept, the command nests shell wrappers past the inspection bound (${DC_UNWRAP_PARANOID_BOUND}) — rejecting for safety`;
	}
	for (const occurrence of collected.occurrences) {
		const seg = occurrence.segment.trim();
		if (!seg) continue;
		const block = dcCheckJunctionCreation(seg, cwd, { decodeTypeEscapes });
		if (block) return block;
	}
	return null;
}

/** Options for dcCheckJunctionCreation. */
export interface DcJunctionCheckOptions {
	/**
	 * Decode PowerShell backtick escapes in a New-Item item type (see
	 * dcPowerShellTypeValue). Only the backtick-kept pass sets it.
	 */
	decodeTypeEscapes?: boolean;
	/** A command-level `$PSDefaultParameterValues` New-Item ItemType value. */
	psDefaultItemType?: string;
	/** Piped property hashtable ItemType and Value captured across segments. */
	pipedItemType?: string;
	pipedItemTarget?: string;
}

/** One segment the destructive arms evaluate, with its directory context. */
export interface DcSegmentOccurrence {
	segment: string;
	/**
	 * null: the session cwd. A path: the child cwd of a chdir wrapper;
	 * 'uncertain': a child cwd the model cannot track (fail closed).
	 */
	resolveFrom: string | 'uncertain' | null;
	junctionOptions?: DcJunctionCheckOptions;
}

/** An unwrap that exceeded the inspection bound; the caller denies. */
export interface DcUnwrapDepthFailure {
	/** The whole command, one top-level segment, or a procsub body. */
	at: 'command' | 'segment' | 'procsub-body';
	shCWithdrawal: boolean;
	/** #4160 S-01: optional honest rejection reason (e.g. nested substitution); falls back to the generic wrapper-nesting message when unset. */
	reason?: string;
}

/**
 * The segment set the destructive arm of the gate and the explain service
 * evaluate (shared so the two, and the #4065 backtick-kept link pass, cannot
 * drift). Returns at the first unwrap past the inspection bound, with
 * `depthFailure` set, in the order the gate denies: the whole command, each
 * top-level segment, then each process-substitution body.
 *
 * The set is the union of, deduplicated per (context, segment):
 * - the top-level segments, the unwrapped command's segments, and each
 *   segment's own unwrap (session cwd);
 * - #3491 W2: chdir-wrapper expansions, each with its own evolving context;
 * - #3569: process-substitution bodies (`>(...)`, `<(...)`), their unwraps
 *   and chdir expansions, all 'uncertain' (scanned on the command with
 *   provably inert quoted-heredoc bodies neutralized, #3761);
 * - #3567 P-B: the payload segments of a multi-statement `sh -c` that runs
 *   in a child shell, 'uncertain';
 * - #3572 N-02: a GNU `time -o FILE` segment's timed tail (session cwd);
 * - #3616: the rewritten sub-segments of a withdrawal rewrite that is
 *   uncertain or carries the unresolved-cd sentinel, 'uncertain'.
 */
export const DC_SUBST_RECURSION_CAP = 8;
export const DC_SUBST_MAX_CANDIDATES = 64;

/**
 * Index of the backtick that closes an old-style substitution whose body
 * starts at `from`, or -1. Bash ends the body at the FIRST unescaped
 * backtick: quotes, parentheses and `$(` inside the body do not nest
 * (executed: `` `echo "a`"b" `` ends the body at the second backtick, and
 * `` `echo $(echo `x`)` `` ends it at the backtick before `x`). Only a
 * backslash escapes the next character. Tracking quotes or parentheses here
 * made the scanner miss the closer bash uses and drop the body, so
 * `` echo "`echo "("; rm -rf ../x`" `` was allowed (PR #4160, C-1).
 */
function dcBacktickBodyEnd(s: string, from: number): number {
	for (let j = from; j < s.length; j += 1) {
		if (s[j] === '\\') {
			j += 1;
			continue;
		}
		if (s[j] === '`') return j;
	}
	return -1;
}

/**
 * Bash removes one level of backslash escaping from an old-style
 * substitution body before it re-parses it: a backslash keeps its literal
 * meaning except before `$`, a backtick or a backslash. The de-escaped body
 * is what bash executes, so a nested `` \`rm …\` `` becomes a live
 * substitution the next scan finds (`` echo `echo \`rm -rf X\`` `` runs the
 * inner rm). This replaces the refusal of every body holding an escaped
 * backtick, which also refused `$( … \` … )` bodies where the escaped
 * backtick is a plain literal character (PR #4160, FP-01).
 */
function dcDeescapeBacktickBody(body: string): string {
	return body.replace(/\\([\\`$])/g, '$1');
}

/** Whether index `j` of `s` starts a word (a shell comment position). */
function dcAtWordStart(s: string, j: number, bodyStart: number): boolean {
	return j === bodyStart || /[\s;&|()]/.test(s[j - 1] ?? '');
}

/** Bound on the here-document opener text examined at one `<<`. */
const DC_HEREDOC_OPENER_WINDOW = 512;

/**
 * Index of the `)` that closes a `$(` whose body starts at `from`, or -1.
 * Modeled on how bash parses a command substitution: single quotes are
 * literal, a double quote opens a context in which `(` and `)` do not count
 * but `$(` opens a NEW command context (with its own quotes), a backtick
 * span is skipped whole, a `#` at a word start comments out the rest of the
 * line, and a here-document body is skipped up to its delimiter line.
 * Counting `(` or `'` inside a double quote (the previous scanner) missed
 * the closer bash uses and dropped the body: `echo "$(echo "("; rm -rf
 * ../x)"` was allowed (PR #4160, C-1). A single-quoted span is skipped to
 * its closing quote before any backslash in it is read, so `'x\'` cannot
 * swallow the closer (PR #4160 re-gate FB-07), and an apostrophe inside a
 * double-quoted span is literal, never a quote opener (closeout FC-2).
 * Iterative (an explicit context stack), so a deep nest cannot exhaust the
 * call stack.
 */
function dcDollarParenBodyEnd(s: string, from: number): number {
	const stack: Array<{ dq: boolean; depth: number }> = [
		{ dq: false, depth: 1 },
	];
	const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
	for (let j = from; j < s.length; j += 1) {
		const c = s[j];
		const top = stack[stack.length - 1] as { dq: boolean; depth: number };
		if (c === '\\') {
			j += 1;
			continue;
		}
		if (c === '`') {
			const close = dcBacktickBodyEnd(s, j + 1);
			if (close < 0) return -1;
			j = close;
			continue;
		}
		if (c === '$' && s[j + 1] === '(') {
			stack.push({ dq: false, depth: 1 });
			j += 1;
			continue;
		}
		if (top.dq) {
			if (c === '"') stack.pop();
			continue;
		}
		if (c === "'") {
			const close = s.indexOf("'", j + 1);
			if (close < 0) return -1;
			j = close;
			continue;
		}
		if (c === '"') {
			stack.push({ dq: true, depth: 0 });
			continue;
		}
		if (c === '#' && dcAtWordStart(s, j, from)) {
			const eol = s.indexOf('\n', j);
			if (eol < 0) return -1;
			j = eol - 1;
			continue;
		}
		if (c === '<' && s[j + 1] === '<' && s[j + 2] !== '<') {
			const opener =
				/^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"]+))/.exec(
					s.slice(j, j + DC_HEREDOC_OPENER_WINDOW),
				);
			if (opener) {
				heredocs.push({
					delimiter: opener[2] ?? opener[3] ?? opener[4] ?? '',
					stripTabs: opener[1] === '-',
				});
				j += opener[0].length - 1;
			} else {
				j += 1;
			}
			continue;
		}
		if (c === '\n' && heredocs.length > 0) {
			// The pending here-document bodies start on the next line; each
			// runs to the first line that equals its delimiter.
			let lineStart = j + 1;
			for (const doc of heredocs) {
				for (;;) {
					if (lineStart > s.length) return -1;
					const eol = s.indexOf('\n', lineStart);
					const lineEnd = eol < 0 ? s.length : eol;
					const line = s.slice(lineStart, lineEnd);
					lineStart = lineEnd + 1;
					const compared = doc.stripTabs ? line.replace(/^\t+/, '') : line;
					if (compared === doc.delimiter) break;
				}
			}
			heredocs.length = 0;
			j = lineStart - 2;
			continue;
		}
		if (c === '(') top.depth += 1;
		else if (c === ')') {
			top.depth -= 1;
			if (top.depth === 0) {
				stack.pop();
				if (stack.length === 0) return j;
			}
		}
	}
	return -1;
}

/**
 * Extract executable command substitutions, excluding single-quoted text.
 * An opener with no closer the scanner can find contributes the rest of the
 * command as its body: analysing more text only adds checks, while dropping
 * the body (the previous behaviour) hid whatever bash runs inside it.
 */
/**
 * `command` with every top-level `$( … )` and backtick span replaced by `_`,
 * or null when it has none (or one is unterminated). `dcSplitSegments` does
 * not know substitutions, so `X=$(echo a; echo b) rm -rf ../x` split inside
 * the `$( … )` and the rm sat in a segment led by `echo b)`. Splitting the
 * blanked text gives `X=_ rm -rf ../x`, which the assignment peel reaches
 * (PR #4160 round 2, F2). The bodies themselves are still collected by
 * {@link dcSubstitutionBodies}.
 */
function dcBlankSubstitutions(command: string): string | null {
	let out = '';
	let changed = false;
	let quote: '' | "'" | '"' = '';
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] as string;
		if (quote === "'") {
			if (ch === "'") quote = '';
			out += ch;
			continue;
		}
		if (ch === '\\' && i + 1 < command.length) {
			out += ch + command[i + 1];
			i += 1;
			continue;
		}
		if (ch === '"') quote = quote === '"' ? '' : '"';
		else if (ch === "'" && quote === '') quote = "'";
		if (ch === '$' && command[i + 1] === '(') {
			const end = dcDollarParenBodyEnd(command, i + 2);
			if (end < 0) return null;
			out += '_';
			changed = true;
			i = end;
			continue;
		}
		if (ch === '`') {
			const end = dcBacktickBodyEnd(command, i + 1);
			if (end < 0) return null;
			out += '_';
			changed = true;
			i = end;
			continue;
		}
		out += ch;
	}
	return changed ? out : null;
}

function dcSubstitutionBodies(command: string): string[] {
	const bodies: string[] = [];
	let quote: '' | "'" | '"' = '';
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		// Inside single quotes a backslash is literal (POSIX), not an escape —
		// the escape skip must come AFTER the single-quote check, or `'x\\'`
		// swallows its closing quote and treats the closing quote as content
		// (PR #4160, UIB-01).
		if (quote === "'") {
			if (ch === "'") quote = '';
			continue;
		}
		if (ch === '\\' && i + 1 < command.length) {
			i += 1;
			continue;
		}
		if (ch === '"') {
			quote = quote === '"' ? '' : '"';
			continue;
		}
		if (ch === "'" && quote === '') {
			// A single quote opens a quoted span only from the UNQUOTED state.
			// Inside double quotes an apostrophe is literal (bash), so entering
			// single-quote mode here would hide the live `$(...)`/backtick
			// bodies after common spellings like "it's $(rm -rf x)" — the
			// substitution runs but the scanner skips to the next apostrophe
			// (PR #4160 closeout FC-2; also C-1).
			quote = "'";
			continue;
		}
		if (ch === '$' && command[i + 1] === '(') {
			const end = dcDollarParenBodyEnd(command, i + 2);
			if (end < 0) {
				bodies.push(command.slice(i + 2));
				break;
			}
			bodies.push(command.slice(i + 2, end));
			// Skip the whole span: nested $(…) bodies are re-discovered at
			// the next recursion level (the queue re-runs this scan over
			// each body), and re-scanning the same suffix per nested opener
			// is quadratic (PR #4160, R-01).
			i = end;
			continue;
		}
		if (ch === '`') {
			const end = dcBacktickBodyEnd(command, i + 1);
			if (end < 0) {
				bodies.push(dcDeescapeBacktickBody(command.slice(i + 1)));
				break;
			}
			bodies.push(dcDeescapeBacktickBody(command.slice(i + 1, end)));
			i = end;
		}
	}
	return bodies;
}

/** Capture command-level PS defaults and a piped ItemType/Value hashtable. */
function dcCommandLevelJunctionOptions(
	command: string,
): DcJunctionCheckOptions {
	const defaults = [
		...command.matchAll(
			/\$PSDefaultParameterValues\s*\[\s*['"](?:new-item|ni):itemtype['"]\s*\]\s*=\s*(['"])(.*?)\1/gi,
		),
	];
	const psDefaultItemType = defaults.at(-1)?.[2];
	const hashtable =
		/@\{([^}]*)\}\s*\|(?:\s*\[pscustomobject\])?\s*(?:[&.]\s*)?(?:\(?\s*(?:gcm|Get-Command)\s+ni\s*\)?|New-Item|ni)\b/i.exec(
			command,
		)?.[1];
	const itemType =
		hashtable && /\bItemType\s*=\s*(['"])(.*?)\1/i.exec(hashtable)?.[2];
	const itemTarget =
		hashtable && /\b(?:Value|Target)\s*=\s*(['"])(.*?)\1/i.exec(hashtable)?.[2];
	return {
		psDefaultItemType,
		pipedItemType: itemType,
		pipedItemTarget: itemTarget,
	};
}

/**
 * Bound on successive peel/unwrap steps along one chain of the prefix/wrapper
 * closure ({@link dcPrefixUnwrapClosure}). A legitimate command composes a
 * handful (`if exist x cmd /c @rd …` is three); past the bound the closure
 * fails closed with {@link DC_PREFIX_CLOSURE_REASON} instead of dropping the
 * remainder (PR #4160, F-1: 9+ leading `@` and 10+ `start "" /b` were
 * allowed because a fixed eight-step peel dropped the rest silently).
 */
export const DC_PREFIX_CLOSURE_MAX_STEPS = 32;
/** Bound on distinct products the closure derives from one root segment. */
const DC_PREFIX_CLOSURE_MAX_ITEMS = 256;
/** The refusal the gate and explain both give when a closure bound is hit. */
export const DC_PREFIX_CLOSURE_REASON =
	'BLOCKED: command nests statement prefixes and shell wrappers (`@`, `if`, `for`, `start`, redirects, `cmd /c`, bash groups) too deeply to analyse — rejecting for safety';
/**
 * The refusal the gate and explain both give when an `if` condition or a
 * `for` head the cmd.exe grammar cannot read runs past the candidate bound
 * ({@link CMD_IF_CANDIDATE_TOKENS}): the statement body could start past the
 * last candidate examined, so it is refused rather than guessed (PR #4160
 * round 2, Stage B F-A).
 */
export const DC_PREFIX_UNREAD_REASON = `BLOCKED: cmd.exe \`if\`/\`for\` head is not one the guard can read and runs past the ${CMD_IF_CANDIDATE_TOKENS} places its command could start — rejecting for safety`;
/**
 * The refusal the gate and explain both give for a cmd.exe launcher whose
 * arguments hold no `/c`, `/k` or `/r` but do hold a delete, link or
 * launcher word: cmd.exe runs nothing from such arguments (it opens an
 * interactive shell), but the guard does not stake an allow on that reading
 * (PR #4160 round 6).
 */
export const DC_CMD_LAUNCHER_UNREAD_REASON =
	'BLOCKED: cmd.exe launcher has no `/c`, `/k` or `/r` the guard can read, but its arguments hold a delete, link or launcher word — rejecting for safety';

/**
 * Bound on the body copies a command's literal `for` loops expand to
 * ({@link dcLiteralForLoopExpansion}): the sum over the loops of list words
 * times body statements. Past it a loop is left unexpanded, so its variable
 * keeps the unresolved reading it had before the expansion existed.
 */
export const DC_FOR_LOOP_EXPANSION_MAX_COPIES = DC_PREFIX_CLOSURE_MAX_ITEMS;
/**
 * Bound on the characters of those copies after substitution: each copy is
 * its body with every `$NAME` / `${NAME}` replaced by one list word. The
 * total is computed before any copy is built (PR #4160 round 8: counting
 * list words times the unsubstituted body let a 3,000-character word and
 * 3,000 references build a 9,000,005-character segment).
 */
export const DC_FOR_LOOP_EXPANSION_MAX_CHARS = 16_384;
/** A list word bash leaves as it is: no expansion, quoting, glob or brace. */
const DC_FOR_LOOP_LITERAL_WORD = /^[A-Za-z0-9_.:@%+,/-]+$/;
const DC_FOR_LOOP_RESERVED_WORDS = new Set([
	'if',
	'then',
	'else',
	'elif',
	'fi',
	'case',
	'esac',
	'for',
	'select',
	'while',
	'until',
	'do',
	'done',
	'in',
	'function',
	'time',
	'coproc',
]);
/** A word in a loop body that opens another construct the reading skips. */
const DC_FOR_LOOP_BODY_KEYWORDS = new Set([
	'for',
	'select',
	'while',
	'until',
	'case',
	'esac',
	'do',
	'function',
	'coproc',
]);
/**
 * Text the reading does not follow anywhere in the command, comments
 * included: escapes, command and process substitution, heredocs and `$[ ]`.
 * Parentheses and `#` are read by {@link dcForLoopReadableText}.
 */
const DC_FOR_LOOP_UNREAD_TEXT = /[\\`]|<<|\$[[(]|[<>]\(/;
/**
 * A word that can change a loop variable's value anywhere in the command:
 * code it runs or defines (`eval`, `source`, `.`, `alias`, `trap`,
 * `enable`, `function`), an attribute that survives the loop's assignment
 * (`declare -l`, `typeset`, `local`), or the splitting of an expansion
 * (`IFS`). A function defined without `function` needs `()`, which leaves
 * the loop unread, so a body that calls a function never reaches a builtin
 * the reading cannot see (PR #4160 round 10).
 */
const DC_FOR_LOOP_REBINDING_WORD =
	/(?<![\w.-])(?:eval|source|declare|typeset|local|alias|trap|enable|function|IFS)(?![\w-])|(?:^|[\s;&|])\.(?=[\s;&|]|$)/;
/**
 * A word that can set a variable without naming it as `NAME=` (`read`,
 * `printf -v`, `wait -p`, `compgen -V`, `export "$v=…"`, …). `for` assigns
 * its variable again at every iteration, so only a loop body holding one
 * leaves the variable unresolved; `export CI=true && for …` keeps it. The
 * body is read with its quotes removed, so `pr'i'ntf` is `printf`.
 */
const DC_FOR_LOOP_BODY_REBINDING_WORD =
	/(?<![\w.-])(?:export|readonly|let|read|mapfile|readarray|printf|getopts|unset|wait|compgen)(?![\w-])/;
/**
 * A loop variable name bash never assigns by itself: one with a lowercase
 * letter. Every variable bash or its builtins set without being named
 * (`_`, `BASH_REMATCH`, `PWD`, `OLDPWD`, `REPLY`, `OPTARG`, `OPTIND`,
 * `MAPFILE`, `RANDOM`, `SECONDS`, `LINENO`, `PIPESTATUS`, `DIRSTACK`,
 * `COPROC`, `COMP_*`, …) has none, so `for _ in build; do : x; run $_; done`
 * leaves `_` unresolved: bash sets `$_` to `x` (PR #4160 round 10).
 */
const DC_FOR_LOOP_NAME = /^(?=[A-Za-z0-9_]*[a-z])[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Builtins that assign the variable an argument word names
 * ({@link dcComputedNameAssignment}).
 */
const DC_NAME_ASSIGNING_BUILTINS = new Set([
	'read',
	'export',
	'readonly',
	'mapfile',
	'readarray',
	'getopts',
	'let',
	'unset',
	'declare',
	'typeset',
	'local',
]);
/** Builtins that assign the variable their option names (`printf -v NAME`). */
const DC_NAME_OPTION_BUILTINS = new Map([
	['printf', /^-[A-Za-z]*v(.*)$/],
	['wait', /^-[A-Za-z]*p(.*)$/],
	['compgen', /^-[A-Za-z]*V(.*)$/],
]);

/**
 * Whether a statement of `source` (read with its quotes removed) assigns a
 * variable whose name is built from an expansion: `printf -v ${n}S x`,
 * `export ${n}S=x`, `read ${n}S`, or any word holding a `$` before its `=`
 * after a command word that is itself an expansion (`$p -v ${n}S x`). Such a
 * statement can set `IFS` or a loop variable without spelling either name,
 * so the loops of the command are not read (PR #4160 round 11). This is
 * defense in depth: the gate already refuses to resolve a loop word that
 * splitting could turn into a word the human-only check reads.
 */
function dcComputedNameAssignment(source: string): boolean {
	for (const statement of source.replace(/['"]/g, '').split(/[;&|\n()]/)) {
		const words = statement.split(/[ \t]+/).filter((word) => word.length > 0);
		let k = 0;
		while (
			k < words.length &&
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k] as string)
		) {
			k += 1;
		}
		while (words[k] === 'command' || words[k] === 'builtin') k += 1;
		const head = words[k] ?? '';
		const option = DC_NAME_OPTION_BUILTINS.get(head);
		const named = DC_NAME_ASSIGNING_BUILTINS.has(head) || head.includes('$');
		if (!named && option === undefined) continue;
		for (let j = k + 1; j < words.length; j += 1) {
			const word = words[j] as string;
			if (/^\d*[<>]/.test(word)) break;
			if (named && (word.split('=')[0] as string).includes('$')) return true;
			const fused = option?.exec(word);
			if (fused && (fused[1] || words[j + 1] || '').includes('$')) return true;
		}
	}
	return false;
}

/**
 * `source` with what bash does not run as command text blanked, character
 * for character so every offset still points at the same place: a comment
 * (an unquoted `#` that starts a word, up to the line end) and one outer
 * subshell pair, `( … )`, whose `(` starts a statement and whose `)` ends
 * one. A `#` inside quotes or a word (`"#1"`, `a#b`, `$#`) is a plain
 * character. Null when the text holds anything else this reading does not
 * follow: a parenthesis in quotes, after a `<` / `>`, or beside a `#`, a
 * second pair, or a pair that does not wrap whole statements (`((`, `$(`,
 * `<(`, `arr=(…)`, `do (…)`, `f() (…)`, case patterns). PR #4160 round 8.
 *
 * With `blankUnrun` false nothing is blanked: a `#` that starts a word and
 * any parenthesis leave the text unread. The collector passes false unless
 * the text is the raw command bash runs (PR #4160 round 9: normalization
 * made `""#x`, `＃` and `；#x` into a `#` that starts a word, so a line bash
 * runs was blanked).
 */
function dcForLoopReadableText(
	source: string,
	blankUnrun: boolean,
): { text: string; open: number; close: number } | null {
	const out = source.split('');
	const startsWord = (c: string | undefined) =>
		c === undefined ||
		c === ' ' ||
		c === '\t' ||
		c === ';' ||
		c === '&' ||
		c === '|' ||
		c === '\n';
	let open = -1;
	let close = -1;
	for (let i = 0; i < source.length; i += 1) {
		const c = source[i];
		if (c === "'" || c === '"') {
			const end = source.indexOf(c, i + 1);
			if (end < 0) return null;
			const parenAt = source.slice(i + 1, end).search(/[()]/);
			if (parenAt >= 0) return null;
			i = end;
			continue;
		}
		if (c === '#') {
			const prev = source[i - 1];
			if (startsWord(prev)) {
				if (!blankUnrun) return null;
				const lineEnd = source.indexOf('\n', i);
				const end = lineEnd < 0 ? source.length : lineEnd;
				for (let j = i; j < end; j += 1) out[j] = ' ';
				i = end - 1;
				continue;
			}
			if (prev === '<' || prev === '>' || prev === '(' || prev === ')') {
				return null;
			}
			continue;
		}
		if (c === '(') {
			if (open >= 0 || !blankUnrun) return null;
			open = i;
		} else if (c === ')') {
			if (open < 0 || close >= 0) return null;
			close = i;
		}
	}
	if (open >= 0) {
		if (close < 0) return null;
		const separator = (c: string | undefined) =>
			c === undefined || c === ';' || c === '&' || c === '|' || c === '\n';
		let before = open - 1;
		while (out[before] === ' ' || out[before] === '\t') before -= 1;
		let after = close + 1;
		while (out[after] === ' ' || out[after] === '\t') after += 1;
		if (!separator(out[before]) || !separator(out[after])) return null;
		out[open] = ' ';
		out[close] = ' ';
	}
	return { text: out.join(''), open, close };
}

/**
 * The bash `for NAME in WORDS; do BODY; done` loops of `text` whose variable
 * is resolvable, and the body statements they run. A variable is resolvable
 * when its list is plain literal words (no `$`, glob, brace, quote or
 * substitution), so the body runs once per word with `$NAME` / `${NAME}`
 * equal to it. Nothing the reading can see changes it: the name is one bash
 * never assigns by itself ({@link DC_FOR_LOOP_NAME}); every use of the name
 * in the command is the loop head or a `$NAME` / `${NAME}` (outside single
 * quotes) inside that loop's body; the body, read with its quotes removed,
 * holds no builtin that can assign it without naming it as a word
 * ({@link DC_FOR_LOOP_BODY_REBINDING_WORD}), no other `$` expansion, no
 * glob, and no option word that ends in the name (`-vNAME`), so no builtin
 * reached by another spelling can be handed the name; and the command holds
 * no escape, substitution, group, heredoc or
 * {@link DC_FOR_LOOP_REBINDING_WORD}. Comments and one outer subshell pair
 * are read as blanks ({@link dcForLoopReadableText}); the name and
 * rebinding checks still read the text they blank, so a `$NAME` in a
 * comment after `done` leaves the name unresolved. A body holding another loop or a `case`
 * is not read, so a nested loop's outer variable stays unresolved, and
 * `while` / `select` loops (whose values come from input) are never read.
 *
 * Each returned segment is a body statement with the variable replaced by one
 * list word, checked like any other segment, so `for c in run; do bunx
 * opencode-swarm $c reset; done` reaches the human-only check as `bunx
 * opencode-swarm run reset`. The copies are bounded by
 * {@link DC_FOR_LOOP_EXPANSION_MAX_COPIES} and
 * {@link DC_FOR_LOOP_EXPANSION_MAX_CHARS}; past them a loop is not expanded
 * and its variable is not resolvable. PR #4160 round 7b.
 */
function dcLiteralForLoopExpansion(
	source: string,
	blankUnrun: boolean,
): {
	segments: { name: string; segment: string }[];
	vars: Set<string>;
} {
	const none = { segments: [], vars: new Set<string>() };
	if (!/(?:^|[\s;&|(])for\s/.test(source)) return none;
	if (DC_FOR_LOOP_UNREAD_TEXT.test(source)) return none;
	if (DC_FOR_LOOP_REBINDING_WORD.test(source)) return none;
	if (dcComputedNameAssignment(source)) return none;
	if (/[{}]/.test(source.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '')))
		return none;
	const readable = dcForLoopReadableText(source, blankUnrun);
	if (readable === null) return none;
	const { text, open, close } = readable;

	// Tokens: words (quotes kept inside the word) and the operator characters.
	const isBlank = (c: string) => c === ' ' || c === '\t';
	const isOperator = (c: string) =>
		c === ';' || c === '&' || c === '|' || c === '\n' || c === '<' || c === '>';
	const tokens: { word: boolean; text: string; start: number }[] = [];
	const singleQuoted: [number, number][] = [];
	for (let i = 0; i < text.length; ) {
		const c = text[i] as string;
		if (isBlank(c)) {
			i += 1;
			continue;
		}
		if (isOperator(c)) {
			tokens.push({ word: false, text: c, start: i });
			i += 1;
			continue;
		}
		const start = i;
		while (i < text.length) {
			const d = text[i] as string;
			if (isBlank(d) || isOperator(d)) break;
			if (d === "'" || d === '"') {
				const close = text.indexOf(d, i + 1);
				if (close < 0) return none;
				if (d === "'") singleQuoted.push([i, close]);
				i = close + 1;
				continue;
			}
			i += 1;
		}
		tokens.push({ word: true, text: text.slice(start, i), start });
	}
	// A token starts a statement after a separator or a leading keyword.
	const atStart: boolean[] = [];
	for (let k = 0; k < tokens.length; k += 1) {
		const prev = tokens[k - 1];
		atStart.push(
			prev === undefined ||
				(!prev.word && prev.text !== '<' && prev.text !== '>') ||
				(prev.word &&
					atStart[k - 1] === true &&
					['then', 'do', 'else', 'elif'].includes(prev.text)),
		);
	}

	type Loop = {
		name: string;
		nameStart: number;
		words: string[];
		bodyStart: number;
		bodyEnd: number;
	};
	const loops: Loop[] = [];
	const unresolvable = new Set<string>();
	for (let k = 0; k < tokens.length; k += 1) {
		const head = tokens[k];
		if (!head?.word || head.text !== 'for' || !atStart[k]) continue;
		const nameToken = tokens[k + 1];
		if (!nameToken?.word || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameToken.text))
			continue;
		const name = nameToken.text;
		if (!DC_FOR_LOOP_NAME.test(name)) {
			unresolvable.add(name);
			continue;
		}
		let m = k + 2;
		if (tokens[m]?.word !== true || tokens[m]?.text !== 'in') {
			unresolvable.add(name);
			continue;
		}
		m += 1;
		const words: string[] = [];
		while (tokens[m]?.word === true) {
			words.push((tokens[m] as { text: string }).text);
			m += 1;
		}
		const listEnd = tokens[m]?.text;
		if (
			words.length === 0 ||
			words.some(
				(w) =>
					!DC_FOR_LOOP_LITERAL_WORD.test(w) ||
					DC_FOR_LOOP_RESERVED_WORDS.has(w),
			) ||
			(listEnd !== ';' && listEnd !== '\n')
		) {
			unresolvable.add(name);
			continue;
		}
		m += 1;
		while (tokens[m]?.word === false && tokens[m]?.text === '\n') m += 1;
		if (tokens[m]?.word !== true || tokens[m]?.text !== 'do') {
			unresolvable.add(name);
			continue;
		}
		m += 1;
		const bodyFirst = m;
		let done = -1;
		for (; m < tokens.length; m += 1) {
			const t = tokens[m] as { word: boolean; text: string };
			if (!t.word) continue;
			if (t.text === 'done' && atStart[m]) {
				done = m;
				break;
			}
			if (DC_FOR_LOOP_BODY_KEYWORDS.has(t.text)) break;
		}
		const beforeDone = tokens[done - 1];
		if (
			done < 0 ||
			done - 1 <= bodyFirst ||
			beforeDone?.word !== false ||
			(beforeDone.text !== ';' && beforeDone.text !== '\n')
		) {
			unresolvable.add(name);
			continue;
		}
		const bodyStart = (tokens[bodyFirst] as { start: number }).start;
		// The body with its quotes removed: what each word is to bash.
		const bodyWords = source
			.slice(bodyStart, beforeDone.start)
			.replace(/['"]/g, '');
		const ownReference = new RegExp(
			`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`,
			'g',
		);
		if (
			DC_FOR_LOOP_BODY_REBINDING_WORD.test(bodyWords) ||
			bodyWords.replace(ownReference, '').includes('$') ||
			bodyWords
				.split(/[\s;&|<>]+/)
				.some(
					(word) =>
						/[*?]/.test(word) ||
						(word.includes('[') && word !== '[' && word !== '[['),
				) ||
			new RegExp(
				`(?:^|[\\s;&|<>])[-+][A-Za-z0-9_]*${name}(?=[\\s;&|<>]|$)`,
			).test(bodyWords)
		) {
			unresolvable.add(name);
			continue;
		}
		const doneEnd = (tokens[done] as { start: number }).start + 4;
		// a subshell pair wraps a loop whole or not at all
		if (
			open >= 0 &&
			!(open < head.start && doneEnd <= close) &&
			!(doneEnd <= open || head.start > close)
		) {
			return none;
		}
		loops.push({
			name,
			nameStart: nameToken.start,
			words,
			bodyStart,
			bodyEnd: beforeDone.start,
		});
	}
	if (loops.length === 0) return none;

	// Every use of a loop name must be a loop head or a `$NAME` / `${NAME}`
	// inside that loop's body, outside single quotes. Loop bodies hold no
	// other loop, so they are disjoint and in order. The scan reads the text
	// before comments were blanked: a use in a comment outside the body
	// leaves the name unresolved.
	const loopNames = new Set(loops.map((l) => l.name));
	const heads = new Map(loops.map((l) => [l.nameStart, l.name]));
	let loopAt = 0;
	let quoteAt = 0;
	for (const match of source.matchAll(
		/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|[A-Za-z_][A-Za-z0-9_]*/g,
	)) {
		const at = match.index ?? 0;
		const name = match[1] ?? match[2] ?? match[0];
		if (!loopNames.has(name)) continue;
		if (match[1] === undefined && match[2] === undefined) {
			if (heads.get(at) !== name) unresolvable.add(name);
			continue;
		}
		while (
			quoteAt < singleQuoted.length &&
			(singleQuoted[quoteAt] as [number, number])[1] < at
		) {
			quoteAt += 1;
		}
		const quote = singleQuoted[quoteAt];
		while (loopAt < loops.length && (loops[loopAt] as Loop).bodyEnd <= at) {
			loopAt += 1;
		}
		const loop = loops[loopAt];
		if (
			source[at - 1] === '$' ||
			(quote !== undefined && quote[0] < at && at < quote[1]) ||
			loop === undefined ||
			loop.bodyStart > at ||
			loop.name !== name
		) {
			unresolvable.add(name);
		}
	}

	const segments: { name: string; segment: string }[] = [];
	let copies = 0;
	let chars = 0;
	const expanded: { loop: Loop; body: string; reference: RegExp }[] = [];
	for (const loop of loops) {
		if (unresolvable.has(loop.name)) continue;
		const body = text.slice(loop.bodyStart, loop.bodyEnd);
		const reference = new RegExp(
			`\\$\\{${loop.name}\\}|\\$${loop.name}(?![A-Za-z0-9_])`,
			'g',
		);
		let references = 0;
		let referenceChars = 0;
		for (const match of body.matchAll(reference)) {
			references += 1;
			referenceChars += match[0].length;
		}
		let wordChars = 0;
		for (const word of loop.words) wordChars += word.length;
		copies += loop.words.length * dcSplitSegments(body).length;
		// the copies' length after substitution, before any copy is built
		chars +=
			loop.words.length * (body.length - referenceChars) +
			references * wordChars;
		if (
			copies > DC_FOR_LOOP_EXPANSION_MAX_COPIES ||
			chars > DC_FOR_LOOP_EXPANSION_MAX_CHARS
		) {
			unresolvable.add(loop.name);
			continue;
		}
		expanded.push({ loop, body, reference });
	}
	const vars = new Set<string>();
	for (const { loop, body, reference } of expanded) {
		if (unresolvable.has(loop.name)) continue;
		vars.add(loop.name);
		for (const word of loop.words) {
			const substituted = body.replace(reference, () => word);
			for (const segment of dcSplitSegments(substituted)) {
				segments.push({ name: loop.name, segment });
			}
		}
	}
	return { segments, vars };
}

/**
 * One bash-side prefix step the cmd.exe statement peel does not cover:
 * a compound-command keyword (`then`, `do`, `else`, `elif`, `while`,
 * `until`), a group brace `{`, the pipeline negation `!`, a `case W in`
 * head or `pat)` clause, a function head (`f() `, `function f `), or a
 * leading run of `NAME=value` assignments.
 * `dcSplitSegments` cuts `if true; then cmd //c …; fi` at the `;`, leaving
 * `then cmd //c …`, and `x=1 mklink …` runs mklink — each must reach the
 * verb arms like the bare command (PR #4160, F-4 / #4082 comment 1).
 * Returns null when the segment has no such prefix.
 */
function dcBashPrefixPeel(segment: string): string | null {
	const text = segment.trim();
	// `while`/`until` run their condition list; `case W in` and a `pat)`
	// clause lead the clause body after `;;` splits; `f() {` and
	// `function f {` lead a function body (judged as if run — the call is
	// usually right behind it). PR #4160 round 2, F2.
	const keyword =
		/^(?:then|do|else|elif|while|until|\{|!)(?=\s)\s*|^case\s+(?:"[^"]*"|'[^']*'|[^\s"';])+\s+in(?=\s)\s*|^\(?\s*(?:"[^"]*"|'[^']*'|[^\s()"';|])+(?:\s*\|\s*(?:"[^"]*"|'[^']*'|[^\s()"';|])+)*\s*\)\s*|^(?:function\s+[^\s(){}]+(?:\s*\(\s*\))?|[A-Za-z_][\w.:-]*\s*\(\s*\))\s*/.exec(
			text,
		);
	if (keyword) return text.slice(keyword[0].length).trim() || null;
	// A whole run of leading assignments is one step (like an `@` run): a
	// long `A=1 B=2 … cmd` must not spend the closure's step bound and be
	// refused as too deeply nested.
	const assignmentEnd = dcAssignmentRunEnd(text);
	if (assignmentEnd > 0) return text.slice(assignmentEnd).trim() || null;
	return null;
}

/**
 * End of the leading run of `NAME=value` words of `text` (and the blanks
 * after it), or 0 when `text` does not start with one. A value is scanned as
 * bash scans a word: quotes, `\x`, `$( … )`, `${ … }` and backtick spans
 * keep their blanks inside the word, so `X=$(echo a) mklink …` and
 * ``X=`echo a b` rm …`` peel to the command (PR #4160 round 2, F2). An
 * unterminated quote or substitution ends the scan with no peel.
 */
function dcAssignmentRunEnd(text: string): number {
	let end = 0;
	let i = 0;
	for (;;) {
		const name = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.exec(text.slice(i, i + 256));
		if (!name) return end;
		let j = i + name[0].length;
		while (j < text.length && !/\s/.test(text[j] as string)) {
			const c = text[j];
			if (c === '\\') {
				j += 2;
			} else if (c === "'") {
				const close = text.indexOf("'", j + 1);
				if (close < 0) return end;
				j = close + 1;
			} else if (c === '"') {
				const close = dcDoubleQuoteEnd(text, j + 1);
				if (close < 0) return end;
				j = close + 1;
			} else if (c === '`') {
				const close = dcBacktickBodyEnd(text, j + 1);
				if (close < 0) return end;
				j = close + 1;
			} else if (c === '$' && text[j + 1] === '(') {
				const close = dcDollarParenBodyEnd(text, j + 2);
				if (close < 0) return end;
				j = close + 1;
			} else if (c === '$' && text[j + 1] === '{') {
				const close = text.indexOf('}', j + 2);
				if (close < 0) return end;
				j = close + 1;
			} else {
				j += 1;
			}
		}
		const blanks = /^\s+/.exec(text.slice(j));
		if (!blanks) return end;
		i = j + blanks[0].length;
		end = i;
	}
}

/**
 * Index of the `"` closing a double-quoted span whose body starts at
 * `from`, or -1: `\x` escapes, and `$( … )` / backtick spans inside the
 * quotes are skipped whole.
 */
function dcDoubleQuoteEnd(s: string, from: number): number {
	for (let j = from; j < s.length; j += 1) {
		const c = s[j];
		if (c === '\\') {
			j += 1;
		} else if (c === '"') {
			return j;
		} else if (c === '`') {
			const close = dcBacktickBodyEnd(s, j + 1);
			if (close < 0) return -1;
			j = close;
		} else if (c === '$' && s[j + 1] === '(') {
			const close = dcDollarParenBodyEnd(s, j + 2);
			if (close < 0) return -1;
			j = close;
		}
	}
	return -1;
}

/**
 * The cmd.exe binary at the head of a launcher: a path whose leaf is
 * `cmd` or `cmd.exe` (switches may be glued after it: `cmd/d/c`), the same
 * path in quotes (a double-quoted path may hold an apostrophe:
 * `"C:\Users\O'Brien\cmd.exe"`), or the `COMSPEC` variable as cmd.exe
 * (`%COMSPEC%`) or bash (`$COMSPEC`, `${COMSPEC}`, and `${COMSPEC:-…}`,
 * `${COMSPEC:=…}`, `${COMSPEC:?…}` with or without the colon, which all
 * expand to COMSPEC whenever it is set; `${COMSPEC:+…}` expands to its
 * word, so it is not read) spells it. A
 * quoted `"$COMSPEC"` is read once its quotes are removed: the top-level
 * normalization and the quoted command-word step of the closure both do
 * that. An unquoted path may end in one stray `"`: when cmd.exe strips the
 * outer quotes of `cmd /c ""C:\…\cmd.exe" /c …"`, the unwrap leaves
 * `C:\…\cmd.exe" /c …`, which still runs cmd.exe.
 *
 * What may follow the binary depends on who reads the text. cmd.exe takes
 * `,` `;` and `=` as blanks and a bare `cmd` may have a switch glued on, so
 * in cmd-executed text any of `/` `,` `;` `=` may end the binary
 * (`cmd,/c`, `cmd/c`). In bash text only a blank (or the stray `"` above)
 * does: `cmd=…` is an assignment, `cmd/…` and `./cmd/…` are paths, and
 * `cmd,x` is one word ({@link DC_CMD_LAUNCHER_BINARY_BASH}; PR #4160 round
 * 7: reading those as launchers refused `CMD="npm start"; $CMD` and
 * `./cmd/server/start.sh`).
 */
const DC_CMD_LAUNCHER_HEAD = String.raw`^(?:"([^"]*)"|'([^']*)'|(%comspec%|\$comspec|\$\{comspec(?::?[-=?][^}]*)?\})|((?:(?:[^\s"'\\]|\\[\s\S])*[\\/])?cmd(?:\.exe)?"?))`;
const DC_CMD_LAUNCHER_BINARY = new RegExp(
	`${DC_CMD_LAUNCHER_HEAD}(?=[\\s/",;=]|$)`,
	'i',
);
/** {@link DC_CMD_LAUNCHER_BINARY} as bash reads it: a blank ends the binary. */
const DC_CMD_LAUNCHER_BINARY_BASH = new RegExp(
	`${DC_CMD_LAUNCHER_HEAD}(?=[\\s"]|$)`,
	'i',
);

/**
 * True when a quoted launcher word names cmd.exe: a path whose leaf is `cmd`
 * or `cmd.exe`, or a `COMSPEC` form ({@link DC_CMD_LAUNCHER_BINARY}) whose
 * default word may hold a blank (`"${COMSPEC:-a b}"`). bash expands the
 * double-quoted form; a single-quoted one runs nothing, so reading it only
 * refuses a command that cannot run.
 */
function dcQuotedWordNamesCmd(word: string): boolean {
	if (/^(?:%comspec%|\$comspec|\$\{comspec(?::?[-=?][^}]*)?\})$/i.test(word)) {
		return true;
	}
	const leaf = (word.trim().split(/[\\/]/).pop() ?? '')
		.replace(/\.exe$/i, '')
		.toLowerCase();
	return leaf === 'cmd';
}

/**
 * Where the cmd.exe statement that starts at `from` ends: the first `&`,
 * `|`, CR or LF outside double quotes (cmd.exe hands the launcher only the
 * text before its own operator), or the text's end. A `&` after `>` or `<`
 * is a handle redirect (`2>&1`), not an operator.
 */
function dcCmdStatementEnd(text: string, from: number): number {
	let inQuote = false;
	for (let i = from; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === '"') {
			inQuote = !inQuote;
		} else if (!inQuote) {
			if (ch === '\n' || ch === '\r' || ch === '|') return i;
			if (ch === '&' && text[i - 1] !== '>' && text[i - 1] !== '<') return i;
		}
	}
	return text.length;
}

/**
 * A cmd.exe launcher, rewritten to the plain `cmd /c …` (or `cmd /k …`)
 * form the wrapper unwrap reads, the way cmd.exe reads its own command line:
 * it runs the text after the FIRST `/c`, `/k` or `/r` (any case) that
 * follows the binary, wherever that is. Verified on cmd.exe with `echo`
 * payloads: the switch is found past any other switch (`/d`, `/foo`, `/-`,
 * `/`, `/e:o-n`, `/t:`), past a word that is no switch (`cmd foo /c …`,
 * `cmd --help /c …`), glued to a word (`foo/c`, `a/b/c`, `-/c`, `/x/c`) and
 * inside double quotes (`cmd "a /c …"`); `,` `;` `=` and blanks before the
 * command are skipped (`cmd /c,rd …`, `cmd /c ;=rd …`). `/r` runs like
 * `/c`. A letter glued after another switch letter is no command switch
 * (`/dc`): with no `/c`, `/k` or `/r` cmd.exe opens an interactive shell
 * and runs nothing from its arguments (`cmd foo`, `cmd /dc rd …`), which is
 * the only case this returns null for a cmd.exe binary; the closure refuses
 * it when the arguments hold a delete, link or launcher word
 * ({@link dcCmdLauncherRead}). The search stops at the end of the cmd.exe
 * statement ({@link dcCmdStatementEnd}).
 *
 * This replaces a switch-by-switch walk that returned null on any word it
 * did not know, so `cmd /foo /c rd …` and `cmd /c ,rd …` were allowed, and
 * whose per-pass string rebuild was quadratic (Stage B round 5; PR #4160
 * round 6). One forward scan: linear in the text.
 */
function dcCmdLauncherNormalize(segment: string): string | null {
	// The unwrap walks bash layers (`nohup cmd/c rd …` runs the file
	// `cmd/c`, not cmd.exe); a layer of cmd-executed text belongs to an item
	// whose products already carry the cmd.exe bit (PR #4160 round 7).
	const reading = dcCmdLauncherRead(segment, false);
	return typeof reading === 'object' ? reading.command : null;
}

/**
 * A word in a cmd.exe launcher's arguments that could start a delete, a
 * link or another launcher: the cmd.exe and Git delete verbs, `mklink`,
 * `robocopy`, an `if`/`for` head, and a nested launcher.
 */
const DC_CMD_LAUNCHER_RISK_WORD =
	/(?:^|[\s,;=@("'/\\])(?:rd|rmdir|del|erase|rm|mklink|robocopy|if|for|cmd|start|%comspec%|\$\{?comspec|powershell|pwsh|bash|sh)(?=$|[\s,;=)"'/\\.])/i;

/**
 * The delete and link words of {@link DC_CMD_LAUNCHER_RISK_WORD}: a
 * launcher with no command switch is refused when its arguments hold one,
 * whatever else they hold.
 */
const DC_CMD_LAUNCHER_DELETE_WORD =
	/(?:^|[\s,;=@("'/\\])(?:rd|rmdir|del|erase|rm|mklink|robocopy)(?=$|[\s,;=)"'/\\.])/i;

/**
 * Launcher arguments that can hold no command switch, read by bash or by
 * cmd.exe: letters, digits, blanks, `-`, `.`, `_` and `=`. No `/` to be a
 * switch, and no quote, escape, `$`, `%`, `^`, `~`, glob or `,`/`;` that
 * could build one (`cmd x"/"c …` and `cmd $'\x2f\x2f'c …` both run their
 * payload from Git Bash; `-c` is no cmd.exe switch).
 */
const DC_CMD_LAUNCHER_PLAIN_ARGS = /^[A-Za-z0-9\s._=-]*$/;

/**
 * {@link dcCmdLauncherNormalize} with the case it does not read made
 * explicit: `'none'` when `segment` is no cmd.exe launcher, or is one with
 * no command switch whose arguments hold no delete or link word
 * ({@link DC_CMD_LAUNCHER_DELETE_WORD}) and are either plain
 * ({@link DC_CMD_LAUNCHER_PLAIN_ARGS}: `cmd help if`, `cmd --shell=bash`)
 * or hold no other {@link DC_CMD_LAUNCHER_RISK_WORD} (`cmd`,
 * `bin/cmd --help`); `'unread'` otherwise (`cmd foo rd`,
 * `cmd x /dc start a`). cmd.exe runs nothing from either, but the guard
 * refuses the second rather than allow on that reading. `cmdText` says
 * whether cmd.exe runs `segment`: it picks the binary's end
 * ({@link DC_CMD_LAUNCHER_BINARY}), and in bash text a `;` also ends the
 * launcher's arguments for this check. In cmd-executed text an unquoted
 * path with a `/` names no cmd.exe: cmd.exe ends the command word there
 * (`./cmd/x` runs `.`, `C:/Windows/System32/cmd.exe` and
 * `C:\Windows/System32/cmd.exe` are syntax errors).
 */
function dcCmdLauncherRead(
	segment: string,
	cmdText: boolean,
): { command: string } | 'none' | 'unread' {
	const text = segment.trim();
	const head = (
		cmdText ? DC_CMD_LAUNCHER_BINARY : DC_CMD_LAUNCHER_BINARY_BASH
	).exec(text);
	if (!head) return 'none';
	const quoted = head[1] ?? head[2];
	if (quoted !== undefined && !dcQuotedWordNamesCmd(quoted)) return 'none';
	if (cmdText && head[4]?.includes('/')) return 'none';
	const end = dcCmdStatementEnd(text, head[0].length);
	const commandSwitch = /\/([ckr])/gi;
	commandSwitch.lastIndex = head[0].length;
	const found = commandSwitch.exec(text);
	if (found === null || found.index >= end) {
		let args = text.slice(head[0].length, end);
		if (!cmdText) {
			const semicolon = args.indexOf(';');
			if (semicolon >= 0) args = args.slice(0, semicolon);
		}
		const bare = args.replace(/\^/g, '');
		if (DC_CMD_LAUNCHER_DELETE_WORD.test(bare)) return 'unread';
		if (DC_CMD_LAUNCHER_PLAIN_ARGS.test(args)) return 'none';
		return DC_CMD_LAUNCHER_RISK_WORD.test(bare) ? 'unread' : 'none';
	}
	let start = found.index + found[0].length;
	while (start < text.length && /[\s,;=]/.test(text[start] as string)) {
		start += 1;
	}
	const letter = (found[1] as string).toLowerCase() === 'k' ? 'k' : 'c';
	return { command: `cmd /${letter} ${text.slice(start)}` };
}

/** A closure product with the directory context it runs in. */
interface DcClosureProduct {
	segment: string;
	resolveFrom: string | 'uncertain' | null;
	/** Produced by a wrapper unwrap (its text may expose new substitutions). */
	unwrapped: boolean;
}

/** Why a closure stopped early; the caller denies. */
type DcClosureFailure =
	| { kind: 'unwrap'; bounded: { shCWithdrawal?: boolean } }
	| { kind: 'nesting' }
	| { kind: 'unread' }
	| { kind: 'launcher' };

/**
 * The words of a cmd-executed segment as cmd.exe receives them from Git
 * Bash: MSYS rewrites a program argument that is exactly `//x` (after bash
 * removed its quotes, so `"//s"` too) to `/x` before the program starts, so
 * `cmd //c rd //s //q ..\x` and `/usr/bin/start //b rd //s //q ..\x` run
 * `rd /s /q ..\x` (verified: the directory was removed; `rd x//s` was left
 * alone). Typed on cmd.exe itself, `rd //s` is an invalid switch and removes
 * nothing, so this reading only over-blocks a command that fails. Returns
 * null when no word changes (Stage B round 4, P-2).
 */
function dcMsysSwitchWords(segment: string): string | null {
	let changed = false;
	const out = segment.replace(
		/(^|\s)((?:"[^"]*"|'[^']*'|[^\s"'])+)/g,
		(whole, lead: string, word: string) => {
			const bare = word.replace(/["']/g, '');
			if (!/^\/\/[a-z][a-z0-9]*(?::[a-z0-9]+)?$/i.test(bare)) return whole;
			changed = true;
			return `${lead}${bare.slice(1)}`;
		},
	);
	return changed ? out : null;
}

/**
 * The statements of cmd.exe text, split the way cmd.exe splits them: at
 * `&`, `&&`, `|`, `||`, CR and LF outside double quotes. Unlike
 * {@link dcSplitSegments} (bash), `;` is no operator (cmd.exe reads it as a
 * blank, so `echo a & cmd;/c rd …` holds the launcher `cmd;/c rd …`), a
 * single quote is literal and `^` escapes the next character. A `&` after
 * `>` or `<` is a handle redirect (`2>&1`). The closure reads cmd-executed
 * text both ways, so this only adds statements (PR #4160 round 6).
 */
function dcSplitCmdSegments(text: string): string[] {
	const out: string[] = [];
	let from = 0;
	let inQuote = false;
	const cut = (to: number, next: number) => {
		const piece = text.slice(from, to).trim();
		if (piece.length > 0) out.push(piece);
		from = next;
	};
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === '"') {
			inQuote = !inQuote;
		} else if (inQuote) {
			// quoted text holds no operator
		} else if (ch === '^') {
			i += 1;
		} else if (ch === '\n' || ch === '\r') {
			cut(i, i + 1);
		} else if (ch === '|' || ch === '&') {
			if (ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<')) continue;
			const doubled = text[i + 1] === ch;
			cut(i, i + (doubled ? 2 : 1));
			if (doubled) i += 1;
		}
	}
	cut(text.length, text.length);
	return out;
}

/**
 * cmd-executed text with `,` `;` and a lone `=` outside double quotes read
 * as the blanks cmd.exe takes them for between words, so `rd;/s;/q ..\x`
 * is `rd /s /q ..\x` (it removed the directory on cmd.exe). `==` is kept
 * for an `if` comparison. A run of them becomes ONE blank: a blank run as
 * long as the input reached later per-segment checks that scan trailing
 * blanks, and `cmd ` + 80,000 `,` took 7 s on the shell tool (PR #4160
 * round 7). Returns null when nothing changes; the closure adds this as one
 * more reading of the statement (PR #4160 round 6).
 *
 * Only cmd.exe's own built-ins read these characters as blanks: an external
 * program receives its arguments unsplit. So the reading is added only when
 * the text holds a delete, link or launcher word
 * ({@link DC_CMD_LAUNCHER_RISK_WORD}); a long `set k=v & …` chain adds no
 * forms and keeps its distance from the closure's form cap.
 */
function dcCmdBlankSeparators(text: string): string | null {
	let out = '';
	let inQuote = false;
	let changed = false;
	let inRun = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i] as string;
		if (ch === '"') inQuote = !inQuote;
		const lone =
			ch === ',' ||
			ch === ';' ||
			(ch === '=' && text[i - 1] !== '=' && text[i + 1] !== '=');
		if (!inQuote && lone) {
			if (!inRun) out += ' ';
			inRun = true;
			changed = true;
		} else {
			out += ch;
			inRun = false;
		}
	}
	if (!changed) return null;
	return DC_CMD_LAUNCHER_RISK_WORD.test(out.replace(/\^/g, '')) ? out : null;
}

/**
 * Close one segment under the cmd.exe statement-prefix peel
 * ({@link dcCmdStatementPrefixAnalysis}), the bash prefix peel
 * ({@link dcBashPrefixPeel}), the shell-wrapper unwrap
 * ({@link dcUnwrapWrappersBounded}) and the chdir-wrapper expansion
 * ({@link dcExpandDestructiveSegments}), applying each to every product of
 * the others until nothing new appears (PR #4160, F-1). Peel and unwrap used
 * to compose in one fixed order only, so `if exist x cmd /c @rd /s ../x`
 * (peel, unwrap, peel) and `@cmd /c @rd` were allowed while each single
 * layer was blocked. Two rewrites join the closure (PR #4160 round 2, F2):
 * a cmd.exe launcher the unwrap does not spell ({@link
 * dcCmdLauncherNormalize}) and a quoted command word (`"rm" …`), which the
 * top-level normalization dequotes but peel products never saw.
 *
 * Directory context: a prefix peel (`@`, redirects, `if`, `for`, `start`
 * without `/d`, a parenthesized block, the bash keywords and assignments)
 * and a wrapper unwrap keep the parent's context — none moves the cwd, so
 * `@rd /s /q build` gets the verdict of `rd /s /q build` (PR #4160,
 * F-8-new). `start /d DIR` makes the body 'uncertain'. A chdir wrapper
 * (`env -C`, `sudo -D`, …) contributes its relocated inner segments through
 * the expansion, exactly as at top level, so the union still sees the
 * relocated target.
 *
 * cmd.exe provenance: an item is cmd-executed when cmd.exe runs it: the
 * root when `rootCmdExecuted` says so, a product of an unwrap that crossed
 * a cmd launcher (`crossedCmd` of {@link dcUnwrapWrappersBounded}), a body
 * behind a `start` head
 * (`DcCmdPrefixAnalysis.startPeeled`), and every product of a cmd-executed
 * item. The bit is never cleared. Only a cmd-executed `if`/`for` head that
 * the guard cannot read is refused ({@link DC_PREFIX_UNREAD_REASON}). Bash
 * runs a top-level segment, and there a cmd-style `if … body` with no
 * `then` is a syntax error and `IF`/`FOR` is a command that is not found,
 * so a long bash `if [ … ]; then` condition keeps its verdict (PR #4160
 * round 2, Stage B).
 *
 * `known` is the caller's set of already-closed (context, provenance, text)
 * keys, shared across roots so each distinct item is expanded once per
 * collection, and once more when it is reached again as cmd-executed: a
 * text first closed as bash text is still checked as cmd text.
 */
function dcPrefixUnwrapClosure(
	root: string,
	resolveFrom: string | 'uncertain' | null,
	cwd: string,
	known: Set<string>,
	rootCmdExecuted = false,
): { products: DcClosureProduct[]; failure: DcClosureFailure | null } {
	const products: DcClosureProduct[] = [];
	const work: Array<{
		text: string;
		resolveFrom: string | 'uncertain' | null;
		steps: number;
		cmdExecuted: boolean;
	}> = [];
	let added = 0;
	const keyOf = (
		text: string,
		ctx: string | 'uncertain' | null,
		cmdExecuted: boolean,
	) => `${cmdExecuted ? 'c' : ''}\u0001${ctx ?? ''}\u0000${text}`;
	// A text already closed as cmd-executed covers its bash reading too; the
	// reverse does not hold.
	const isKnown = (
		text: string,
		ctx: string | 'uncertain' | null,
		cmdExecuted: boolean,
	) =>
		known.has(keyOf(text, ctx, true)) ||
		known.has(keyOf(text, ctx, cmdExecuted));
	const add = (
		text: string,
		ctx: string | 'uncertain' | null,
		steps: number,
		unwrapped: boolean,
		cmdExecuted: boolean,
	): boolean => {
		const trimmed = text.trim();
		if (trimmed.length === 0) return true;
		if (isKnown(trimmed, ctx, cmdExecuted)) return true;
		const key = keyOf(trimmed, ctx, cmdExecuted);
		if (
			steps > DC_PREFIX_CLOSURE_MAX_STEPS ||
			added >= DC_PREFIX_CLOSURE_MAX_ITEMS
		) {
			return false;
		}
		known.add(key);
		added += 1;
		products.push({ segment: trimmed, resolveFrom: ctx, unwrapped });
		work.push({ text: trimmed, resolveFrom: ctx, steps, cmdExecuted });
		return true;
	};
	if (
		root.trim().length === 0 ||
		isKnown(root.trim(), resolveFrom, rootCmdExecuted)
	) {
		return { products, failure: null };
	}
	known.add(keyOf(root.trim(), resolveFrom, rootCmdExecuted));
	work.push({
		text: root.trim(),
		resolveFrom,
		steps: 0,
		cmdExecuted: rootCmdExecuted,
	});
	const nesting = { products, failure: { kind: 'nesting' } as const };
	while (work.length > 0) {
		const item = work.pop() as (typeof work)[number];
		const ctx = item.resolveFrom;
		const next = item.steps + 1;
		const cmd = item.cmdExecuted;
		// cmd.exe takes `;` as a blank, so `cmd;/c rd …` is one launcher; the
		// bash split below cuts it at the `;`. The launcher reading of the
		// unsplit text is closed too (Stage B round 5, F2), and text cmd.exe
		// runs is also split at cmd.exe's own operators only, so a launcher
		// behind `&` keeps its `;` (`echo a & cmd;/c rd …`, PR #4160 round 6).
		const wholeLauncher = dcCmdLauncherRead(item.text, cmd);
		if (wholeLauncher === 'unread') {
			return { products, failure: { kind: 'launcher' } };
		}
		if (
			typeof wholeLauncher === 'object' &&
			!add(wholeLauncher.command, ctx, next, false, cmd)
		) {
			return nesting;
		}
		const subs = dcSplitSegments(item.text);
		if (cmd) {
			// a Set keeps the union linear in the number of statements
			const seen = new Set(subs);
			for (const statement of dcSplitCmdSegments(item.text)) {
				if (!seen.has(statement)) {
					seen.add(statement);
					subs.push(statement);
				}
			}
		}
		for (const sub of subs) {
			if (sub !== item.text && !add(sub, ctx, item.steps, false, cmd))
				return nesting;
			const prefix = dcCmdStatementPrefixAnalysis(sub);
			const prefixCmd = cmd || prefix.startPeeled;
			if (prefix.exhausted && prefixCmd) {
				return { products, failure: { kind: 'unread' } };
			}
			for (const peeled of prefix.bodies) {
				if (peeled.body === sub.trim()) continue;
				const peeledCtx = peeled.chdir ? 'uncertain' : ctx;
				if (!add(peeled.body, peeledCtx, next, false, prefixCmd)) {
					return nesting;
				}
			}
			const bashPeeled = dcBashPrefixPeel(sub);
			if (bashPeeled !== null && !add(bashPeeled, ctx, next, false, cmd)) {
				return nesting;
			}
			// A start-peeled body carries the bit, so it reaches this reading
			// when the body itself is processed.
			const msysWords = cmd ? dcMsysSwitchWords(sub) : null;
			if (msysWords !== null && !add(msysWords, ctx, next, false, cmd)) {
				return nesting;
			}
			const blanked = cmd ? dcCmdBlankSeparators(sub) : null;
			if (blanked !== null && !add(blanked, ctx, next, false, cmd)) {
				return nesting;
			}
			const launcher = dcCmdLauncherRead(sub, cmd);
			if (launcher === 'unread') {
				return { products, failure: { kind: 'launcher' } };
			}
			if (
				typeof launcher === 'object' &&
				!add(launcher.command, ctx, next, false, cmd)
			) {
				return nesting;
			}
			// A quoted command word runs the program it names (`"rm" -rf …`
			// is rm; on cmd.exe a quoted name resolves on PATH, so `"rmdir"`
			// ran Git's rmdir.exe). The top-level normalization dequotes it;
			// peel and unwrap products are not re-normalized, so a product led
			// by `"rm"` reached no arm (PR #4160 round 2, F2). A product that is
			// one quoted span is a whole command line handed to a launcher:
			// `{ cmd //c 'rd /s /q ..\x'; }` unwraps to `'rd /s /q ..\x'`,
			// which cmd.exe runs as `rd /s /q ..\x`.
			const wholeQuoted = /^(["'])([^"']*)\1$/.exec(sub.trim());
			if (
				wholeQuoted &&
				!add(wholeQuoted[2] as string, ctx, next, false, cmd)
			) {
				return nesting;
			}
			const quotedHead = /^(["'])([^"'\s]+)\1(?=\s|$)/.exec(sub.trim());
			if (
				quotedHead &&
				!add(
					`${quotedHead[2]}${sub.trim().slice(quotedHead[0].length)}`,
					ctx,
					next,
					false,
					cmd,
				)
			) {
				return nesting;
			}
			const bounded = dcUnwrapWrappersBounded(sub, true);
			if (bounded.depthExceeded) {
				return { products, failure: { kind: 'unwrap', bounded } };
			}
			// cmd.exe runs what the unwrap reaches when a layer it read is a
			// launcher; the directory-context readings of the same `sub`
			// (`env -C .. cmd //c 'cmd;/c rd …'`) reach the same payload, so
			// they carry the bit too (PR #4160 round 7: without it only the
			// bash reading of `cmd;/c` had read that payload from `..`).
			const crossedCmd = cmd || bounded.crossedCmd === true;
			if (
				bounded.command !== sub.trim() &&
				!add(bounded.command, ctx, next, true, crossedCmd)
			) {
				return nesting;
			}
			if (ctx === 'uncertain') continue;
			for (const entry of dcExpandDestructiveSegments(sub, ctx ?? cwd)) {
				if (entry.resolveFrom === null) continue;
				if (!add(entry.segment, entry.resolveFrom, next, false, crossedCmd)) {
					return nesting;
				}
			}
		}
	}
	return { products, failure: null };
}

export function dcCollectSegmentOccurrences(
	command: string,
	cwd: string,
	raw?: string,
	options?: {
		/**
		 * cmd.exe runs the command itself: the `shell` tool on a host that
		 * reported cmd.exe as its shell. Every root is then cmd-executed for
		 * the unread-head refusal ({@link DC_PREFIX_UNREAD_REASON}).
		 */
		topLevelCmd?: boolean;
	},
): {
	occurrences: DcSegmentOccurrence[];
	depthFailure: DcUnwrapDepthFailure | null;
	/**
	 * The `for` loop variables whose every use was expanded into one body
	 * copy per literal list word ({@link dcLiteralForLoopExpansion}): a
	 * `$NAME` of these in a segment is read through those copies, not left
	 * unresolved.
	 */
	loopResolvedVars: ReadonlySet<string>;
} {
	const occurrences: DcSegmentOccurrence[] = [];
	const loopResolvedVars = new Set<string>();
	const neutralizedCommand = neutralizeQuotedHeredocBodies(command);
	const neutralizedRaw = neutralizeQuotedHeredocBodies(raw ?? command);
	const normalizedNeutralizedCommand = command.includes('`')
		? neutralizedCommand
		: dcNormalizeCommand(neutralizedCommand);
	const normalizedSubstitutionSource = dcNormalizeCommand(neutralizedRaw, {
		keepBackticks: true,
	});
	const boundedUnwrap = dcUnwrapWrappersBounded(normalizedNeutralizedCommand);
	const fail = (
		at: DcUnwrapDepthFailure['at'],
		bounded: { shCWithdrawal?: boolean },
		reason?: string,
	) => ({
		occurrences,
		loopResolvedVars,
		depthFailure: {
			at,
			shCWithdrawal: bounded.shCWithdrawal === true,
			...(reason !== undefined ? { reason } : {}),
		},
	});
	if (boundedUnwrap.depthExceeded) return fail('command', boundedUnwrap);
	const outerSegments = dcSplitSegments(normalizedNeutralizedCommand);
	const candidateSegments = outerSegments;

	const innerSegments = dcSplitSegments(boundedUnwrap.command);
	const rawCommandSegments = dcSplitSegments(
		neutralizeQuotedHeredocBodies(command),
	);
	const perSegmentBounded = candidateSegments.map((s) =>
		dcUnwrapWrappersBounded(s),
	);
	for (const bounded of perSegmentBounded) {
		if (bounded.depthExceeded) return fail('segment', bounded);
	}
	const perSegmentUnwrapped = perSegmentBounded.map((b) => b.command);
	const seen = new Set<string>();
	const commandOptions = dcCommandLevelJunctionOptions(raw ?? command);
	const push = (
		segment: string,
		resolveFrom: string | 'uncertain' | null,
	): void => {
		if (segment.length === 0) return;
		const key = `${resolveFrom ?? ''}\u0000${segment}`;
		if (seen.has(key)) return;
		seen.add(key);
		occurrences.push({ segment, resolveFrom, junctionOptions: commandOptions });
	};
	// #4160 F-1: every occurrence the collector produces is closed under the
	// prefix peel and the wrapper unwrap (dcPrefixUnwrapClosure). The closure
	// products are pushed with their own directory context; an unwrap product
	// that exposes substitution text is queued below like the outer-segment
	// unwrap products already are.
	const closedKeys = new Set<string>();
	const unwrapSubstitutionSources: string[] = [];
	const pushClosed = (
		segment: string,
		resolveFrom: string | 'uncertain' | null,
		at: DcUnwrapDepthFailure['at'],
	): ReturnType<typeof fail> | null => {
		push(segment, resolveFrom);
		const closure = dcPrefixUnwrapClosure(
			segment,
			resolveFrom,
			cwd,
			closedKeys,
			options?.topLevelCmd === true,
		);
		for (const product of closure.products) {
			push(product.segment, product.resolveFrom);
			if (product.unwrapped && /\$\(|`|[<>]\s*\(/.test(product.segment)) {
				unwrapSubstitutionSources.push(product.segment);
			}
		}
		if (closure.failure === null) return null;
		if (closure.failure.kind === 'unwrap') {
			return fail(at, closure.failure.bounded);
		}
		return fail(
			at,
			{ shCWithdrawal: false },
			closure.failure.kind === 'unread'
				? DC_PREFIX_UNREAD_REASON
				: closure.failure.kind === 'launcher'
					? DC_CMD_LAUNCHER_UNREAD_REASON
					: DC_PREFIX_CLOSURE_REASON,
		);
	};
	for (const segment of outerSegments) {
		const failure = pushClosed(segment, null, 'segment');
		if (failure) return failure;
	}
	// A bash `for NAME in WORDS; do BODY; done` loop over plain literal words
	// runs BODY once per word: each copy with `$NAME` replaced is checked like
	// any segment, and NAME is resolvable for the gate's runner check. Both
	// readings (normalized and raw) must resolve it (PR #4160 round 7b).
	// Comments and a subshell pair are read as blanks only when the text read
	// is the raw command bash runs: the caller passed it, and normalization
	// left it unchanged. Otherwise a `#` that starts a word or a parenthesis
	// leaves the loop unread (PR #4160 round 9: normalization turns `""#x`,
	// `＃` and `；#x` into a comment bash never sees).
	const readsRawText =
		raw !== undefined && neutralizedRaw === normalizedNeutralizedCommand;
	const loopExpansion = dcLiteralForLoopExpansion(
		normalizedNeutralizedCommand,
		readsRawText,
	);
	const rawExpansion =
		neutralizedRaw === normalizedNeutralizedCommand
			? loopExpansion
			: dcLiteralForLoopExpansion(neutralizedRaw, readsRawText);
	for (const name of loopExpansion.vars) {
		if (rawExpansion.vars.has(name)) loopResolvedVars.add(name);
	}
	for (const { name, segment } of loopExpansion.segments) {
		if (!loopResolvedVars.has(name)) continue;
		const failure = pushClosed(segment, null, 'segment');
		if (failure) return failure;
	}
	// The raw reading's copies are the statements bash runs: each is checked
	// as written and normalized, whether or not the normalized reading agrees,
	// so a difference between the two readings can only add refusals.
	if (rawExpansion !== loopExpansion) {
		for (const { segment } of rawExpansion.segments) {
			for (const copy of new Set([segment, dcNormalizeCommand(segment)])) {
				const failure = pushClosed(copy, null, 'segment');
				if (failure) return failure;
			}
		}
	}
	// A launcher split at a `;` cmd.exe reads as a blank (`cmd;/c rd …`) is
	// closed whole as well (Stage B round 5, F2).
	const wholeLauncher = dcCmdLauncherRead(
		normalizedNeutralizedCommand,
		options?.topLevelCmd === true,
	);
	if (wholeLauncher === 'unread') {
		return fail(
			'segment',
			{ shCWithdrawal: false },
			DC_CMD_LAUNCHER_UNREAD_REASON,
		);
	}
	if (typeof wholeLauncher === 'object') {
		const failure = pushClosed(wholeLauncher.command, null, 'segment');
		if (failure) return failure;
	}
	// On a cmd.exe host the command is cmd.exe text: its statements end at
	// cmd.exe's operators only, so `echo a && cmd /d;/c rd …` and `(cmd;/c
	// rd …)` keep the launcher whole (PR #4160 round 6). bash text is not
	// split this way: a single quote is a quote there.
	if (options?.topLevelCmd === true) {
		for (const statement of dcSplitCmdSegments(normalizedNeutralizedCommand)) {
			const failure = pushClosed(statement, null, 'segment');
			if (failure) return failure;
		}
	}
	// The caret-blank-kept normalization: the gate's normalized command
	// decodes `^ ` to a blank, but cmd.exe keeps an escaped blank inside its
	// token, so `if exist x^ y rd …`, `>a^ b rd …` and `if a^ b^ c^ d==a^ b^
	// c^ d rd …` run a body the decoded text puts elsewhere. Both readings
	// are closed, so this only adds occurrences (PR #4160 round 2, Stage B
	// F-A).
	if (/\^[ \t]/.test(neutralizedRaw)) {
		const caretKept = dcNormalizeCommand(neutralizedRaw, {
			keepCaretBlanks: true,
		});
		for (const segment of dcSplitSegments(caretKept)) {
			const failure = pushClosed(segment, null, 'segment');
			if (failure) return failure;
		}
	}
	// The backtick-kept normalization: the gate's normalized command has its
	// backticks folded away, which would hide the span boundaries.
	const blanked = dcBlankSubstitutions(normalizedSubstitutionSource);
	if (blanked !== null) {
		for (const segment of dcSplitSegments(blanked)) {
			const failure = pushClosed(segment, null, 'segment');
			if (failure) return failure;
		}
	}
	for (const segment of innerSegments) {
		const failure = pushClosed(segment, null, 'segment');
		if (failure) return failure;
	}
	for (const segment of perSegmentUnwrapped) {
		const failure = pushClosed(segment, null, 'segment');
		if (failure) return failure;
	}
	for (const segment of rawCommandSegments) {
		if (candidateSegments.includes(segment)) continue;
		for (const body of dcSubstitutionBodies(segment)) {
			for (const nested of dcSplitSegments(body)) push(nested, 'uncertain');
		}
	}
	for (const entry of dcExpandDestructiveSegments(
		normalizedNeutralizedCommand,
		cwd,
	)) {
		const failure = pushClosed(entry.segment, entry.resolveFrom, 'segment');
		if (failure) return failure;
	}

	// The isolated sh -c payloads, `time -o` tails and withdrawal rewrites are
	// closed BEFORE the substitution queue so any substitution text their
	// unwrap exposes is queued too (never left undrained).
	for (let i = 0; i < outerSegments.length; i += 1) {
		const seg = outerSegments[i] as string;
		if (!dcShellPayloadRunsIsolated(seg)) continue;
		for (const sub of dcSplitSegments(perSegmentUnwrapped[i] ?? seg)) {
			const failure = pushClosed(sub, 'uncertain', 'segment');
			if (failure) return failure;
		}
	}
	for (const segment of outerSegments) {
		const tail = dcLauncherTimedTail(segment);
		if (tail !== null) {
			for (const sub of dcSplitSegments(tail)) {
				const failure = pushClosed(sub, null, 'segment');
				if (failure) return failure;
			}
		}
	}
	for (const segment of outerSegments) {
		const segWithdrawal = dcPreprocessWrappers(segment);
		if (!segWithdrawal.changed) continue;
		if (
			segWithdrawal.uncertain ||
			segWithdrawal.command.includes('$__swarm_unresolved_chdir')
		) {
			for (const sub of dcSplitSegments(segWithdrawal.command)) {
				const failure = pushClosed(sub, 'uncertain', 'segment');
				if (failure) return failure;
			}
		}
	}
	const seeded = new Map<string, number>();
	const procsubCandidates = new Set<string>();
	const procsubCandidateSources = new Set(candidateSegments);
	// #4077 regression (U-04): do NOT size-gate the procsub extraction — a
	// >32KB segment still carries >(…) bodies the base extracted. The scans
	// are linear, so the gate is dead money in the opposite direction: it
	// silently dropped bodies. The queue's depth/candidate caps remain.
	for (const segment of procsubCandidateSources) {
		for (const body of procSubSpanBodies(segment)) procsubCandidates.add(body);
	}
	for (const body of dcSubstitutionBodies(normalizedSubstitutionSource)) {
		seeded.set(body, 1);
	}
	for (const liveSegment of outerSegments) {
		const unwrapped = dcUnwrapWrappersBounded(liveSegment);
		if (
			unwrapped.command !== liveSegment &&
			/\$\(|`|>\s*\(/.test(unwrapped.command)
		) {
			for (const body of procSubSpanBodies(
				neutralizeQuotedHeredocBodies(unwrapped.command),
			)) {
				procsubCandidates.add(body);
			}
		}
	}
	for (const segment of procsubCandidateSources) {
		const unwrapped = dcUnwrapWrappersBounded(segment);
		if (
			unwrapped.command !== segment &&
			/\$\(|`|>\s*\(/.test(unwrapped.command)
		) {
			for (const body of procSubSpanBodies(
				neutralizeQuotedHeredocBodies(unwrapped.command),
			)) {
				procsubCandidates.add(body);
			}
		}
	}
	// #4160 F-1: an unwrap reached only through a prefix peel
	// (`if exist x bash -c "echo \$(rm …)"`) exposes its substitution text the
	// same way the outer-segment unwrap above does.
	const queueUnwrapSubstitutions = (
		sources: string[],
		depth: number,
		into: (body: string, procsub: boolean, depth: number) => void,
	): void => {
		for (const source of sources.splice(0)) {
			const neutral = neutralizeQuotedHeredocBodies(source);
			for (const body of dcSubstitutionBodies(neutral))
				into(body, false, depth);
			for (const body of procSubSpanBodies(neutral)) into(body, true, depth);
		}
	};
	queueUnwrapSubstitutions(unwrapSubstitutionSources, 1, (body, procsub) => {
		if (procsub) procsubCandidates.add(body);
		else if (!seeded.has(body)) seeded.set(body, 1);
	});
	for (const candidate of procsubCandidates) {
		seeded.set(candidate, 1);
	}
	const backtickSource = dcNormalizeCommand(neutralizedRaw, {
		keepBackticks: true,
	});
	for (const body of dcSubstitutionBodies(backtickSource)) seeded.set(body, 1);
	const queue = [...seeded.entries()];
	const processed = new Set<string>();
	while (queue.length > 0) {
		const [candidate, depth] = queue.shift() as [string, number];
		if (processed.has(candidate)) continue;
		processed.add(candidate);
		if (processed.size > DC_SUBST_MAX_CANDIDATES) {
			return fail(
				'segment',
				{ shCWithdrawal: false },
				`BLOCKED: substitution candidate set exceeds the cap (${DC_SUBST_MAX_CANDIDATES}) — denying for safety`,
			);
		}
		// #4160 FP-01: no blanket refusal of an escaped backtick here any more.
		// A backtick body is de-escaped one level when it is extracted
		// (dcDeescapeBacktickBody), so a nested `\`…\`` substitution becomes a
		// live span the scan below re-discovers and analyses; inside `$(…)` an
		// escaped backtick is a literal character and needs no refusal.
		// #4160 F-1: the candidate's segments, their wrapper unwraps and their
		// prefix peels, closed to a fixed point ('uncertain': a substitution
		// body's cwd is not tracked).
		const at = procsubCandidates.has(candidate) ? 'procsub-body' : 'segment';
		for (const sub of dcSplitSegments(candidate)) {
			const failure = pushClosed(sub, 'uncertain', at);
			if (failure) return failure;
		}
		// The depth cap bounds RE-DISCOVERY, never coverage: the raw outer
		// segment already carries every nested layer as text, so the destructive
		// body stays visible no matter how deep the nesting gets. For the
		// substitution ($() and backtick) and expanded-segment dimensions an
		// over-cap body is simply not re-queued — the bounds suite pins depth
		// beyond the cap as never-truncating (depthFailure null). Only the
		// procsub/payload dimension fails closed on exceedance, matching the
		// bounds suite's comment and the kept-quote suite's fail-closed row.
		const bodies: Array<{ body: string; procsub: boolean }> = [
			...dcSubstitutionBodies(candidate).map((body) => ({
				body,
				procsub: false,
			})),
			...procSubSpanBodies(candidate).map((body) => ({ body, procsub: true })),
		];
		for (const entry of dcExpandDestructiveSegments(candidate, cwd))
			bodies.push({ body: entry.segment, procsub: false });
		queueUnwrapSubstitutions(
			unwrapSubstitutionSources,
			depth,
			(body, procsub) => bodies.push({ body, procsub }),
		);
		for (const { body, procsub } of bodies) {
			if (depth >= DC_SUBST_RECURSION_CAP) {
				if (
					procsub &&
					(dcSubstitutionBodies(body).length > 0 ||
						procSubSpanBodies(body).length > 0)
				)
					return fail('segment', { shCWithdrawal: false });
				continue;
			}
			if (!processed.has(body)) queue.push([body, depth + 1]);
		}
	}
	const candidateProcessSubstitutions = new Set<string>();
	for (const segment of candidateSegments) {
		for (const body of procSubSpanBodies(segment)) {
			candidateProcessSubstitutions.add(body);
		}
	}
	for (const body of candidateProcessSubstitutions) {
		if (processed.size + 1 > DC_SUBST_MAX_CANDIDATES)
			return fail(
				'procsub-body',
				{ shCWithdrawal: false },
				`BLOCKED: substitution candidate set exceeds the cap (${DC_SUBST_MAX_CANDIDATES}) — denying for safety`,
			);
		for (const sub of dcSplitSegments(body)) {
			push(sub, 'uncertain');
			const unwrappedBody = dcUnwrapWrappersBounded(sub);
			if (unwrappedBody.depthExceeded) {
				return fail('procsub-body', unwrappedBody);
			}
			if (unwrappedBody.command !== sub) {
				push(unwrappedBody.command, 'uncertain');
			}
		}
		for (const entry of dcExpandDestructiveSegments(body, cwd)) {
			push(entry.segment, 'uncertain');
		}
	}
	return { occurrences, depthFailure: null, loopResolvedVars };
}

/**
 * Detect Windows junction or symlink CREATION commands.
 * Junction creation followed by recursive deletion of the junction is the
 * exact mechanism of the K2.6 data-loss incident.
 * Block junction/symlink creation where the target resolves outside cwd.
 *
 * A target that cannot be resolved statically is BLOCKED (fail closed, issue
 * #4065), because it cannot be proven to stay inside cwd: a variable or
 * other `$` expansion, a leading home shorthand, command substitution, cmd
 * `%...%`/`!...!` expansion, brace expansion, or a PowerShell expression.
 * See dcLinkTargetUnprovable for the exact rule. Literal targets are
 * resolved against cwd: inside is allowed, outside is blocked.
 *
 * Patterns covered:
 *   mklink /J <link> <target>
 *   mklink /D <link> <target>
 *   New-Item|ni -ItemType|-Type Junction|SymbolicLink|HardLink (or a prefix)
 *     -Target|-Value <target>  (any order; prefixes; `-Target:<target>`)
 *   ln -s <target> <link>  (when target is outside cwd)
 */
export function dcCheckJunctionCreation(
	segment: string,
	cwd: string,
	options?: DcJunctionCheckOptions,
): string | null {
	// mklink /J or /D (cmd.exe) — #3539 W6: normalized verb word (`\mklink`,
	// `"mklink"`, `C:\Windows\system32\mklink.exe` reach the arm).
	const mklinkVerdict = dcCheckMklinkCreation(segment, cwd);
	if (mklinkVerdict !== undefined) return mklinkVerdict;

	// New-Item -ItemType Junction|SymbolicLink|HardLink (PowerShell), or the
	// `ni` alias. Parameters are order-independent in PS and parsed by
	// dcEvaluateNewItemArgs (issue #4065: `-Type`, prefixes, `-Value`, the
	// colon-bound `-Target:X` form, Unicode parameter dashes, splatting, and
	// quoted or called verbs previously skipped this arm entirely).
	const newItemVerdict = dcCheckNewItemLinkCreation(segment, cwd, options);
	if (newItemVerdict !== undefined) return newItemVerdict;

	// ln -s <target> (POSIX symlink; block if target resolves outside cwd)
	// Both absolute and relative targets are checked: ln -s ../sensitive dist escapes cwd.
	// #3539 W6: normalized verb word (`\ln`, `"ln"`, `/bin/ln` reach the arm).
	// #3616 feedback round (PR #3651 review F-09): GNU ln accepts MORE
	// spellings than the exact `-s` this regex matched — `--symbolic`,
	// `-sT` (no-dereference target), `-sV` (verbosity suffix), and
	// `--` before the operands — each of which bypassed the junction
	// check while creating the same outward link. Walk ln's option
	// region with a mini-getopt and treat ANY symbolic-creating spelling
	// as the arm's trigger; the target is then the first non-option
	// operand (ln TARGET [LINK]).
	const lnHead = dcSegmentVerbMatch(segment, ['ln'], false);
	if (lnHead) {
		// C1 (PR #3651 critic round 12): split through shellSplitWords so
		// quotes are stripped on options AND operands (a quoted `"/etc"`
		// target previously resolved as a relative filename inside cwd and
		// escaped the check). GNU ln arg-taking short options: -S SUFFIX
		// and -t DIR (separate or glued); long: --suffix=SUF, --target-
		// directory=DIR glued, or unambiguous abbreviations with separate
		// args.
		const lnWords = shellSplitWords(lnHead.rest.trim());
		let symbolic = false;
		const operands: string[] = [];
		let targetDirectory: string | undefined;
		for (let i = 0; i < lnWords.length; i++) {
			const w = lnWords[i] as string;
			if (w === '--') {
				operands.push(...lnWords.slice(i + 1));
				break;
			}
			if (w.startsWith('--')) {
				const eq = w.indexOf('=');
				const headW = eq === -1 ? w : w.slice(0, eq);
				if ('symbolic'.startsWith(headW.slice(2)) && headW.length >= 3)
					symbolic = true;
				const takesValue =
					headW === '--suffix' ||
					headW === '--target-directory' ||
					(headW.length >= 3 &&
						'--suffix'.startsWith(headW) &&
						!'--symbolic'.startsWith(headW)) ||
					(headW.length >= 3 && '--target-directory'.startsWith(headW));
				if (takesValue) {
					const value = eq >= 0 ? w.slice(eq + 1) : lnWords[++i];
					// `takesValue` accepts exact and abbreviated spellings; retain
					// the value for every one of them, not only the canonical
					// option name (PR #4160 re-gate R1 / FB-24).
					if ('--target-directory'.startsWith(headW)) targetDirectory = value;
				}
				continue;
			}
			if (w.startsWith('-')) {
				const members = w.slice(1);
				if (members.includes('s') || members.toLowerCase().includes('rs'))
					symbolic = true;
				if (members.endsWith('S')) i += 1;
				if (members.includes('t')) {
					targetDirectory = members.endsWith('t')
						? lnWords[++i]
						: members.slice(members.lastIndexOf('t') + 1);
				}
				continue;
			}
			operands.push(w);
		}
		if (symbolic) {
			const targets = [
				...operands,
				...(targetDirectory ? [targetDirectory] : []),
			];
			if (targets.length === 0)
				return dcUnresolvableLinkTargetReason('Symlink', 'ln', 'unknown', cwd);
			for (const target of targets) {
				if (dcLinkTargetUnprovable(target)) {
					return dcUnresolvableLinkTargetReason('Symlink', 'ln', target, cwd);
				}
				const resolved = path.resolve(cwd, target);
				const rel = path.relative(cwd, resolved);
				if (rel.startsWith('..') || path.isAbsolute(rel)) {
					return `BLOCKED: Symlink creation targeting path outside working directory: ln target "${dcSafeDiagnosticValue(target)}" resolves to "${dcSafeDiagnosticValue(resolved)}" which is outside "${dcSafeDiagnosticValue(cwd)}". Symlinks to external paths combined with recursive deletion can destroy data.`;
				}
			}
			return null;
		}
	}

	const cpHead = dcSegmentVerbMatch(segment, ['cp'], false);
	if (cpHead) {
		const words = shellSplitWords(cpHead.rest.trim());
		let symbolic = false;
		const operands: string[] = [];
		let targetDirectory: string | undefined;
		for (let i = 0; i < words.length; i += 1) {
			const word = words[i] as string;
			if (word === '--') {
				operands.push(...words.slice(i + 1));
				break;
			}
			if (word.startsWith('--')) {
				const eq = word.indexOf('=');
				const name = eq === -1 ? word : word.slice(0, eq);
				const gluedValue = eq === -1 ? undefined : word.slice(eq + 1);
				// GNU getopt_long accepts any unambiguous prefix — `--sym` is
				// `--symbolic-link` (PR #4160, SP-03). The flag is value-less.
				if ('--symbolic-link'.startsWith(name) && name.length >= 3) {
					symbolic = true;
				}
				// Value-taking options: GNU getopt_long accepts unambiguous
				// prefixes; a prefix unique to --target-directory (not also a
				// prefix of the --target-dir alias) is honored — anything
				// ambiguous falls through as an unmodeled option, which is the
				// safe answer (the real cp errors, nothing runs).
				const targetDirectoryMatch =
					name === '--target-directory' ||
					name === '--target-dir' ||
					(name.length >= 3 &&
						'--target-directory'.startsWith(name) &&
						!'--target-dir'.startsWith(name));
				if (targetDirectoryMatch) targetDirectory = gluedValue ?? words[++i];
				continue;
			}
			if (word.startsWith('-')) {
				const flags = word.slice(1);
				if (flags.includes('s')) symbolic = true;
				if (flags.includes('t'))
					targetDirectory = flags.endsWith('t')
						? words[++i]
						: flags.slice(flags.lastIndexOf('t') + 1);
				continue;
			}
			operands.push(word);
		}
		if (symbolic) {
			const targets = [
				...operands,
				...(targetDirectory ? [targetDirectory] : []),
			];
			if (targets.length === 0)
				return dcUnresolvableLinkTargetReason('Symlink', 'cp', 'unknown', cwd);
			for (const target of targets) {
				if (dcLinkTargetUnprovable(target))
					return dcUnresolvableLinkTargetReason('Symlink', 'cp', target, cwd);
				const resolved = path.resolve(cwd, target);
				const rel = path.relative(cwd, resolved);
				if (rel.startsWith('..') || path.isAbsolute(rel)) {
					return `BLOCKED: Symlink creation targeting path outside working directory: cp target "${dcSafeDiagnosticValue(target)}" resolves to "${dcSafeDiagnosticValue(resolved)}" which is outside "${dcSafeDiagnosticValue(cwd)}".`;
				}
			}
			return null;
		}
	}
	return null;
}

/**
 * Whether a link-creation target's runtime value cannot be determined
 * statically (issue #4065), so it cannot be proven to stay inside cwd.
 * Link-target specific on purpose: the shared dcHasUnresolvableVars also
 * feeds the recursive-delete paths and is not widened here.
 *
 * True when the target contains:
 *   - a variable recognized by dcHasUnresolvableVars (`%VAR%`, `$VAR`,
 *     `${VAR}`, `$env:VAR`);
 *   - a `$` followed by any character: every POSIX and PowerShell `$`
 *     expansion (`$VAR`, `${...}`, `$(...)`, `$1`, `$@`, and ANSI-C `$'...'`
 *     / `$"..."`, whose quotes shellSplitWords has already removed from an
 *     `ln` operand, so `$'/etc'` arrives as `$/etc`). A trailing bare `$`
 *     is literal;
 *   - a leading home shorthand (`~`, `~/x`, `~user`), which the POSIX shell
 *     and PowerShell expand to a home directory; a mid-path `~` (`./a~b`)
 *     is literal and does not count;
 *   - a backtick (POSIX command substitution);
 *   - cmd.exe delayed expansion `!NAME!` (a closed pair; a lone `!` is
 *     literal);
 *   - a cmd.exe `%...%` pair whose body has no whitespace or `%`, which
 *     covers the substring and replace forms `%VAR:~0%` and `%VAR:a=b%`
 *     (a lone `%`, as in `./100%`, is literal);
 *   - bash brace expansion: a `{...}` pair holding `,` or `..`
 *     (`{/etc,}`, `{a..b}`);
 *   - a leading `(`, `{`, or `@`: a PowerShell subexpression, script block,
 *     or array/hashtable expression (`(Join-Path ~ x)`, `@(...)`).
 */
function dcLinkTargetUnprovable(target: string): boolean {
	return (
		dcHasUnresolvableVars(target) ||
		/\$./s.test(target) ||
		target.startsWith('~') ||
		target.includes('`') ||
		/![^!\s]+!/.test(target) ||
		/%[^%\s]+%/.test(target) ||
		dcHasBraceExpansion(target) ||
		/^[({@]/.test(target)
	);
}

/**
 * Whether a `{...}` pair (innermost, no nested braces) holds `,` or `..`.
 * Each pair is tested separately so the scan stays linear in the target
 * length (a single regex with two `[^{}]*` runs around the separator is
 * quadratic on a long unclosed `{...`).
 */
function dcHasBraceExpansion(target: string): boolean {
	for (const m of target.matchAll(/\{([^{}]*)\}/g)) {
		const body = m[1] as string;
		if (body.includes(',') || body.includes('..')) return true;
	}
	return false;
}

/** FileSystem-provider link item types; PowerShell accepts any prefix. */
const DC_NEW_ITEM_LINK_TYPES = ['symboliclink', 'junction', 'hardlink'];

/**
 * Upper bound on New-Item invocations examined in one segment (issue
 * #4065). Each invocation is parsed in linear time, so the bound keeps the
 * arm linear in the segment length. Past it the arm fails closed.
 */
const DC_NEW_ITEM_MAX_CANDIDATES = 32;

/**
 * The dash that starts a PowerShell parameter. PowerShell also accepts the
 * en dash (U+2013), em dash (U+2014), and horizontal bar (U+2015), and
 * creates a junction with `New-Item \u2013ItemType Junction ...`.
 */
const DC_PS_PARAM = /^[-\u2013\u2014\u2015]([A-Za-z]+)(:?)([\s\S]*)$/;

/**
 * A word that may be a New-Item `-ItemType` / `-Type` parameter: every
 * spelling PowerShell binds starts with `it` or `ty` after the dash. Used as
 * a necessary-condition prefilter and for the fail-closed decisions.
 */
const DC_NEW_ITEM_TYPE_HINT =
	/(?:^|[^\w\u2013\u2014\u2015-])[-\u2013\u2014\u2015](?:it|ty)/i;

/** A possible splatted argument (`@params`) anywhere in the text. */
const DC_NEW_ITEM_SPLAT_HINT = /@[A-Za-z_]/;

/**
 * One splatted-argument word: `@params`. It is tested on the word's head
 * (dcPowerShellWordHead), so a glued closer or terminator still counts:
 * `(ni @p)` splits to `@p)`, and `-Command "ni @p; echo"` to `@p;`.
 */
const DC_NEW_ITEM_SPLAT_WORD = /^@[A-Za-z_]\w*$/;

/** Characters that end a PowerShell argument glued to them. */
const DC_PS_WORD_TERMINATOR = /[;|,)}]/;

/**
 * PowerShell quote characters, as regex character-class bodies. PowerShell
 * treats U+2018 to U+201B as single quotes and U+201C to U+201E as double
 * quotes (a junction is created with `-Target \u2018C:\x\u2019`). Any member
 * of a class closes a string opened by any other member of the same class.
 */
const DC_PS_SQUOTE = "'\\u2018-\\u201B";
const DC_PS_DQUOTE = '"\\u201C-\\u201E';
const DC_PS_SQUOTE_RE = new RegExp(`[${DC_PS_SQUOTE}]`);
const DC_PS_DQUOTE_RE = new RegExp(`[${DC_PS_DQUOTE}]`);
const DC_PS_ANY_QUOTE_RE = new RegExp(`[${DC_PS_SQUOTE}${DC_PS_DQUOTE}]`, 'g');

/** Quote class of one character: single, double, or none. */
function dcPowerShellQuoteClass(ch: string): 's' | 'd' | null {
	// Fast path for the common case (this runs once per argument character).
	if (ch < '\u0080' && ch !== "'" && ch !== '"') return null;
	if (DC_PS_SQUOTE_RE.test(ch)) return 's';
	if (DC_PS_DQUOTE_RE.test(ch)) return 'd';
	return null;
}

/**
 * A command name in a pattern, optionally module-qualified
 * (`Microsoft.PowerShell.Management\New-Item`) and optionally wrapped in a
 * matching pair of quotes of one class.
 */
function dcPowerShellVerbPattern(verbs: string): string {
	const name = `(?:[\\w.]+\\\\)?(?:${verbs})`;
	return `(?:[${DC_PS_SQUOTE}]${name}[${DC_PS_SQUOTE}]|[${DC_PS_DQUOTE}]${name}[${DC_PS_DQUOTE}]|${name})`;
}

/**
 * New-Item or `ni` at the start of a PowerShell statement: at the start of
 * the segment or after `;`, `{`, `(`, `|`, `=`, or `&` (so `$x = ni`,
 * `1 | % { ni ... }`, `a && ni`), optionally behind the call or dot-source
 * operator (`& 'New-Item'`, `. ni`), quoted, or module-qualified. These are
 * command-position candidates.
 */
const DC_NEW_ITEM_STATEMENT = new RegExp(
	`(?:^|[;{(|=&])\\s*(?:[&.]\\s*)?${dcPowerShellVerbPattern('New-Item|ni')}(?=\\s|$)`,
	'gi',
);
const DC_NEW_ITEM_GET_COMMAND =
	/(?:^|[;{(|=&])\s*&\s*\(\s*(?:gcm|Get-Command)\s+ni\s*\)\s*/gi;
const DC_NEW_ITEM_PIPE_HASHTABLE =
	/@\{[^}]*\}\s*\|(?:\s*\[pscustomobject\])?\s*(?:[&.]\s*)?(?:\(?\s*(?:gcm|Get-Command)\s+ni\s*\)?|New-Item|ni)\b/gi;

/**
 * `New-Item` anywhere in the segment (the arm's historical reach, for
 * example inside `powershell -Command "..."`). A quote pair around the name
 * (`'New-Item'`) is consumed with it, so the closing quote does not open a
 * string over the arguments. These candidates may be mere mentions in
 * prose, so only a literal link type and target count for them.
 */
const DC_NEW_ITEM_ANYWHERE = new RegExp(
	`(?:^|[^\\w-])(?:[${DC_PS_SQUOTE}]New-Item(?![\\w-])[${DC_PS_SQUOTE}]|[${DC_PS_DQUOTE}]New-Item(?![\\w-])[${DC_PS_DQUOTE}]|New-Item(?![\\w-]))`,
	'gi',
);

/**
 * Role of a New-Item parameter name (lowercase, without the dash), using
 * PowerShell's unambiguous-prefix rule. Verified with `-WhatIf` on Windows
 * PowerShell 5.1: `-Type` is an alias of `-ItemType` and `-Target` of
 * `-Value`; `-It`, `-ItemT`, `-Ty`, `-Va`, `-V`, and `-Ta` bind; `-T` and
 * `-I` are ambiguous and rejected by PowerShell, so they are not matched.
 * `-Path` and `-Name` never match.
 */
function dcNewItemParamRole(name: string): 'type' | 'target' | null {
	if (
		name.length >= 2 &&
		('itemtype'.startsWith(name) || 'type'.startsWith(name))
	) {
		return 'type';
	}
	if (
		name === 'v' ||
		(name.length >= 2 &&
			('value'.startsWith(name) || 'target'.startsWith(name)))
	) {
		return 'target';
	}
	return null;
}

/**
 * Split PowerShell command arguments on top-level whitespace, keeping quoted
 * strings and `(...)` / `{...}` groups (with their delimiters) in one word,
 * so `-Target (Join-Path ~ x)` yields the whole expression as the value.
 * Also reports where an unterminated quote opened (or -1) and the group
 * depth left open at the end, so the caller can repair or fail closed.
 */
function dcPowerShellArgWords(input: string): {
	words: string[];
	openQuoteAt: number;
	depth: number;
} {
	const words: string[] = [];
	// Start of the current word, or -1 between words. A word is one slice of
	// the input (quotes and group delimiters included).
	let start = -1;
	let depth = 0;
	let quote: 's' | 'd' | null = null;
	let quoteAt = -1;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i] as string;
		const quoteClass = dcPowerShellQuoteClass(ch);
		if (quote !== null) {
			if (quoteClass === quote) quote = null;
			continue;
		}
		if (quoteClass !== null) {
			quote = quoteClass;
			quoteAt = i;
		} else if (ch === '(' || ch === '{') {
			depth += 1;
		} else if ((ch === ')' || ch === '}') && depth > 0) {
			depth -= 1;
		} else if (depth === 0 && /\s/.test(ch)) {
			if (start !== -1) words.push(input.slice(start, i));
			start = -1;
			continue;
		}
		if (start === -1) start = i;
	}
	if (start !== -1) words.push(input.slice(start));
	return { words, openQuoteAt: quote === null ? -1 : quoteAt, depth };
}

/**
 * The argument words of one New-Item invocation, or null when they cannot
 * be split reliably. An unterminated quote is usually the closing quote of
 * an enclosing string (`powershell -Command "New-Item ... -Target x"`), so
 * it is removed and the text split again, a bounded number of times. An
 * unclosed `(` / `{` group cannot be repaired and yields null.
 */
function dcNewItemArgWords(rest: string): string[] | null {
	let input = rest;
	for (let attempt = 0; attempt < 4; attempt++) {
		const scan = dcPowerShellArgWords(input);
		if (scan.openQuoteAt === -1) return scan.depth === 0 ? scan.words : null;
		input =
			input.slice(0, scan.openQuoteAt) + input.slice(scan.openQuoteAt + 1);
	}
	return null;
}

/**
 * A PowerShell argument's value with its quote characters removed. In
 * argument mode PowerShell joins adjacent quoted and bare text
 * (`"C:\Win"dows` is `C:\Windows`), so every quote is dropped, including
 * the Unicode single and double quotes PowerShell accepts.
 */
function dcPowerShellArgValue(word: string): string {
	return word.replace(DC_PS_ANY_QUOTE_RE, '');
}

/** The FileSystem provider's item types, lowercased. */
const DC_NEW_ITEM_ALL_TYPES = ['file', 'directory', ...DC_NEW_ITEM_LINK_TYPES];

/**
 * A New-Item item type value: dcPowerShellArgValue, then PowerShell backtick
 * escapes decoded, but only to PROVE a real item type. The backtick-kept link
 * pass (#4065) keeps backticks, so an escaped type (`` `Directory ``) would
 * otherwise read as an unprovable one. A backtick may instead open a POSIX
 * command substitution (`` `printf Junction` `` decodes to `printf`, and bash
 * runs it before PowerShell sees the type), so the decoded value is used
 * only when it is a non-empty prefix of a real item type. Otherwise the raw
 * value, backtick included, is returned and stays unprovable (a link type).
 * The special escapes (`` `n ``, `` `t ``, ... - lowercase only, PowerShell
 * escapes are case-sensitive) are never decoded.
 *
 * `decode` is set only when the whole command has exactly ONE backtick
 * (dcCheckJunctionCreationBacktickForm). A prefix of a real type is not
 * enough on its own: bash runs `` `dir Junction` `` (coreutils `dir`, which
 * prints `Junction` when that file exists) and PowerShell creates a junction,
 * though `dir` is a prefix of `directory`; `` `d`i `` likewise runs a
 * function `d`. A lone backtick cannot complete a POSIX substitution: bash
 * rejects it outside single quotes and passes it to PowerShell inside them.
 * A substitution can span segments, so the count is over the whole command.
 */
function dcPowerShellTypeValue(word: string, decode: boolean): string {
	const value = dcPowerShellArgValue(word);
	if (!decode || !value.includes('`')) return value;
	const decoded = value.replace(/`([^0abefnrtuv])/g, '$1');
	const type = decoded.toLowerCase();
	return type !== '' && DC_NEW_ITEM_ALL_TYPES.some((t) => t.startsWith(type))
		? decoded
		: value;
}

/**
 * A PowerShell argument word up to its first statement terminator or
 * closer (`;`, `|`, `,`, `)`, `}`). Words are split on whitespace only, so
 * inside a quoted `-Command "..."` string a terminator stays glued to the
 * argument before it (`-ItemType Junction;`, `@p|Out-Null`). Used for the
 * splat word and the item type, and the item type is checked both with and
 * without the cut, so cutting inside a quoted value can only add a block.
 */
function dcPowerShellWordHead(word: string): string {
	const end = DC_PS_WORD_TERMINATOR.exec(word);
	return end ? word.slice(0, end.index) : word;
}

/**
 * Whether a New-Item target is a PowerShell provider-qualified path
 * (`FileSystem::C:\x`, `Microsoft.PowerShell.Core\FileSystem::C:\x`) or
 * starts with a multi-letter PowerShell drive (`Temp:\x`, a custom PSDrive
 * `OUTX:\`). Neither can be resolved here. A single-letter drive (`C:\x`)
 * is a file-system path and keeps the literal check.
 */
function dcIsPowerShellProviderPath(target: string): boolean {
	return target.includes('::') || /^[A-Za-z][\w.-]+:/.test(target);
}

/** Where a possible New-Item invocation's arguments start. */
interface DcNewItemCandidate {
	offset: number;
	/** At the start of a statement (a real call), not a mention in text. */
	commandPosition: boolean;
}

/**
 * Candidate New-Item invocations in the segment: command-position ones
 * first (the leading verb, then every statement start), then every other
 * `New-Item` occurrence. `truncated` is set when there are more than
 * DC_NEW_ITEM_MAX_CANDIDATES.
 */
function dcNewItemCandidates(segment: string): {
	candidates: DcNewItemCandidate[];
	truncated: boolean;
} {
	const candidates: DcNewItemCandidate[] = [];
	const add = (offset: number, commandPosition: boolean): boolean => {
		if (candidates.some((c) => c.offset === offset)) return true;
		if (candidates.length >= DC_NEW_ITEM_MAX_CANDIDATES) return false;
		candidates.push({ offset, commandPosition });
		return true;
	};
	const head = dcSegmentVerbMatch(segment, ['new-item', 'ni']);
	if (head) add(segment.length - head.rest.length, true);
	for (const m of segment.matchAll(DC_NEW_ITEM_STATEMENT)) {
		if (!add(m.index + m[0].length, true)) {
			return { candidates, truncated: true };
		}
	}
	for (const m of segment.matchAll(DC_NEW_ITEM_PIPE_HASHTABLE)) {
		const start = m[0].search(/(?:New-Item|ni)\b/i);
		const verbLength =
			start < 0
				? 0
				: (m[0].slice(start).match(/^(?:New-Item|ni)/i)?.[0].length ?? 0);
		if (start >= 0 && !add(m.index + start + verbLength, true)) {
			return { candidates, truncated: true };
		}
	}
	for (const m of segment.matchAll(DC_NEW_ITEM_GET_COMMAND)) {
		const call = /&\s*\(\s*(?:gcm|Get-Command)\s+ni\s*\)\s*/i.exec(m[0]);
		if (call && !add(m.index + call.index + call[0].length, true)) {
			return { candidates, truncated: true };
		}
	}
	for (const m of segment.matchAll(DC_NEW_ITEM_ANYWHERE)) {
		if (!add(m.index + m[0].length, false)) {
			return { candidates, truncated: true };
		}
	}
	return { candidates, truncated: false };
}

type DcNewItemVerdict =
	| { kind: 'none' }
	| { kind: 'link'; targets: string[] }
	| { kind: 'unverifiable'; why: string };

/**
 * Parse the arguments of one New-Item invocation. It is a link when the
 * item type is a prefix of a link type (the FileSystem provider accepts
 * `j`, `s`, `h`, `Sym`) or cannot be resolved statically (`-ItemType $t`).
 * Every `-Target` / `-Value` value is returned (PowerShell rejects a
 * repeated parameter, so checking all of them only adds safety).
 *
 * The result is unverifiable when the arguments cannot be split and name an
 * item type. For a command-position candidate it is also unverifiable when
 * a splatted `@params` word may supply the item type or the target, or when
 * a link type has no literal target (the target can come from the pipeline:
 * `'C:\x' | New-Item -ItemType Junction -Path l`). A mention in text
 * (`commandPosition` false) blocks only on a literal link type and target,
 * so prose such as `--body "thanks @octocat"` is not blocked.
 */
function dcEvaluateNewItemArgs(
	rest: string,
	commandPosition: boolean,
	decodeTypeEscapes: boolean,
	options?: DcJunctionCheckOptions,
): DcNewItemVerdict {
	const words = dcNewItemArgWords(rest);
	if (words === null) {
		return DC_NEW_ITEM_TYPE_HINT.test(rest) ||
			(commandPosition && DC_NEW_ITEM_SPLAT_HINT.test(rest))
			? {
					kind: 'unverifiable',
					why: 'has an unterminated quote or parenthesis in its arguments',
				}
			: { kind: 'none' };
	}
	let typeGiven = false;
	let isLink = false;
	let unprovableType = false;
	let splat = false;
	const targets: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i] as string;
		if (DC_NEW_ITEM_SPLAT_WORD.test(dcPowerShellWordHead(word))) {
			splat = true;
			continue;
		}
		const param = DC_PS_PARAM.exec(word);
		if (!param) continue;
		const role = dcNewItemParamRole((param[1] as string).toLowerCase());
		if (role === null) continue;
		let raw: string | undefined;
		if (param[2] === ':' && param[3] !== '') {
			raw = param[3];
		} else {
			raw = words[i + 1];
			i += 1;
		}
		if (raw === undefined) continue;
		if (role === 'type') {
			typeGiven = true;
			// The type with and without a glued terminator (`Junction;`).
			const values = new Set([
				dcPowerShellTypeValue(raw, decodeTypeEscapes),
				dcPowerShellTypeValue(dcPowerShellWordHead(raw), decodeTypeEscapes),
			]);
			for (const value of values) {
				const type = value.toLowerCase();
				if (dcLinkTargetUnprovable(value)) {
					isLink = true;
				} else if (
					type !== '' &&
					DC_NEW_ITEM_LINK_TYPES.some((t) => t.startsWith(type))
				) {
					isLink = true;
				}
			}
		} else {
			// A glued terminator stays in the target: text appended to an
			// outside path keeps it outside, and the containment check treats
			// `..;` / `..)` as outside (relative path starting with `..`).
			targets.push(dcPowerShellArgValue(raw));
		}
	}
	const defaultType = options?.psDefaultItemType?.toLowerCase();
	if (defaultType !== undefined && !typeGiven) {
		if (/^(?:%[^%]+%|\$[^\s]+)$/.test(defaultType)) unprovableType = true;
		else if (
			DC_NEW_ITEM_LINK_TYPES.some((type) => type.startsWith(defaultType))
		)
			isLink = true;
		else if (!['file', 'directory', 'container'].includes(defaultType))
			unprovableType = true;
	}
	const pipelineType = options?.pipedItemType?.toLowerCase();
	if (pipelineType !== undefined && !typeGiven) {
		if (DC_NEW_ITEM_LINK_TYPES.some((type) => type.startsWith(pipelineType))) {
			isLink = true;
			if (options?.pipedItemTarget !== undefined)
				targets.push(options.pipedItemTarget);
		} else if (!['file', 'directory', 'container'].includes(pipelineType))
			unprovableType = true;
	}
	if (unprovableType && commandPosition)
		return { kind: 'unverifiable', why: 'has an unprovable item type' };
	const explicitNonLink = typeGiven && !isLink;
	const explicitLink = isLink && targets.length > 0;
	if (commandPosition) {
		if (splat && !explicitNonLink && !explicitLink) {
			return {
				kind: 'unverifiable',
				why: 'passes its parameters by splatting (@name), so its item type and target cannot be read',
			};
		}
		if (isLink && targets.length === 0) {
			return {
				kind: 'unverifiable',
				why: 'creates a link without a literal -Target or -Value, so the target may come from the pipeline',
			};
		}
	}
	return explicitLink ? { kind: 'link', targets } : { kind: 'none' };
}

/**
 * Text as bash delivers it when it is written as unquoted shell words: each
 * backslash escape `\X` becomes `X` and every quote character is removed
 * (issue #4072). `powershell -Command` joins its arguments with spaces and
 * parses the result again, so from bash `New-Item -ItemType \Junction`,
 * `-T\ype Junction`, `"-ItemType" Junction`, `"-ItemType Junction"`, and
 * `-Target .\./x` reach PowerShell as `Junction`, `-Type`, `-ItemType`, and
 * `../x`. Quoting is not modeled, so text that bash would keep is also read
 * this way; that can only add a block.
 */
function dcBashDelivered(text: string): string {
	// One left-to-right pass, so `\\` is a literal backslash and cannot start
	// a continuation. A backslash-newline (LF or CRLF) is a line continuation
	// and bash removes both characters.
	return text
		.replace(/\\(\r?\n|[\s\S])/g, (_pair, ch: string) =>
			ch === '\n' || ch === '\r\n' ? '' : ch,
		)
		.replace(DC_PS_ANY_QUOTE_RE, '');
}

/**
 * Text as cmd.exe delivers it: each caret escape `^X` becomes `X`, and a
 * caret-newline is a line continuation (#4072, verified: `mklink /J l ^..\t`
 * and `.^.\t` create a junction to `..\t`). dcNormalizeCommand decodes a
 * caret only before a letter, digit, space, or `/`. Quoting is not modeled,
 * so a caret cmd would keep inside quotes is removed too; that can only add
 * a block.
 */
function dcCmdDelivered(text: string): string {
	return text.replace(/\^(\r?\n|[\s\S])/g, (_pair, ch: string) =>
		ch === '\n' || ch === '\r\n' ? '' : ch,
	);
}

/**
 * Text as cmd.exe receives it from Git Bash when bash keeps a double quote
 * literally (#4072): a `"` inside single quotes, or a `\"` escape, is passed
 * on as an argument character, and the MSYS runtime escapes it as `\"` on the
 * command line it builds for cmd.exe. mklink then reads `\X\`, a path from
 * the drive root (verified on real cmd.exe from Git Bash:
 * `cmd //c 'mklink /J l "sub"'` and `cmd //c "mklink /J l \"sub\""` both
 * create a junction to `C:\sub\`). Quotes bash removes itself are dropped,
 * as dcBashDelivered drops them. Returns undefined when bash keeps no
 * literal double quote, so the form adds nothing for ordinary quoting.
 */
function dcMsysDelivered(raw: string): string | undefined {
	const { tokens, literal } = dcBashTokens(raw);
	if (!literal) return undefined;
	return tokens
		.map((token) =>
			token.word === undefined ? token.sep : dcMsysQuoteArg(token.word),
		)
		.join('');
}

/** A bash word (its value once bash removes quotes and escapes) or separator text. */
type DcBashToken =
	| { word: string; sep?: undefined }
	| { word?: undefined; sep: string };

/**
 * Split text into bash words and the unquoted whitespace and operators
 * between them (#4072). Each word is the value bash passes on: quotes and
 * backslash escapes removed, a line continuation dropped. `literal` is true
 * when bash keeps a double quote in some word (inside single quotes, or a
 * `\"` escape). A NUL, which bash cannot pass, is read as `?`, so it never
 * reaches DC_MSYS_QUOTE.
 */
function dcBashTokens(raw: string): {
	tokens: DcBashToken[];
	literal: boolean;
} {
	const text = raw.replaceAll(DC_MSYS_QUOTE, '?');
	const tokens: DcBashToken[] = [];
	let word = '';
	let inWord = false;
	let quote: '' | "'" | '"' = '';
	let literal = false;
	const endWord = () => {
		if (inWord) tokens.push({ word });
		word = '';
		inWord = false;
	};
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote === "'") {
			if (ch === "'") quote = '';
			else {
				if (ch === '"') literal = true;
				word += ch;
			}
			continue;
		}
		if (ch === '\\' && i + 1 < text.length) {
			const next = text[i + 1];
			// Inside double quotes bash keeps a backslash before any other
			// character.
			if (quote === '"' && !'"\\$`\n\r'.includes(next)) {
				word += ch;
				continue;
			}
			i++;
			if (next === '\n') continue;
			if (next === '\r' && text[i + 1] === '\n') {
				i++;
				continue;
			}
			if (next === '"') literal = true;
			word += next;
			inWord = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = '';
			else word += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inWord = true;
			continue;
		}
		// Unquoted whitespace and shell operators end a bash word; they are
		// kept as written.
		if (DC_BASH_BREAKS.includes(ch)) {
			endWord();
			tokens.push({ sep: ch });
			continue;
		}
		word += ch;
		inWord = true;
	}
	endWord();
	return { tokens, literal };
}

/** Characters that end an unquoted bash word. */
const DC_BASH_BREAKS = ' \t\n\r;&|<>()`';

/** Marks a double quote MSYS adds around an argument (dcMsysQuoteArg). */
const DC_MSYS_QUOTE = '\u0000';

/**
 * One argument as the MSYS runtime writes it on the command line it builds
 * for a Windows program (#4072): an empty argument, or one that holds
 * whitespace or a double quote, is wrapped in double quotes, with each inner
 * `"` written `\"` and the backslashes before a `"` or the closing quote
 * doubled. Other arguments are written as they are. So `l &x` reaches cmd.exe
 * as `"l &x"`, where the `&` is quoted, and `"x"` reaches it as `"\"x\""`.
 */
function dcMsysQuoteArg(arg: string): string {
	if (arg !== '' && !/[ \t\n\r"]/.test(arg)) return arg;
	let out = DC_MSYS_QUOTE;
	let slashes = 0;
	for (const ch of arg) {
		if (ch === '\\') {
			slashes++;
			continue;
		}
		out +=
			ch === '"'
				? `${'\\'.repeat(slashes * 2 + 1)}"`
				: `${'\\'.repeat(slashes)}${ch}`;
		slashes = 0;
	}
	return `${out}${'\\'.repeat(slashes * 2)}${DC_MSYS_QUOTE}`;
}

/**
 * Run one link-creation arm on a segment as written and on each form a
 * shell delivers it in (#4072): bash (dcBashDelivered), cmd.exe
 * (dcCmdDelivered), and cmd.exe after bash (`cmd //c mklink ...` from Git
 * Bash). The command is blocked if any form blocks. Only a block is taken
 * from a delivered form; otherwise the result as written stands, so an
 * `undefined` still lets the later arms run.
 */
function dcCheckDeliveredForms(
	segment: string,
	check: (form: string) => string | null | undefined,
): string | null | undefined {
	const asWritten = check(segment);
	if (typeof asWritten === 'string') return asWritten;
	const bash = dcBashDelivered(segment);
	const forms = new Set([bash, dcCmdDelivered(segment), dcCmdDelivered(bash)]);
	forms.delete(segment);
	for (const form of forms) {
		const verdict = check(form);
		if (typeof verdict === 'string') return verdict;
	}
	return asWritten;
}

/**
 * Upper bound on mklink positional arguments (#4072). cmd.exe's mklink takes
 * exactly two (`mklink /J a b c` fails with "The syntax of the command is
 * incorrect"); a redirect operand can add one more. Past the bound the arm
 * fails closed, so the targets resolved per form stay bounded.
 */
const DC_MKLINK_MAX_POSITIONALS = 4;
/** Bound on all positionals, handle-duplication digits included. */
const DC_MKLINK_MAX_RAW_POSITIONALS = 4 * DC_MKLINK_MAX_POSITIONALS;
/** A cmd.exe handle duplication such as `2>&1` or `>&2`; it names no path. */
const DC_CMD_HANDLE_DUP_RE = /\d?[<>]&\d/g;

/**
 * The mklink arm of dcCheckJunctionCreation. Returns a block reason, null
 * when `mklink /J` or `/D` creates a link whose every target stays inside
 * cwd, or undefined when the segment creates no such link (so the later
 * arms still run). The segment is checked as written and in each delivered
 * form (dcCheckDeliveredForms, #4072): `mklink /\J`, `mklink "/J"`,
 * `mk"li"nk`, and a `.\./x` or `^..\x` target reach cmd.exe as `/J`,
 * `mklink`, and `../x` or `..\x`. Any form can block. A double quote bash
 * keeps literally reaches cmd.exe escaped as `\"` (dcMsysDelivered), so that
 * form and its cmd.exe delivery are checked too (dcMsysMklinkCommands):
 * every mklink command in the text a cmd launcher runs is read up to
 * cmd.exe's next command separator, with the quotes MSYS adds around an
 * argument that holds whitespace, and a `bash -c` command string is read as
 * a command line of its own. Launchers named by a variable (`"$COMSPEC"`)
 * or a glob, and input piped to cmd, are not read (#4082). The segment-level unwrapper strips only the launcher's
 * own quoting, so a body that switches between double and single quotes
 * (`cmd //c "echo a & mklink /J l"' "x"'`) loses its kept quote there.
 */
function dcCheckMklinkCreation(
	segment: string,
	cwd: string,
	depth = 0,
): string | null | undefined {
	const check = (form: string) => dcCheckMklinkCreationIn(form, cwd);
	const verdict = dcCheckDeliveredForms(segment, check);
	if (typeof verdict === 'string') return verdict;
	// Each bound below fails closed only when the text can name mklink. Line
	// breaks go too: bash joins `mk\<newline>link` and cmd.exe `mk^<newline>link`.
	const namesMklink = () =>
		/mklink/i.test(segment.replace(/["'\\^`\r\n]/g, ''));
	const msys = dcMsysDelivered(segment);
	if (msys !== undefined) {
		// Each launcher body is a suffix of the text, so the same mklink
		// command comes back once per launcher and per form: check it once.
		const checked = new Set<string>();
		for (const form of new Set([msys, dcCmdDelivered(msys)])) {
			const commands = dcMsysMklinkCommands(form);
			if (commands === undefined) {
				if (!namesMklink()) break;
				return `BLOCKED: Junction/symlink creation could not be verified: a command passed to cmd.exe with a kept double quote names mklink, or a cmd launcher, more than ${DC_MSYS_MAX_MKLINK} times, so a link target cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Run one mklink command with a link name and one literal target inside the working directory.`;
			}
			for (const command of commands) {
				if (checked.has(command)) continue;
				checked.add(command);
				// With the quotes MSYS adds, and without them, as the switch in
				// `mklink /J,"l x"` reaches mklink inside the added quotes.
				const blocked =
					check(command.replaceAll(DC_MSYS_QUOTE, '"')) ??
					check(command.replaceAll(DC_MSYS_QUOTE, ''));
				if (typeof blocked === 'string') return blocked;
			}
		}
	}
	// A command string run by `bash -c`, `sh -c` or `eval` is a command
	// line of its own, with its own quoting.
	const inners = dcShellCommandStrings(segment);
	if (inners === undefined) {
		if (namesMklink()) {
			return `BLOCKED: Junction/symlink creation could not be verified: a command runs more than ${DC_MSYS_MAX_MKLINK} \`bash -c\` or \`eval\` command strings around mklink, so a link target cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Run the mklink command on its own.`;
		}
	} else if (inners.length > 0 && depth >= DC_SHELL_C_MAX_DEPTH) {
		if (namesMklink()) {
			return `BLOCKED: Junction/symlink creation could not be verified: a command nests \`bash -c\` or \`eval\` more than ${DC_SHELL_C_MAX_DEPTH} deep around mklink, so a link target cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Run the mklink command without nested shells.`;
		}
	} else {
		for (const inner of inners) {
			const blocked = dcCheckMklinkCreation(inner, cwd, depth + 1);
			if (typeof blocked === 'string') return blocked;
		}
	}
	return verdict;
}

/** Bound on the mklink words and cmd launchers dcMsysMklinkCommands reads; past it, fail closed. */
const DC_MSYS_MAX_MKLINK = 8;
/** Bound on nested `bash -c` command strings dcCheckMklinkCreation reads. */
const DC_SHELL_C_MAX_DEPTH = 3;
/** A POSIX shell word: `bash`, `sh`, `ash`, `dash`, `zsh`, `ksh`, `mksh`, or `yash`, alone or at the end of a path. */
const DC_POSIX_SHELL_RE = /^(?:.*[\\/])?(?:ba|a|da|z|k|mk|ya)?sh(?:\.exe)?$/i;
/** A shell option cluster that includes `-c` (two linear checks, not one backtracking regex). */
function dcIsShellCFlag(word: string): boolean {
	return /^-[A-Za-z]+$/.test(word) && word.includes('c');
}

/**
 * The command strings a POSIX shell runs with `-c` in a segment
 * (`bash -c "cmd //c 'mklink ...'"`), and the words after the first `eval`
 * of each command joined with spaces, as bash delivers them (#4072). Undefined past
 * DC_MSYS_MAX_MKLINK strings.
 */
function dcShellCommandStrings(segment: string): string[] | undefined {
	const strings: string[] = [];
	let words: string[] = [];
	const endCommand = () => {
		// The words after the first `eval`, wherever it stands (`time eval`,
		// `command -p eval`); an `eval` inside them is read when that string
		// is checked.
		const evalAt = words.indexOf('eval');
		if (evalAt >= 0 && evalAt + 1 < words.length) {
			strings.push(words.slice(evalAt + 1).join(' '));
		}
		let shell = false;
		for (let i = 0; i < words.length; i++) {
			if (DC_POSIX_SHELL_RE.test(words[i])) shell = true;
			else if (shell && dcIsShellCFlag(words[i])) {
				// Options may follow -c (`bash -c -e '...'`, `bash -c -eo pipefail
				// '...'`); `-` and `--` end them. Each o or O in a short-option
				// cluster, the -c cluster included (`-co pipefail`), takes the
				// next word.
				const values = (cluster: string) => cluster.match(/[oO]/g)?.length ?? 0;
				let j = i + 1 + values(words[i]);
				while (j < words.length && /^[-+]/.test(words[j])) {
					if (words[j] === '--' || words[j] === '-') {
						j++;
						break;
					}
					j += /^[-+][A-Za-z]+$/.test(words[j]) ? 1 + values(words[j]) : 1;
				}
				if (j < words.length) strings.push(words[j]);
				shell = false;
				// The option words are bash's, never a shell name: resume after
				// them, so each word is scanned once.
				i = j;
			}
		}
		words = [];
	};
	for (const token of dcBashTokens(segment).tokens) {
		if (token.word !== undefined) words.push(token.word);
		else if (/[;&|()\n]/.test(token.sep)) endCommand();
	}
	endCommand();
	return strings.length > DC_MSYS_MAX_MKLINK ? undefined : strings;
}

/** A double quote cmd.exe reads: one bash kept, or one MSYS added. */
function dcIsMsysQuote(ch: string | undefined): boolean {
	return ch === '"' || ch === DC_MSYS_QUOTE;
}

/** A cmd.exe launcher word: `cmd` or `cmd.exe`, alone or at the end of a path. */
const DC_CMD_LAUNCHER_RE = /^(?:.*[\\/])?cmd(?:\.exe)?$/i;
/** A bash redirect operator: `>`, `>>`, `>|`, `<`, `<<`, `<<<`, `<>`, `>&`, `<&`, with a handle number or `&` before it. */
const DC_BASH_REDIRECT_RE = /(?:\d+|&)?(?:<<<|<<-?|<>|<&|>&|>>|>\||<|>)/y;

/**
 * End of the word that starts at pos in a command line MSYS built: a whole
 * argument MSYS quoted, or text up to the next bash break.
 */
function dcMsysWordEnd(form: string, pos: number): number {
	if (form[pos] === DC_MSYS_QUOTE) {
		const close = form.indexOf(DC_MSYS_QUOTE, pos + 1);
		return close < 0 ? form.length : close + 1;
	}
	let end = pos;
	while (
		end < form.length &&
		form[end] !== DC_MSYS_QUOTE &&
		!DC_BASH_BREAKS.includes(form[end])
	)
		end++;
	return end;
}

/** A word's value, without the quotes MSYS put around it. */
function dcMsysWordValue(word: string): string {
	return word.length >= 2 &&
		word[0] === DC_MSYS_QUOTE &&
		word.endsWith(DC_MSYS_QUOTE)
		? word.slice(1, -1)
		: word;
}

/**
 * The texts cmd launchers run in a command line MSYS built
 * (dcMsysDelivered), or undefined past DC_MSYS_MAX_MKLINK launchers (#4072).
 * A launcher is a bash word, anywhere in the command, that is `cmd` or
 * `cmd.exe` alone or at the end of a path after MSYS quote stripping
 * (`exec cmd`, `(cmd ...)`, bare `cmd.exe`, or behind a quoted path
 * (`"C:/.../cmd.exe"`)). A launcher past a variable assignment
 * (`FOO=1 cmd`) is NOT read — the demonstrated launcher positions above are
 * the supported set, and the assignment-prefixed spelling is disclosed as
 * not read in docs/shell-write-detection.md and tracked on #4082.
 * Text inside an argument
 * MSYS quotes is not a launcher, so `git commit -m 'fix cmd: mklink ...'`
 * is not read. After a launcher, further launchers, bash redirects
 * (`2>&1`, `>/dev/null`), and cmd.exe switches up to `/c` or `/k` are
 * skipped. cmd.exe /c removes the first and last quote of the text left
 * (dcCmdStripQuotes), so `cmd //c 'mklink /J l "x"'` runs
 * `mklink /J l \"x\"`; text that is exactly two quotes with no special
 * character between is also returned as is (dcCmdKeepsQuotes).
 */
function dcMsysCmdBodies(form: string): string[] | undefined {
	const bodies = new Set<string>();
	let launchers = 0;
	for (let i = 0; i < form.length; ) {
		if (DC_BASH_BREAKS.includes(form[i])) {
			i++;
			continue;
		}
		const end = dcMsysWordEnd(form, i);
		if (DC_CMD_LAUNCHER_RE.test(dcMsysWordValue(form.slice(i, end)))) {
			if (++launchers > DC_MSYS_MAX_MKLINK) return undefined;
			const start = dcMsysSkipLauncher(form, end);
			dcAddCmdBody(bodies, form.slice(start));
			// The skip stopped on text it does not model: also read what
			// follows the next /c or /k switch.
			if (DC_BASH_BREAKS.includes(form[start] ?? ' ')) {
				DC_CMD_RUN_SWITCH_RE.lastIndex = start;
				const run = DC_CMD_RUN_SWITCH_RE.exec(form);
				if (run) {
					dcAddCmdBody(
						bodies,
						form.slice(run.index + run[0].length).replace(/^[ \t]+/, ''),
					);
				}
			}
		}
		i = Math.max(end, i + 1);
	}
	return [...bodies];
}

/** A cmd.exe /c or /k switch word. */
const DC_CMD_RUN_SWITCH_RE = /(?<=[\s;&|<>()`])\/+[ckCK](?=[\s]|$)/g;

/**
 * Add the text cmd.exe /c runs from a body (dcCmdStripQuotes), and the body
 * as is when cmd.exe keeps its quotes (exactly two, with no special
 * character between).
 */
function dcAddCmdBody(bodies: Set<string>, body: string): void {
	bodies.add(dcCmdStripQuotes(body));
	if (dcCmdKeepsQuotes(body)) bodies.add(body);
}

/**
 * The text cmd.exe /c runs: when it starts with a double quote, that quote
 * and the last one are removed (cmd /? describes this for any text that is
 * not exactly two quotes around an executable name).
 */
function dcCmdStripQuotes(body: string): string {
	if (!dcIsMsysQuote(body[0])) return body;
	const last = Math.max(body.lastIndexOf('"'), body.lastIndexOf(DC_MSYS_QUOTE));
	return last > 0
		? `${body.slice(1, last)}${body.slice(last + 1)}`
		: body.slice(1);
}

/** True for text that is exactly two quotes with no special character between. */
function dcCmdKeepsQuotes(body: string): boolean {
	if (!dcIsMsysQuote(body[0])) return false;
	let i = 1;
	while (i < body.length && !dcIsMsysQuote(body[i])) {
		if ('&<>()@^|'.includes(body[i])) return false;
		i++;
	}
	return i < body.length && body.slice(i + 1).trim() === '';
}

/**
 * Position after the launchers, bash redirects, and cmd.exe switches that
 * follow a launcher ending at pos. Switches stop after `/c` or `/k`, since
 * cmd.exe reads the rest as the command.
 */
function dcMsysSkipLauncher(form: string, pos: number): number {
	let switches = true;
	for (;;) {
		while (form[pos] === ' ' || form[pos] === '\t') pos++;
		if (pos >= form.length) return pos;
		DC_BASH_REDIRECT_RE.lastIndex = pos;
		const redirect = DC_BASH_REDIRECT_RE.exec(form);
		if (redirect) {
			pos = DC_BASH_REDIRECT_RE.lastIndex;
			while (form[pos] === ' ' || form[pos] === '\t') pos++;
			// The redirect's file, or a handle such as the `1` of `2>&1`.
			pos = dcMsysWordEnd(form, pos);
			continue;
		}
		const end = dcMsysWordEnd(form, pos);
		if (end === pos) return pos;
		const word = form.slice(pos, end);
		if (DC_CMD_LAUNCHER_RE.test(dcMsysWordValue(word))) {
			switches = true;
		} else if (switches && word.startsWith('/')) {
			if (/^\/+[ck]$/i.test(word)) switches = false;
		} else return pos;
		pos = end;
	}
}

/**
 * The mklink commands in text as cmd.exe receives it (#4072). Only the text a
 * cmd launcher runs is read, since only cmd.exe runs mklink
 * (dcMsysCmdBodies). Each `mklink` word there starts a command that runs to
 * cmd.exe's next unquoted `&`, `|`, or newline, so a chain such as
 * `echo a & mklink ...` is read. The quotes MSYS adds around an argument
 * with whitespace count, so the `&` in `"l &x"` does not end the command.
 * One pass over each text; more than DC_MSYS_MAX_MKLINK launchers or mklink
 * words returns undefined (fail closed), so the commands checked stay
 * bounded by a fixed multiple of the text length.
 */
function dcMsysMklinkCommands(text: string): string[] | undefined {
	const bodies = dcMsysCmdBodies(text);
	if (bodies === undefined) return undefined;
	const commands: string[] = [];
	for (const body of bodies) {
		const found = dcMklinkCommandsIn(body);
		if (found === undefined) return undefined;
		commands.push(...found);
	}
	return commands;
}

/** The mklink commands in one text cmd.exe runs (dcMsysMklinkCommands). */
function dcMklinkCommandsIn(form: string): string[] | undefined {
	const starts: number[] = [];
	const word = /mklink/gi;
	for (let m = word.exec(form); m !== null; m = word.exec(form)) {
		if (m.index > 0 && /[A-Za-z0-9_]/.test(form[m.index - 1])) continue;
		starts.push(m.index);
		if (starts.length > DC_MSYS_MAX_MKLINK) return undefined;
	}
	const commands: string[] = [];
	const open: number[] = [];
	let next = 0;
	let quoted = false;
	for (let i = 0; next < starts.length || open.length > 0; i++) {
		while (next < starts.length && starts[next] <= i) open.push(starts[next++]);
		const ch = form[i];
		const end =
			i >= form.length ||
			(!quoted && (ch === '&' || ch === '|' || ch === '\n'));
		if (end) {
			for (const start of open) commands.push(form.slice(start, i));
			open.length = 0;
			if (i >= form.length) break;
		} else if (dcIsMsysQuote(ch)) {
			quoted = !quoted;
		} else if (ch === '^' && !quoted) {
			i++; // cmd.exe reads the next character literally
		}
	}
	return commands;
}

/**
 * Match the mklink verb, also when cmd.exe's own delimiters glue it to its
 * arguments (#4072, verified: `mklink/J l T`, `mklink,/J,l,T`, `mklink;/J`,
 * and `mklink=/J` create a junction). The glued form is tried only when the
 * plain word does not match.
 */
function dcMklinkHead(segment: string): { rest: string } | null {
	const head = dcSegmentVerbMatch(segment, ['mklink']);
	if (head) return head;
	// The prefix and verb classes are disjoint, so the match is linear.
	const glued = /^([({\s]*[^\s/,;=({]+)([/,;=][\s\S]*)$/.exec(segment);
	if (!glued) return null;
	const split = dcSegmentVerbMatch(`${glued[1]} ${glued[2]}`, ['mklink']);
	return split ? { rest: ` ${glued[2]}` } : null;
}

/**
 * One form of the mklink arm, read with cmd.exe's own argument grammar
 * (cmd-delete-grammar, verified against real cmd.exe for rd/del in PR #3499
 * and for mklink in #4072):
 * - tokens split on unquoted whitespace and `, ; = ( ) < > | &`, so
 *   `mklink /J,l,T` and `mklink /J l;T` are read as `/J l T`;
 * - in each token the text before the first unquoted `/` is positional and
 *   the text after it is switch text, so `l/J T` and `l T/J` carry the
 *   switch, and `../x` is the positional `..` (cmd rejects `x` as a switch);
 * - switch text holding `j` or `d` makes a directory link (`/J/D` is
 *   accepted, `/JD` is rejected; reading both as a link can only add a
 *   block).
 * A word that holds a variable or another unresolvable form fails closed
 * whatever switches are present, because cmd.exe expands it before mklink
 * reads its arguments and the last switch wins (verified: `mklink %SW% l T`
 * with SW=/J, and `mklink /H l %X%` with X=`T /J`, create a junction).
 * Every positional after the first is checked as a target (a redirect
 * operand can come first), resolved with Windows path rules because mklink
 * runs only under cmd.exe. More than DC_MKLINK_MAX_POSITIONALS fails closed.
 */
function dcCheckMklinkCreationIn(
	segment: string,
	cwd: string,
): string | null | undefined {
	// Root-relative /mklink text is not an invocation; it can be a quoted path
	// argument in retained cmd text after multiple launchers.
	if (/^\s*\/mklink\s/i.test(segment)) return undefined;
	const head = dcMklinkHead(segment);
	if (!head) return undefined;
	// cmd.exe expands variables before mklink splits its arguments, so the
	// whitespace words are checked (`%V:a=b%` holds a `=` delimiter).
	for (const word of head.rest.split(/\s+/)) {
		if (
			word.length > 0 &&
			dcLinkTargetUnprovable(word) &&
			!/^\/(?:j|d|h)$/i.test(word)
		) {
			return dcUnresolvableLinkTargetReason(
				'Junction/symlink',
				'mklink',
				word,
				cwd,
			);
		}
	}
	const positionals: string[] = [];
	for (const token of dcScanCmdTokens(head.rest)) {
		const { prefix, switchText } = dcSplitCmdSwitchToken(token);
		if (switchText !== undefined && /^[jdh]{1,3}$/i.test(switchText)) {
			// A valid mklink switch is not a target.
		} else if (switchText !== undefined) {
			const whole = token.replace(/["']/g, '');
			if (whole.length > 0) positionals.push(whole);
			continue;
		}
		const word = prefix.replace(/["']/g, '');
		if (word.length > 0) positionals.push(word);
	}
	// mklink always creates a link; /H and switchless forms still have targets.
	// A handle duplication (`2>&1`, `>&2`) names no path, so it does not count
	// toward the cap; `cmd /c mklink /J l T >nul 2>&1` stays allowed. Only the
	// count uses the stripped text: every positional above is still checked
	// as a target, so stripping can never hide one.
	let counted = 0;
	for (const token of dcScanCmdTokens(
		head.rest.replace(DC_CMD_HANDLE_DUP_RE, ' '),
	)) {
		if (dcSplitCmdSwitchToken(token).prefix.replace(/"/g, '').length > 0) {
			counted++;
		}
	}
	// The raw count stays bounded too, so a command of many handle
	// duplications cannot make the target loop below unbounded.
	if (
		counted > DC_MKLINK_MAX_POSITIONALS ||
		positionals.length > DC_MKLINK_MAX_RAW_POSITIONALS
	) {
		if (head.rest.length > 32_768 && /^\s*\/mklink\b/i.test(segment))
			return undefined;
		return `BLOCKED: Junction/symlink creation could not be verified: a mklink command has ${Math.max(counted, positionals.length)} path arguments, more than the ${DC_MKLINK_MAX_POSITIONALS} this check reads, so a link target cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Use one mklink command with a link name and one literal target inside the working directory.`;
	}
	const targets = positionals.slice(1);
	if (targets.length === 0) return undefined;
	for (const target of targets) {
		const resolved = path.win32.resolve(cwd, target);
		const rel = path.win32.relative(cwd, resolved);
		if (rel.startsWith('..') || path.win32.isAbsolute(rel)) {
			return `BLOCKED: Junction/symlink creation targeting path outside working directory: mklink target "${dcSafeDiagnosticValue(target)}" resolves to "${dcSafeDiagnosticValue(resolved)}" which is outside "${dcSafeDiagnosticValue(cwd)}". Creating junctions to external paths and then deleting them recursively can destroy data.`;
		}
	}
	return null; // every target is inside cwd — allow
}

/**
 * The New-Item arm of dcCheckJunctionCreation (issue #4065). Returns a block
 * reason, null when a link is created and every target stays inside cwd, or
 * undefined when the segment creates no New-Item link (so the later arms
 * still run). The segment is checked as written (PowerShell's own grammar)
 * and in each form bash or cmd.exe delivers it in (dcCheckDeliveredForms,
 * #4072); any form can block.
 */
function dcCheckNewItemLinkCreation(
	segment: string,
	cwd: string,
	options?: DcJunctionCheckOptions,
): string | null | undefined {
	const commandOptions = {
		...dcCommandLevelJunctionOptions(segment),
		...options,
	};
	return dcCheckDeliveredForms(segment, (form) =>
		dcCheckNewItemLinkCreationIn(form, cwd, commandOptions),
	);
}

/**
 * One form of the New-Item arm. Every candidate invocation is evaluated and
 * any one of them can block, so a later `New-Item` mention cannot shadow the
 * real command.
 */
function dcCheckNewItemLinkCreationIn(
	segment: string,
	cwd: string,
	options?: DcJunctionCheckOptions,
): string | null | undefined {
	// A link needs an item-type parameter or a splat; without either no
	// candidate can be one, and the candidate scan is skipped.
	if (
		!DC_NEW_ITEM_TYPE_HINT.test(segment) &&
		!DC_NEW_ITEM_SPLAT_HINT.test(segment) &&
		options?.psDefaultItemType === undefined &&
		options?.pipedItemType === undefined
	) {
		return undefined;
	}
	const { candidates, truncated } = dcNewItemCandidates(segment);
	const indirect = /&\s*\(\s*(?:gcm|Get-Command)\s+ni\s*\)\s*/i.exec(segment);
	if (indirect) {
		const offset = indirect.index + indirect[0].length;
		if (!candidates.some((candidate) => candidate.offset === offset)) {
			candidates.unshift({ offset, commandPosition: true });
		}
	}
	// Past the bound, an unexamined candidate could still block: one with an
	// item type, or one with a splat. An earlier candidate's arguments do not
	// reliably contain a later splat, because a `(...)` group hides it
	// (`(ni x0), ... (ni @p)`), so the arm fails closed on either hint.
	if (
		truncated &&
		(DC_NEW_ITEM_TYPE_HINT.test(segment) ||
			DC_NEW_ITEM_SPLAT_HINT.test(segment))
	) {
		return dcUnverifiableNewItemReason(
			`appears more than ${DC_NEW_ITEM_MAX_CANDIDATES} times in one command`,
			cwd,
		);
	}
	// Targets already proven inside cwd, shared across candidates so each
	// distinct target is resolved once. Bounded like the candidates:
	// PowerShell rejects a repeated -Target, so a long list only costs time.
	const checkedInside = new Set<string>();
	let sawLink = false;
	for (const { offset, commandPosition } of candidates) {
		const pipeMatch = /@\{([^}]*)\}\s*\|/i.exec(segment);
		const localOptions = pipeMatch
			? { ...options, ...dcCommandLevelJunctionOptions(segment) }
			: options;
		const verdict = dcEvaluateNewItemArgs(
			segment.slice(offset),
			commandPosition,
			options?.decodeTypeEscapes === true,
			localOptions,
		);
		if (verdict.kind === 'none') continue;
		if (verdict.kind === 'unverifiable') {
			return dcUnverifiableNewItemReason(verdict.why, cwd);
		}
		for (const rawTarget of verdict.targets) {
			const target = rawTarget.trim();
			if (checkedInside.has(target)) continue;
			if (checkedInside.size >= DC_NEW_ITEM_MAX_CANDIDATES) {
				return dcUnverifiableNewItemReason(
					`names more than ${DC_NEW_ITEM_MAX_CANDIDATES} link targets`,
					cwd,
				);
			}
			const reason = dcNewItemTargetBlockReason(target, cwd);
			if (reason !== null) return reason;
			checkedInside.add(target);
		}
		sawLink = true;
	}
	return sawLink ? null : undefined;
}

/**
 * Block reason for one New-Item link target, or null when it is a literal
 * path that resolves inside cwd.
 */
function dcNewItemTargetBlockReason(
	target: string,
	cwd: string,
): string | null {
	if (/^[A-Za-z]:([^\\/]|$)/.test(target)) {
		return `BLOCKED: Junction/symlink creation with a drive-relative target: New-Item target "${dcSafeDiagnosticValue(target)}" cannot be resolved without the drive's current directory, so it cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}".`;
	}
	if (dcLinkTargetUnprovable(target)) {
		return dcUnresolvableLinkTargetReason(
			'Junction/symlink',
			'New-Item',
			target,
			cwd,
		);
	}
	if (dcIsPowerShellProviderPath(target)) {
		return `BLOCKED: Junction/symlink creation with a PowerShell provider path: New-Item target "${dcSafeDiagnosticValue(target)}" is provider-qualified or names a PowerShell drive, which cannot be resolved here, so it cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Use a literal file-system path inside the working directory.`;
	}
	const resolved = path.resolve(cwd, target);
	const rel = path.relative(cwd, resolved);
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		return `BLOCKED: Junction/symlink creation targeting path outside working directory: New-Item target "${dcSafeDiagnosticValue(target)}" resolves to "${dcSafeDiagnosticValue(resolved)}" which is outside "${dcSafeDiagnosticValue(cwd)}". This pattern caused the K2.6 data-loss incident.`;
	}
	return null;
}

/**
 * Block reason for a New-Item command whose link type or target cannot be
 * read reliably (issue #4065). `why` is fixed text, never command text.
 */
function dcUnverifiableNewItemReason(why: string, cwd: string): string {
	return `BLOCKED: Junction/symlink creation could not be verified: a New-Item command ${why}, so a link target cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Use one New-Item command with literal -ItemType and -Target values inside the working directory.`;
}

/**
 * Block reason for a link-creation target that dcLinkTargetUnprovable
 * rejects (issue #4065). The target's runtime value is unknown, so it cannot
 * be proven to stay inside cwd and the check fails closed.
 */
function dcUnresolvableLinkTargetReason(
	linkKind: 'Junction/symlink' | 'Symlink',
	verb: 'mklink' | 'New-Item' | 'ln' | 'cp',
	target: string,
	cwd: string,
): string {
	return `BLOCKED: ${linkKind} creation with an unresolvable target: ${verb} target "${dcSafeDiagnosticValue(target)}" contains a variable, home shorthand, or command substitution that cannot be resolved, so it cannot be proven to stay inside the working directory "${dcSafeDiagnosticValue(cwd)}". Use a literal path inside the working directory.`;
}

export {
	dcIsSwitchClusterText,
	dcParseWindowsRecursiveDelete,
} from './cmd-delete-grammar';

/**
 * Whether a whitespace-delimited cmd.exe argument behaves like a switch
 * cluster (issue #3495): a leading `/` followed by switch text where EVERY
 * slash-separated segment is 1–2 ASCII letters — `/s`, `/S`, `/q`, `/s/q`,
 * `/sq`, `/qs`. Path-like tokens never qualify: `/share` and `/src/old`
 * carry multi-letter segments, and a quoted token (`"/s"`, `"a/share/b"`)
 * does not start with `/`. Verified against real cmd.exe: a quoted `"/s"`
 * is treated as a path, and `/sq` is rejected by cmd itself ("Parameter
 * format not correct"), so classifying these clusters as switches is at
 * worst fail-closed parity. Grammar text lives in ./cmd-delete-grammar.
 */
export function dcIsWindowsSwitchCluster(token: string): boolean {
	if (!/^\/[A-Za-z]/.test(token)) return false;
	return dcIsSwitchClusterText(token.slice(1));
}

/**
 * Extract candidate target paths from a destructive PowerShell command.
 * Handles both `Remove-Item <path> -Recurse` and `Remove-Item -Recurse <path>` orderings.
 *
 * #3539 W6 (RC-7): the parameter walk is INDEX-BASED (the old loop consumed
 * tokens through a for-of while looking the SAME token up again with
 * `tokens.indexOf(tok)` — a repeated `-Path` bound its value to the FIRST
 * occurrence's index, so every repeat after the first dropped its target)
 * and colon-glued `-Param:Value` parameters split (`-Path:/etc` is ONE
 * token real PowerShell 5.1 binds as flag+value; the left side keeps its
 * value-taking semantics and the right side IS the value). The verb word is
 * matched through dcNormalizeVerbWord (quoted/escaped/path-qualified
 * spellings resolve to the cmdlet).
 */
export function dcExtractPowerShellTargets(segment: string): string[] {
	const stripQuotes = (p: string): string => p.replace(/^["']|["']$/g, '');
	const head = dcSegmentVerbMatch(segment, [
		'remove-item',
		'ri',
		'rm',
		'rmdir',
		'del',
		'erase',
		'rd',
	]);
	if (!head) return [];

	// Tokenize remainder; quoted strings count as one token
	const tokens: string[] = head.rest.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];

	const targets: string[] = [];
	// Flags that consume a VALUE (space-separated next token, or the glued
	// colon right side).
	const valueFlags = new Set([
		'-literalpath',
		'-path',
		'-filter',
		'-include',
		'-exclude',
		'-lp', // alias for -LiteralPath in PS 7+
	]);
	// Boolean switch parameters whose glued right side is an expression
	// (`-Recurse:$true`), never a path — dropped, not extracted.
	const switchFlags = new Set([
		'-recurse',
		'-force',
		'-confirm',
		'-whatif',
		'-passthru',
		'-verbose',
		'-debug',
		'-hidden',
		'-erroraction',
		'-warningaction',
		'-informationaction',
	]);
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === undefined) break;
		if (!tok.startsWith('-')) {
			// Non-flag positional argument → path target
			const cleaned = stripQuotes(tok);
			if (cleaned) targets.push(cleaned);
			continue;
		}
		// Colon-glued `-Param:Value` split: the left keeps its flag
		// semantics, the right is the bound value.
		let flagName = tok.toLowerCase();
		let gluedValue: string | null = null;
		const colon = tok.indexOf(':');
		if (colon !== -1) {
			flagName = tok.slice(0, colon).toLowerCase();
			gluedValue = tok.slice(colon + 1);
		}
		if (valueFlags.has(flagName)) {
			if (gluedValue !== null) {
				const val = stripQuotes(gluedValue);
				if (val) targets.push(val);
				continue;
			}
			const next = tokens[i + 1];
			if (next !== undefined) {
				const val = stripQuotes(next);
				if (val) targets.push(val);
				i++; // the value token is consumed
			}
			continue;
		}
		if (switchFlags.has(flagName)) {
			// A glued boolean expression (-Recurse:$true) is not a path.
			continue;
		}
		// Unknown flag: a glued right side extracts fail-closed (parity with
		// the space-separated positional push); a spaced next word falls
		// through to the positional branch on the next iteration.
		if (gluedValue !== null && gluedValue !== '') {
			targets.push(stripQuotes(gluedValue));
		}
	}
	return targets;
}

/** Internals pinned by unit tests. */
export const _test_exports = { dcMsysCmdBodies, dcMsysDelivered };
