/**
 * Shared Windows-executor wrapper declaration predicates (#3145).
 *
 * The wrapper-detection regexes lived as four byte-identical copies
 * (resolveWindowsWriteAuthority, the gate's detect() closure, and both
 * explain-service branches). Byte-divergence between those copies was the
 * exact defect class of review rounds 5-7 (one copy drifting flipped
 * explain-vs-gate verdicts), so this module is now the single definition.
 *
 * Switch tolerance (PRR-002): cmd.exe accepts switches between the binary
 * and /c — `cmd /d /s /c copy a b`, `cmd /q /c`, `cmd /v:on /c`. The
 * previous bare-`/c` regexes let every switch form fall through the
 * authority ladder to the POSIX-only reading, which has no `copy`/`move`
 * vocabulary — an out-of-scope write admitted. The same tolerance applies
 * to the PowerShell wrapper strips (PRR-009): `powershell -NoProfile
 * -Command "…"` must unwrap for the (now-authoritative) Windows reading to
 * see the payload.
 */

/**
 * cmd.exe switches that may appear before /c or /k (optionally :on/:off).
 * `\/{1,2}` covers the MSYS double-slash spelling (#3491 publication
 * condition): Git Bash translates `cmd //k "…"` to `/k` when spawning the
 * native binary (executed ground truth: `cmd //k "copy a b"` copies), so the
 * authority must select for both spellings.
 */
const CMD_SWITCH = String.raw`\/{1,2}[a-z](?::(?:on|off))?`;

/**
 * cmd.exe binary head, BARE or ABSOLUTE path-qualified (#3539 W6 / RC-8):
 * `cmd`, `cmd.exe`, `C:\Windows\System32\cmd.exe`, `C:/Windows/System32/cmd.exe`,
 * `/usr/bin/cmd`, `\Windows\system32\cmd.exe` — case-insensitive (all these
 * regexes carry /i), optional extension, both separator directions. RELATIVE
 * spellings (`./cmd`, `somedir\cmd`) deliberately do NOT match: they name
 * project-local programs, not the Windows shell (the same absolute-only rule
 * the destructive verb normalizer applies).
 */
const CMD_BINARY = String.raw`(?:cmd|(?:[A-Za-z]:)?(?:[\\/][^\s\\/]*)*[\\/]cmd)(?:\.exe)?`;

/**
 * Statement-position cmd /c or /k declaration (switch-tolerant). #3539
 * closure F-4: /k parity — `cmd /k copy a b` executes the payload and KEEPS
 * the shell open (executed ground truth: the copy happens), so the win32
 * authority must select for it exactly as for /c; the strip prefix below
 * already modeled `\/[ck]`. #3491 publication condition: `\/{1,2}` also
 * selects the MSYS double-slash spelling (`cmd //c`, `cmd //k`) — Git Bash
 * passes the single-slash switch to the native binary (executed GT).
 */
export const CMD_WRAPPER_DECLARATION = new RegExp(
	String.raw`(?:^|[;|&\n])\s*${CMD_BINARY}\s+(?:${CMD_SWITCH}\s+)*\/{1,2}[ck](?:\s|$)`,
	'i',
);

/** Statement-position powershell/pwsh -Command declaration. */
export const PS_WRAPPER_DECLARATION =
	/(?:^|[;|&\n])\s*(?:powershell|pwsh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*-command(?:\s|$)/i;

/** Loose powershell phrase (segment start or pipe) used by the ladder. */
export const PS_WRAPPER_LOOSE = /(?:^|\|)\s*(?:powershell|pwsh)(?:\.exe)?\s+-/i;

/**
 * True when the command explicitly declares a Windows executor at a
 * statement boundary: a cmd /c wrapper (any switches) or a
 * powershell/pwsh -Command wrapper.
 */
export function declaresWindowsWrapper(command: string): boolean {
	return (
		CMD_WRAPPER_DECLARATION.test(command) ||
		PS_WRAPPER_DECLARATION.test(command)
	);
}

/** Same declaration, additionally accepting the pipe-adjacent loose form. */
export function declaresWindowsWrapperLoose(command: string): boolean {
	return declaresWindowsWrapper(command) || PS_WRAPPER_LOOSE.test(command);
}

/**
 * Leading prefix that positions a cmd builtin (copy/move): an if-exist
 * guard, a switch-tolerant `cmd … /c`, or call/start. Anchored variants of
 * the cmd copy/move matchers compose this so `cmd /d /s /c copy a b` is
 * detected like bare `cmd /c copy a b`.
 */
export const CMD_BUILTIN_PREFIX = new RegExp(
	String.raw`(?:(?:^|\s)(?:if\s+(?:not\s+)?exist\s+(?:"[^"]*"|\S+)\s+)|(?:^|[;|&\n])\s*${CMD_BINARY}\s+(?:${CMD_SWITCH}\s+)*\/{1,2}[ck]\s+|(?:^|\s)(?:call|start)\s+)*`,
	'i',
);

/** Strip pattern for a cmd /c or /k wrapper with any switches (both slash spellings). */
export const CMD_STRIP_PREFIX = new RegExp(
	String.raw`^${CMD_BINARY}\s+(?:${CMD_SWITCH}\s+)*\/{1,2}[ck]\s+`,
	'i',
);

/** Strip pattern for a powershell/pwsh -Command/-c wrapper with switches. */
export const PS_STRIP_PREFIX =
	/^(?:powershell|pwsh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*-(?:command|c)\s+/i;

/**
 * Observed host shell for the OpenCode 2 `shell` tool (#3346).
 *
 * The v2 host resolves the shell a `shell`-tool command actually executes
 * (user-configured shell, else `$SHELL` when compatible+executable, else on
 * win32 the first of pwsh → powershell → Git Bash → COMSPEC, else a POSIX
 * fallback) and REPORTS it to plugins through the
 * `@opencode/plugin` v2 `ctx.shell.hook("create.before", …)` payload
 * (`{ command, cwd, timeout, shell, env }`; hook added upstream 2026-07-29,
 * present across the vendored 2.0.26/2.0.29 pin). `registerV2ShellHooks`
 * (src/host/v2/hooks.ts) records that authoritative observation here; the
 * write gate (`resolveWindowsWriteAuthority` call site in
 * guardrails/tool-before.ts) and `/swarm guardrail explain`
 * (guardrail-explain-service.ts) read it so both key cmd/powershell grammar
 * inheritance on the shell the host actually runs instead of the platform.
 *
 * Authoritative hook observations ONLY — no environment seeding (plan-critic
 * r2: a seeded `$SHELL` value treated as authoritative could null the win32
 * fallback and fail the gate open on the first call, and synchronous PATH
 * probing would run before any registration timeout exists). Before the
 * first report the resolver falls back to the platform-keyed interim from
 * #3326, which is never wider than the pre-#3346 behavior. The v1 host has
 * no `shell` tool dispatch and never writes this store.
 */
let observedHostShell: string | undefined;

/** Record the host-reported shell for the `shell` tool (latest wins). */
export function recordObservedHostShell(shell: string): void {
	if (typeof shell !== 'string' || shell.trim() === '') return;
	observedHostShell = shell;
}

/** The host-reported shell for the `shell` tool, when one has been observed. */
export function getObservedHostShell(): string | undefined {
	return observedHostShell;
}

/** Test seam: clear the observed host shell. */
export function resetObservedHostShell(): void {
	observedHostShell = undefined;
}

/**
 * True when a host-reported shell is cmd.exe (`cmd`, `cmd.exe`, alone or at
 * the end of a path; separator-independent like {@link
 * hostShellGrammarFamily}). The destructive guard then treats every
 * top-level segment of a `shell`-tool command as a cmd.exe statement
 * (PR #4160 round 2, Stage B). Undefined (no host report) is false.
 */
export function hostShellIsCmd(hostShell: string | undefined): boolean {
	if (typeof hostShell !== 'string') return false;
	return hostShellLeafName(hostShell) === 'cmd';
}

/**
 * The lower-case leaf name of a host-reported shell, without `.exe`. A
 * report may carry surrounding quotes (`"C:\Program Files\…\pwsh.exe"`),
 * which are not part of the name (Stage B round 4, R-2).
 */
function hostShellLeafName(hostShell: string): string {
	const unquoted = hostShell.trim().replace(/^(["'])(.*)\1$/s, '$2');
	const leaf = unquoted.split(/[\\/]/).filter(Boolean).pop() ?? unquoted;
	return leaf.replace(/\.exe$/i, '').toLowerCase();
}

/**
 * Whether the destructive guard reads a top-level segment as a cmd.exe
 * statement. Only the `shell` tool runs on the host's shell: when the host
 * reported one, that report decides ({@link hostShellIsCmd}); with no report
 * yet, win32 counts as cmd.exe for every segment (Stage B round 4, R-1).
 * This is stricter than the write authority's interim, which before a report
 * picks a Windows grammar on win32 only when the command's content looks
 * like one. The `bash` tool always runs bash.
 */
export function shellToolTopLevelIsCmd(
	tool: string,
	hostShell: string | undefined,
	platform: NodeJS.Platform,
): boolean {
	if (tool !== 'shell') return false;
	if (typeof hostShell === 'string' && hostShell.trim() !== '') {
		return hostShellIsCmd(hostShell);
	}
	return platform === 'win32';
}

/**
 * Classify a host-reported shell path into the grammar family the write
 * detectors should apply for the `shell` tool: a PowerShell-family binary
 * (powershell/pwsh) or cmd.exe keeps a Windows grammar eligible; ANY other
 * basename (bash, zsh, sh, dash, ksh, fish, nu, …) is a POSIX-family
 * executor. Separator-independent basename: the host may report a Windows
 * path while the gate evaluates under an injected POSIX platform (and vice
 * versa), so `path.basename` — which is separator-bound to the host — is
 * never used here (mirrors `basenameAnySep` in shell-write-detect.ts).
 */
export function hostShellGrammarFamily(hostShell: string): 'windows' | 'posix' {
	const name = hostShellLeafName(hostShell);
	return name === 'powershell' || name === 'pwsh' || name === 'cmd'
		? 'windows'
		: 'posix';
}
