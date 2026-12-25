/**
 * Human-only `opencode-swarm run <subcommand>` calls in agent text: shell
 * commands (`createHumanOnlyScanner`, shared by the live gate and `/swarm
 * guardrail explain`) and written files or patches
 * (`writesHumanOnlyInvocation`).
 *
 * The loose patterns read any statement that names the CLI. Every other rule
 * reads only a statement for which `readSwarmCli` finds a CLI call, so a path,
 * a file argument or a search pattern with the same name is no call. The text
 * as it was written is always read first; each other reading can only add a
 * refusal. Reading is not complete: a script, or a value from an earlier call,
 * is left to the CLI, which refuses these commands in a marked shell.
 */

import { HUMAN_ONLY_SWARM_COMMANDS } from '../../commands/tool-policy';
import {
	AGENT_SHELL_ENV,
	HOST_SESSION_ENV,
	HUMAN_ONLY_OVERRIDE_ENV,
} from '../../utils/agent-shell-marker';
import {
	carrierRun,
	commandBaseName,
	countLeadingAssignments,
	expandBraces,
	globYields,
	MAX_BRACE_WORDS,
	peelStatement,
	type ShellWord,
	splitShellWords,
	statementWords,
} from './command-carriers';
import {
	dcCollectSegmentOccurrences,
	dcSplitSegments,
	dcUnwrapWrappers,
} from './destructive-command';
import { stripBashRedirects } from './shell-redirect-strip';

const MAX_CARRIER_DEPTH = 4;
const MAX_RUNNER_OPTIONS = 64; // keeps the scan of every later word linear

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type HumanOnlyFinding =
	| { kind: 'named'; name: string }
	/** `variable` is null when the command clears the whole environment. */
	| { kind: 'environment'; variable: string | null }
	| { kind: 'unresolved' };

const UNRESOLVED: HumanOnlyFinding = { kind: 'unresolved' };
const PRECEDENCE = { named: 0, environment: 1, unresolved: 2 } as const;

/** The first reading that gives the strongest finding. */
function strongest(
	readings: (() => HumanOnlyFinding | null)[],
): HumanOnlyFinding | null {
	let best: HumanOnlyFinding | null = null;
	for (const read of readings) {
		const found = read();
		if (found === null) continue;
		if (best === null || PRECEDENCE[found.kind] < PRECEDENCE[best.kind]) {
			best = found;
		}
		if (best.kind === 'named') break;
	}
	return best;
}

/** What a finding says in the gate (`message`) and in explain (`rule`). */
export function describeHumanOnlyFinding(finding: HumanOnlyFinding): {
	message: string;
	rule: string;
} {
	if (finding.kind === 'named') {
		const { name } = finding;
		return {
			message:
				`BLOCKED: "${name}" is a human-only swarm command and may not be invoked from shell by an agent. ` +
				`Present the situation to the user and ask them to run \`/swarm ${name}\` themselves.`,
			rule: `human_only_command: "${name}" is a human-only swarm command (not invocable from shell by an agent)`,
		};
	}
	if (finding.kind === 'unresolved') {
		const what =
			'"opencode-swarm run" invoked with an unresolvable shell variable or command substitution in the subcommand position';
		return {
			message: `BLOCKED: ${what}. Re-run with the literal subcommand name so the human-only policy can be evaluated.`,
			rule: `human_only_command: ${what}`,
		};
	}
	const what =
		finding.variable === null
			? 'the command clears the environment of a swarm CLI call, which removes the mark of an agent shell'
			: `the command sets or removes ${finding.variable}, which decides whether the swarm CLI accepts human-only commands`;
	return {
		message: `BLOCKED: ${what}. Only the user may do this. Run the command without that change, or ask the user.`,
		rule: `human_only_command: ${what}`,
	};
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

interface CommandNames {
	/** The first word of each command, lowercase. */
	firsts: string[];
	/** The second words that follow the first word of a two-word command. */
	seconds: Map<string, string[]>;
}

let commandNames: CommandNames | null = null;
/** Derived from HUMAN_ONLY_SWARM_COMMANDS, which is itself built lazily. */
function getCommandNames(): CommandNames {
	if (commandNames === null) {
		const firsts = new Set<string>();
		const seconds = new Map<string, string[]>();
		for (const entry of HUMAN_ONLY_SWARM_COMMANDS) {
			const [first = '', second] = entry.split(' ');
			firsts.add(first.toLowerCase());
			if (second !== undefined) {
				seconds.set(first, [...(seconds.get(first) ?? []), second]);
			}
		}
		commandNames = { firsts: [...firsts], seconds };
	}
	return commandNames;
}

/** The human-only command that `captured` (one or two words) names. */
function humanOnlyName(captured: string): string | null {
	const words = captured.trim().split(/\s+/);
	const full = words.join(' ');
	if (HUMAN_ONLY_SWARM_COMMANDS.has(full)) return full;
	const first = words[0] as string;
	return HUMAN_ONLY_SWARM_COMMANDS.has(first) ? first : null;
}

// ---------------------------------------------------------------------------
// Loose patterns
// ---------------------------------------------------------------------------

/**
 * The runner commands the loose patterns read before `opencode-swarm`
 * (NAMED_CALLS spells the same names with their `exec` / `x` / `dlx` forms).
 */
const SWARM_RUNNERS = [
	'bunx',
	'npx',
	'pnpx',
	'npm',
	'pnpm',
	'yarn',
	'bun',
	'node',
	'deno',
	'tsx',
	'ts-node',
].join('|');
const SWARM_PATH_PREFIX = String.raw`^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?`;
/** A runner whose `run` word is followed by an expansion (`bunx … run $x`). */
const SWARM_RUNNER_SHAPE = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:${SWARM_RUNNERS}|opencode-swarm)\b[^|;&]*?\brun\s+\$`,
	'i',
);
/** The head of a statement that runs the swarm CLI. */
const SWARM_CLI_HEAD = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:(?:${SWARM_RUNNERS})\b[^|;&]*?\bopencode-swarm\b|opencode-swarm\b|[^|;&]*?\bcli[/\\]+index\.[mc]?(?:js|ts)\b)`,
	'i',
);
/** The runner command word of a statement. */
const SWARM_RUNNER_HEAD = new RegExp(
	String.raw`${SWARM_PATH_PREFIX}(?:${SWARM_RUNNERS})\b`,
	'i',
);
/** The swarm CLI named anywhere in a text, inside a longer word included. */
const SWARM_CLI_NAMED = /opencode-swarm|cli[/\\]+index\.[mc]?(?:js|ts)/i;

const NAMED_CALLS = [
	// Form A: <runner> ... opencode-swarm ... run <subcmd> [subsubcmd].
	// The optional path prefix (e.g. /usr/local/bin/bunx) is tolerated so a
	// path-qualified runner cannot dodge the anchor.
	/^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?(?:bunx|npx|pnpx|npm(?:\s+(?:exec|x)(?:\s+--)?)?|pnpm(?:\s+(?:dlx|exec))?|yarn(?:\s+(?:dlx|exec))?|bun(?:\s+x)?|node|deno\s+run|tsx|ts-node)\b[^|;&]*?\bopencode-swarm\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
	// Form B: bare `opencode-swarm` on PATH (path-qualified tolerated).
	/^(?:\\|\/?(?:[\w.:%@=+-]+[/\\])*)?opencode-swarm\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
	// Secondary: dist-relative CLI path invocation
	/\bcli[/\\]+index\.[mc]?(?:js|ts)\b[^|;&]*?\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/i,
];

function namedByPattern(variants: readonly string[]): HumanOnlyFinding | null {
	for (const pattern of NAMED_CALLS) {
		for (const variant of variants) {
			const captured = variant.match(pattern)?.[1];
			const name = captured ? humanOnlyName(captured) : null;
			if (name !== null) return { kind: 'named', name };
		}
	}
	return null;
}

/**
 * Whether `texts` name the swarm CLI, a `run` word and a human-only command,
 * each anywhere, inside a longer word included. Bash splits an unquoted
 * expansion at the characters of `IFS`, which an earlier shell call can leave
 * set with nothing in the command naming it, so a `$` command word can run
 * any substrings of a word the command holds: `for c in
 * bunxyopencode-swarmyrun; do $c acknowledge-spec-drift; done` runs `bunx
 * opencode-swarm run acknowledge-spec-drift` when `IFS` is `y`. A command
 * that lacks any of the three cannot reach a human-only command that way.
 */
function humanOnlyReachable(texts: readonly string[]): boolean {
	return texts.some((text) => {
		if (!SWARM_CLI_NAMED.test(text)) return false;
		const lower = text.toLowerCase();
		return (
			lower.includes('run') &&
			getCommandNames().firsts.some((name) => lower.includes(name))
		);
	});
}

const ASSIGNMENTS_BEFORE_COMMAND =
	/^(?:[A-Za-z_][A-Za-z0-9_]*(?:="[^"]*"|='[^']*'|=\S+)\s+)+/;

/** A statement without the assignments, `eval`, `env` and `command` before it. */
function peelProbe(text: string): string {
	let peeled = text
		.replace(ASSIGNMENTS_BEFORE_COMMAND, '')
		.replace(/^eval(?:\s+--)?\s+["']?/, '')
		.replace(/["']\s*$/, '')
		.replace(/^\$\(\s*/, '')
		.replace(/^\(\s*/, '');
	// `.replace(/\s*\)$/, '')` in one pass: the regex retried its
	// blank run from every start, quadratic on a long run (`cmd `
	// and 80,000 blanks took 9 s on the shell tool; PR #4160 round 7).
	if (peeled.endsWith(')')) peeled = peeled.slice(0, -1).trimEnd();
	peeled = peeled.replace(/^`/, '').replace(/`$/, '').trim();

	for (let i = 0; i < 4; i++) {
		const before = peeled;
		peeled = peeled
			.replace(
				/^env\s+(?:-i\b|--ignore-environment\b|-u\s+\S+|-[a-zA-Z]+\s+)*\s*/,
				'',
			)
			.replace(/^command\s+(?:-[pvV]\s+)*/, '')
			.replace(ASSIGNMENTS_BEFORE_COMMAND, '')
			.trim();
		if (peeled === before) break;
	}
	return peeled;
}

const dequote = (text: string): string => text.replace(/["']/g, '');

/**
 * The words that decide the human-only check (PR #4160 round 10). Each fails
 * closed the way `run $c` does. A loop variable is never resolved here: it is
 * a `$` like any other (`for c in build; do npm run $c; done` is refused):
 * - a `$` after `opencode-swarm` before its `run` word
 *   (`bunx opencode-swarm $c acknowledge-spec-drift`);
 * - a `$` anywhere in the subcommand word (`run ack$x`);
 * - a `$` in the word after a subcommand that begins a human-only
 *   two-word command (`run memory $x`; `memory import`);
 * - a `$` in the command word of a statement that names
 *   `opencode-swarm` or `cli/index` (`$r opencode-swarm run …`);
 * - a `$` in the package or command word of a runner whose
 *   subcommand is human-only (`bunx $p run acknowledge-spec-drift`).
 *
 * Each scan is linear: one head match, then index searches and one global
 * match over the statement.
 */
function decidingWordUnresolved(variant: string, reachable: boolean): boolean {
	const end = variant.search(/[|;&]/);
	const statement = end < 0 ? variant : variant.slice(0, end);
	const head = statement.match(SWARM_CLI_HEAD);
	if (head) {
		const tail = statement.slice(head[0].length);
		const run = /\brun\s+([^\s"']*)["']*(?:\s+["']*([^\s"']*))?/.exec(tail);
		const dollar = tail.indexOf('$');
		if (dollar >= 0 && (run === null || dollar < run.index)) return true;
		const subcommand = run?.[1] ?? '';
		const second = run?.[2] ?? '';
		if (subcommand.includes('$')) return true;
		if (
			second.includes('$') &&
			getCommandNames().seconds.has(subcommand.toLowerCase())
		) {
			return true;
		}
	}
	const commandWord = /^\s*(\S*)/.exec(statement)?.[1] ?? '';
	if (
		commandWord.includes('$') &&
		/(?:^|[\s/\\])(?:opencode-swarm|cli[/\\]+index\.[mc]?(?:js|ts))\b/i.test(
			statement,
		)
	) {
		return true;
	}
	const runner = statement.match(SWARM_RUNNER_HEAD);
	// In a command that holds the swarm CLI, `run` and a human-only command
	// name anywhere, a `$` in the command word, or in the first word after a
	// runner that is not an option (its package word), can expand to the CLI
	// itself (humanOnlyReachable).
	if (reachable) {
		if (commandWord.includes('$')) return true;
		if (runner) {
			for (const word of statement.slice(runner[0].length).matchAll(/\S+/g)) {
				if (word[0].startsWith('-')) continue;
				if (word[0].includes('$')) return true;
				break;
			}
		}
	}
	let dollar = -1;
	if (runner) dollar = statement.indexOf('$', runner[0].length);
	else if (commandWord.includes('$')) dollar = statement.indexOf('$');
	if (dollar < 0) return false;
	for (const match of statement
		.slice(dollar)
		.matchAll(/\brun\s+([A-Za-z0-9_-]+(?:\s+(?!-)[A-Za-z0-9_-]+)?)/g)) {
		if (humanOnlyName(match[1] as string) !== null) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** `text` without the backslashes that stand outside quotes. */
function dropUnquotedBackslashes(text: string): string {
	if (!text.includes('\\')) return text;
	let out = '';
	let quote = '';
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === '\\' && quote !== "'") {
			const next = text[++i] ?? '';
			// An escaped blank or `$` is part of a word, not a separator or an
			// expansion.
			out += quote === '' && !/[\s$]/.test(next) ? next : c + next;
			continue;
		}
		if (quote === '' ? c === '"' || c === "'" : c === quote) {
			quote = quote === '' ? c : '';
		}
		out += c;
	}
	return out;
}

/** `raw` with its literal parts removed: single-quoted text and escapes. */
const withoutLiterals = (raw: string): string =>
	raw.replace(/\\[\s\S]|'[^']*'/g, '_');
/** `raw` with all quoted text removed. */
const unquotedParts = (raw: string): string =>
	raw.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, '_');

const hasPattern = (raw: string): boolean => /[*?[{]/.test(unquotedParts(raw));

/** Whether an unquoted glob or brace list can yield one of `names`. */
function yieldsAny({ word, raw }: ShellWord, names: readonly string[]) {
	if (!hasPattern(raw)) return false;
	const words = expandBraces(word, MAX_BRACE_WORDS);
	return (
		words === null ||
		words.some((candidate) => names.some((name) => globYields(candidate, name)))
	);
}

/** A command name in lower case, without its Windows extension. */
const programName = (word: string): string =>
	commandBaseName(word)
		.toLowerCase()
		.replace(/\.(?:cmd|exe|ps1|bat)$/, '');

// The lexer drops the backslashes of an unquoted Windows path, so a path is
// read from the written word too.
const spellings = ({ word, raw }: ShellWord): string[] => [word, dequote(raw)];

// ---------------------------------------------------------------------------
// The strict test for a CLI call
// ---------------------------------------------------------------------------

const PACKAGE_RUNNER = /^(?:bunx|npx|pnpx|npm|pnpm|yarn|bun)$/;
const SCRIPT_RUNNER = /^(?:node|deno|tsx|ts-node|bun)$/;
const RUNNER_SUBCOMMAND = /^(?:exec|x|dlx|run)$/;
/** Runner options whose value is the next word. */
const RUNNER_VALUE_OPTION =
	/^(?:-p|--package|-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--tsconfig|--cwd|--prefix|--dir|--filter|-F|-w|--workspace)$/;

interface SwarmCli {
	/** The index of the first word after the CLI. */
	next: number;
	/** False when the name is a glob or a brace list that can yield the CLI. */
	isLiteral: boolean;
}

/** The index of a runner's package or script word. */
function runnerOperand(words: readonly ShellWord[], start: number): number {
	let isSubcommandRead = !/^(?:npm|pnpm|yarn|bun|deno)$/.test(
		programName(words[start]?.word ?? ''),
	);
	let i = start + 1;
	for (let n = 0; n < MAX_RUNNER_OPTIONS; n++) {
		const word = words[i]?.word ?? '';
		if (word.startsWith('-')) i += RUNNER_VALUE_OPTION.test(word) ? 2 : 1;
		else if (!isSubcommandRead && RUNNER_SUBCOMMAND.test(word)) {
			isSubcommandRead = true;
			i++;
		} else break;
	}
	return i;
}

/** Whether `word` names the CLI: literally, by a pattern, or not (null). */
function namesCli(word: ShellWord, isPackage: boolean): boolean | null {
	const names = isPackage
		? [word.word.toLowerCase().replace(/@[^/]*$/, '')]
		: spellings(word).map(programName);
	if (names.includes('opencode-swarm')) return true;
	const pattern = { word: names[0] as string, raw: word.raw };
	return yieldsAny(pattern, ['opencode-swarm']) ? false : null;
}

/** The same for the script operand of a JS runner. */
function namesCliScript(word: ShellWord): boolean | null {
	const literal =
		/(?:^|[/\\])(?:cli[/\\]+index\.(?:[mc]?js|ts)|\.bin[/\\]+opencode-swarm(?:\.\w+)?)$/i;
	if (spellings(word).some((text) => literal.test(text))) return true;
	const [folder, file] = word.word.split('/').slice(-2);
	const isPattern =
		file !== undefined &&
		yieldsAny({ word: folder as string, raw: `${folder}*` }, ['cli']) &&
		yieldsAny({ word: file, raw: word.raw }, [
			'index.js',
			'index.ts',
			'index.mjs',
			'index.cjs',
		]);
	return isPattern ? false : null;
}

/**
 * The swarm CLI call that starts at `words[start]`, or null. It is one only
 * when the command word is the CLI, or a runner's package or script word is.
 */
function readSwarmCli(
	words: readonly ShellWord[],
	start: number,
): SwarmCli | null {
	const head = words[start];
	if (head === undefined) return null;
	const direct = namesCli(head, false);
	if (direct !== null) return { next: start + 1, isLiteral: direct };
	const names = spellings(head).map(programName);
	const isPackageRunner = names.some((name) => PACKAGE_RUNNER.test(name));
	const isScriptRunner = names.some((name) => SCRIPT_RUNNER.test(name));
	if (!isPackageRunner && !isScriptRunner) return null;
	const at = runnerOperand(words, start);
	const operand = words[at];
	if (operand === undefined) return null;
	const isLiteral =
		(isPackageRunner ? namesCli(operand, true) : null) ??
		(isScriptRunner ? namesCliScript(operand) : null);
	return isLiteral === null ? null : { next: at + 1, isLiteral };
}

/** What a carrier adds to the words of the command it runs. */
interface Feed {
	/** Words of its input are appended. */
	appends: boolean;
	/** Its placeholders besides `{}` and `{...}` (`xargs -I NAME`). */
	placeholders: string[];
}

interface CallContext {
	/** cmd.exe reads the text: `%X%` and `!X!` are variables. */
	isCmd: boolean;
	feed: Feed | null;
}

/** Whether the shell or the carrier fills in a part of the word. */
function isFilledIn({ word, raw }: ShellWord, context: CallContext): boolean {
	if (/[$`]/.test(withoutLiterals(raw))) return true;
	if (unquotedParts(raw).includes('(')) return true;
	if (context.isCmd && /%[^%\s]+%|![^!\s]+!/.test(raw)) return true;
	return (
		context.feed !== null &&
		(/\{[^{},\s]*\}/.test(word) ||
			context.feed.placeholders.some((name) => word.includes(name)))
	);
}

/** The index of the CLI's first argument that is no option. */
function firstArgument(words: readonly ShellWord[], cli: SwarmCli): number {
	let i = cli.next;
	while (words[i]?.raw.startsWith('-')) i++;
	return i;
}

/** The human-only command that the CLI's arguments name in full, or null. */
function literalSubcommand(
	words: readonly ShellWord[],
	cli: SwarmCli,
): string | null {
	const start = firstArgument(words, cli);
	const args = words.slice(start, start + 3).map(plainWord);
	return cli.isLiteral && args[0] === 'run' && args[1]
		? humanOnlyName(`${args[1]} ${args[2] ?? ''}`)
		: null;
}

// A subshell or a substitution can close at the end of the last word.
const plainWord = ({ word }: ShellWord): string => word.replace(/[)`]+$/, '');

/** Judge the words from the CLI name to the subcommand. */
function judgeCall(
	words: readonly ShellWord[],
	cli: SwarmCli,
	context: CallContext,
): HumanOnlyFinding | null {
	const name = literalSubcommand(words, cli);
	if (name !== null) return { kind: 'named', name };
	const i = firstArgument(words, cli);
	const isFed = context.feed?.appends === true;
	const run = words[i];
	if (run === undefined) return isFed ? UNRESOLVED : null;
	const isRun = plainWord(run) === 'run';
	const canBeRun = isRun || yieldsAny(run, ['run']);
	const sub = words[i + 1];
	if (!cli.isLiteral) {
		// A pattern in the CLI name counts only before a human-only call.
		return canBeRun && sub !== undefined && canNameHumanOnly(sub)
			? UNRESOLVED
			: null;
	}
	if (isFilledIn(run, context)) return UNRESOLVED;
	if (!canBeRun) return null;
	if (!isRun) return UNRESOLVED;
	if (sub === undefined) return isFed ? UNRESOLVED : null;
	return judgeSubcommand(sub, words[i + 2], context) ? UNRESOLVED : null;
}

function canNameHumanOnly(sub: ShellWord): boolean {
	const { firsts } = getCommandNames();
	return firsts.includes(plainWord(sub)) || yieldsAny(sub, firsts);
}

/** Whether a subcommand that is not a literal can be a human-only one. */
function judgeSubcommand(
	sub: ShellWord,
	second: ShellWord | undefined,
	context: CallContext,
): boolean {
	const { firsts, seconds } = getCommandNames();
	if (isFilledIn(sub, context) || yieldsAny(sub, firsts)) return true;
	const secondNames = seconds.get(plainWord(sub));
	if (secondNames === undefined) return false;
	if (second === undefined) return context.feed?.appends === true;
	return isFilledIn(second, context) || yieldsAny(second, secondNames);
}

/** Whether the command that `text` starts, or its `sh -c` string, calls the CLI. */
function startsSwarmCli(text: string, depth = 0): boolean {
	const words = peelStatement(text);
	if (readSwarmCli(words, 0)?.isLiteral) return true;
	if (depth >= MAX_CARRIER_DEPTH) return false;
	const payloads = carrierRun(words)?.payloads;
	if (payloads !== undefined) {
		return payloads.some((payload) => startsSwarmCli(payload, depth + 1));
	}
	const inner = dcUnwrapWrappers(text);
	return (
		inner !== text &&
		dcSplitSegments(inner).some((part) => startsSwarmCli(part, depth + 1))
	);
}

// ---------------------------------------------------------------------------
// The mark and the override in agent commands
// ---------------------------------------------------------------------------

const MARKS = [AGENT_SHELL_ENV, HOST_SESSION_ENV];
const GUARDED = [HUMAN_ONLY_OVERRIDE_ENV, ...MARKS];
const GUARDED_NAMED = new RegExp(GUARDED.join('|'), 'i');

// Windows reads environment names without case.
const guardedName = (name: string, names = GUARDED): string | null =>
	names.find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;

/** The guarded variable that `NAME=value` assigns. */
function assignedIn(word: string): string | null {
	const at = word.indexOf('=');
	return at === -1 ? null : guardedName(word.slice(0, at).replace(/\+$/, ''));
}

function firstOf<T>(
	items: readonly T[],
	read: (item: T) => string | null,
): string | null {
	for (const item of items) {
		const found = read(item);
		if (found !== null) return found;
	}
	return null;
}

const ASSIGNING_BUILTIN = /^(?:export|declare|typeset|readonly|local|set)$/;
/** `Set-Item`, `Remove-Item` and their aliases. */
const ITEM_CMDLET = /^(?:set-item|si|remove-item|ri|rm|del|erase|rd|rmdir)$/;
const POWERSHELL_CHANGE =
	/^\$\{?env:(\w+)\}?\s*\+?=(?!=)|^(?:\[void\]\s*)?\[(?:System\.)?Environment\]::SetEnvironmentVariable\(\s*["']?(\w+)/i;

/** The options and assignments of `env`, `sudo` and `cross-env`. */
function changedByLauncher(name: string, words: ShellWord[]): string | null {
	for (let i = 1; i < words.length; i++) {
		const { word } = words[i] as ShellWord;
		const isOption = word.startsWith('-');
		if (name === 'env' && isOption) {
			const unset = /^(?:-[0iv]*u|--unset(?:=|$))(.*)$/.exec(word);
			if (unset !== null) {
				const removed = guardedName(
					unset[1] || (words[++i]?.word ?? ''),
					MARKS,
				);
				if (removed !== null) return removed;
			} else if (/^(?:-C|--chdir)$/.test(word)) i++;
			continue;
		}
		const assigned = assignedIn(word);
		if (assigned !== null) return assigned;
		// `sudo -u me X=1 cmd`: a word after an option can be its value.
		const isValue = name === 'sudo' && words[i - 1]?.word.startsWith('-');
		if (!isOption && !isValue && !/^\w+=/.test(word)) return null;
	}
	return null;
}

/** The guarded variable that the statement assigns, or a mark that it unsets. */
function changedVariable(text: string): string | null {
	const powershell = POWERSHELL_CHANGE.exec(text);
	if (powershell !== null) {
		return guardedName((powershell[1] ?? powershell[2]) as string);
	}
	return changedByWords(statementWords(text));
}

function changedByWords(words: ShellWord[]): string | null {
	const count = countLeadingAssignments(words);
	const before = firstOf(words.slice(0, count), (w) => assignedIn(w.word));
	if (before !== null) return before;
	const call = words.slice(count);
	const args = call.slice(1).map((w) => w.word);
	const name = programName(call[0]?.word ?? '');
	if (name === 'unset' || (name === 'export' && args[0] === '-n')) {
		return firstOf(args, (arg) => guardedName(arg, MARKS));
	}
	if (
		/^(?:declare|typeset|local)$/.test(name) &&
		args.some((arg) => /^\+[A-Za-z]*x/.test(arg))
	) {
		// `+x` removes the export attribute, like `export -n`.
		const hidden = firstOf(args, (arg) => guardedName(arg, MARKS));
		if (hidden !== null) return hidden;
	}
	if (ASSIGNING_BUILTIN.test(name)) return firstOf(args, assignedIn);
	if (name === 'setx') return guardedName(args[0] ?? '');
	if (ITEM_CMDLET.test(name)) {
		const names = name.startsWith('s') ? GUARDED : MARKS;
		return firstOf(args, (arg) =>
			guardedName(/^env:[\\/]?(.*)$/i.exec(arg)?.[1] ?? '', names),
		);
	}
	if (/^(?:env|sudo|cross-env|cross-env-shell)$/.test(name)) {
		return changedByLauncher(name, call);
	}
	if (PACKAGE_RUNNER.test(name)) {
		const at = runnerOperand(call, 0);
		if (/^cross-env(?:-shell)?(?:@|$)/.test(call[at]?.word ?? '')) {
			return changedByLauncher('cross-env', call.slice(at));
		}
	}
	return null;
}

/** `env -i`, `env -` and `env --ignore-environment` before a swarm CLI call. */
function clearsEnvironment(text: string): boolean {
	const words = peelStatement(text);
	if (programName(words[0]?.word ?? '') !== 'env') return false;
	let isCleared = false;
	for (let i = 1; words[i]?.word.startsWith('-'); i++) {
		const { word } = words[i] as ShellWord;
		isCleared ||= /^-(?:[0v]*i.*|-ignore-environment)?$/.test(word);
		if (/^(?:-u|-C|--unset|--chdir)$/.test(word)) i++;
	}
	return (
		isCleared &&
		(carrierRun(words)?.payloads ?? []).some((payload) =>
			startsSwarmCli(payload),
		)
	);
}

// ---------------------------------------------------------------------------
// Assigned values
// ---------------------------------------------------------------------------

/** The values that a statement stores for a later command to run. */
function storedValues(text: string): string[] {
	const powershell = /^\$\{?env:\w+\}?\s*=\s*(\S[\s\S]*)$/i.exec(text)?.[1];
	if (powershell !== undefined) {
		return splitShellWords(powershell)
			.slice(0, 1)
			.map((w) => w.word);
	}
	const words = statementWords(text);
	const count = countLeadingAssignments(words);
	const assignedValue = ({ word }: ShellWord) =>
		word.slice(word.indexOf('=') + 1);
	const values = words.slice(0, count).map(assignedValue);
	const call = words.slice(count);
	const name = programName(call[0]?.word ?? '');
	const args = call.slice(1);
	if (/^(?:export|declare|typeset|readonly|local|alias)$/.test(name)) {
		values.push(...args.filter((w) => w.word.includes('=')).map(assignedValue));
	} else if (name === 'set') {
		// cmd.exe: the value is the rest of the statement.
		const rest = args.map((w) => w.word).join(' ');
		if (rest.includes('=')) values.push(rest.slice(rest.indexOf('=') + 1));
	} else if (name === 'printf' && args[0]?.word === '-v') {
		values.push(...args.slice(2).map((w) => w.word));
	}
	return values;
}

/** `IFS=`, but not with an empty value: an empty `IFS` splits nothing. */
const IFS_ASSIGNED =
	/(?:^|[^\w$])IFS(?:\+=|=(?!(?:""|'')?(?:[ \t\n;&|)]|$)))|\bprintf\s+-v\s+["']?(?:IFS\b|\$)/;

/** Whether the command assigns `IFS`, or a variable whose name is computed. */
function canAssignIfs(command: string): boolean {
	if (IFS_ASSIGNED.test(command)) return true;
	if (!command.includes('$')) return false;
	return dcSplitSegments(command).some((statement) => {
		const [head, ...args] = peelStatement(statement);
		return (
			ASSIGNING_BUILTIN.test(head?.word ?? '') &&
			args.some(({ word }) => /^[^=]*\$/.test(word) && word.includes('='))
		);
	});
}

// ---------------------------------------------------------------------------
// The scanner
// ---------------------------------------------------------------------------

export interface HumanOnlyScannerInput {
	/** The normalized command, and the command as it was written. */
	command: string;
	rawCommand: string;
	/** cmd.exe runs the command itself. */
	topLevelCmd: boolean;
	/** The directory context of the shared segment collector. */
	cwd: string;
}

export interface HumanOnlyScanner {
	/** Remember the variables that a segment assigns, for later segments. */
	harvest(segment: string): void;
	check(segment: string): HumanOnlyFinding | null;
	/**
	 * Read the whole command again in the forms that the segment split can
	 * hide. `checked` holds the segments that were already read.
	 */
	checkWholeCommand(checked: ReadonlySet<string>): HumanOnlyFinding | null;
}

export function createHumanOnlyScanner(
	input: HumanOnlyScannerInput,
): HumanOnlyScanner {
	return new Scanner(input);
}

class Scanner implements HumanOnlyScanner {
	private readonly variables = new Map<string, string>();
	private readonly isReachable: boolean;
	private readonly canIfsSplit: boolean;
	private readonly isCmd: boolean;
	/** Statements already read by the word rules, with what was known then. */
	private readonly read = new Set<string>();
	private variablesVersion = 0;

	constructor(private readonly input: HumanOnlyScannerInput) {
		const { command, rawCommand, topLevelCmd } = input;
		this.isReachable = humanOnlyReachable([
			command,
			rawCommand,
			command.replace(/\\/g, ''),
		]);
		// Bash joins lines and drops quotes before it splits a value, so a name
		// can be whole only in the plain text (`c=ack"now"ledge-…`). The raw text
		// is read for `IFS=` too: the normalized one has lost its backticks, and
		// `IFS=\` cmd\`` would look empty there.
		const plain = rawCommand.replace(/\\\r?\n/g, '').replace(/["'\\]/g, '');
		this.canIfsSplit =
			(this.isReachable || humanOnlyReachable([plain])) &&
			[command, rawCommand, plain].some(canAssignIfs);
		this.isCmd =
			topLevelCmd || /(?:^|[^\w.-])cmd(?:\.exe)?["']?\s+\//i.test(command);
	}

	harvest(segment: string): void {
		for (const m of segment.matchAll(
			/(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|()]+))/g,
		)) {
			const value = m[2] ?? m[3] ?? m[4] ?? '';
			const name = m[1] as string;
			if (this.variables.get(name) === value) continue;
			this.variables.set(name, value);
			this.variablesVersion++;
		}
	}

	check(segment: string): HumanOnlyFinding | null {
		return this.checkStatement(segment, 0, null);
	}

	checkWholeCommand(checked: ReadonlySet<string>): HumanOnlyFinding | null {
		// The segment split cuts at a `;`, `|` or line end inside a process
		// substitution, so `bunx opencode-swarm run < <(true;true)
		// acknowledge-spec-drift` reached the per-segment redirection strip in
		// pieces and its subcommand stayed hidden (#4082 follow-up). Collect the
		// command once more with its redirections, process substitutions
		// included, removed before any split. The first collection still holds
		// each substitution body, so this only adds statements; its depth bound
		// is not a verdict (the first collection's bound already applied).
		const { command, rawCommand } = this.input;
		const stripped = this.checkStripped(command, rawCommand, checked);
		return (
			stripped ??
			this.checkJoinedLines(command, rawCommand) ??
			this.checkBackticks(rawCommand)
		);
	}

	/**
	 * Assignments are not read again here: the first pass knows the last value
	 * of each variable, and an earlier assignment would replace it.
	 */
	private checkStripped(
		command: string,
		rawCommand: string,
		checked: ReadonlySet<string>,
	): HumanOnlyFinding | null {
		const stripped = stripBashRedirects(command);
		if (stripped === command) return null;
		for (const segment of this.collect(
			stripped,
			stripBashRedirects(rawCommand),
		)) {
			const found = checked.has(segment) ? null : this.check(segment);
			if (found !== null) return found;
		}
		return null;
	}

	/**
	 * A backslash before a line end joins the lines before the shell splits
	 * words, so the pair is removed before the segment split. An assigned value
	 * can change too, so every statement is read again, in order.
	 */
	private checkJoinedLines(
		command: string,
		rawCommand: string,
	): HumanOnlyFinding | null {
		const join = (text: string) => text.replace(/\\\r?\n/g, '');
		const joined = join(command);
		if (joined === command) return null;
		for (const segment of this.collect(joined, join(rawCommand))) {
			this.harvest(segment);
			const found = this.check(segment);
			if (found !== null) return found;
		}
		return this.checkStripped(joined, join(rawCommand), new Set());
	}

	/**
	 * The normalized command has lost its backticks, so a substitution in a
	 * deciding word (`run \`cmd\``) is visible only in the written text. A
	 * backtick before a line end is a PowerShell line continuation.
	 */
	private checkBackticks(rawCommand: string): HumanOnlyFinding | null {
		if (!rawCommand.includes('`')) return null;
		const text = this.resolve(rawCommand.replace(/`\r?\n/g, ' '));
		for (const statement of dcSplitSegments(text)) {
			if (!statement.includes('`')) continue;
			const found = this.checkCall(peelStatement(statement), null);
			if (found !== null) return found;
		}
		return null;
	}

	private collect(command: string, rawCommand: string): Set<string> {
		const { occurrences } = dcCollectSegmentOccurrences(
			command,
			this.input.cwd,
			rawCommand,
			{ topLevelCmd: this.input.topLevelCmd },
		);
		const segments = occurrences.map((o) => o.segment.trim());
		return new Set(segments.filter((segment) => segment !== ''));
	}

	/** A `$NAME` that this command assigned becomes its last value. */
	private resolve(text: string): string {
		if (this.variables.size === 0) return text;
		return text.replace(
			/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
			(full: string, name: string) => this.variables.get(name) ?? full,
		);
	}

	/** One statement: `depth` carriers run it, and `feed` is what they add. */
	private checkStatement(
		statement: string,
		depth: number,
		feed: Feed | null,
	): HumanOnlyFinding | null {
		const key = `${this.variablesVersion}\0${depth}\0${JSON.stringify(feed)}\0${statement}`;
		if (this.read.has(key)) return null;
		this.read.add(key);
		// The text as it was written; without its unquoted backslashes; and
		// without cmd.exe carets.
		const texts = [
			...new Set([
				statement,
				dropUnquotedBackslashes(statement),
				statement.replace(/\^/g, ''),
			]),
		];
		// Each with its bash redirections removed as well (#4082 follow-up):
		// `bunx opencode-swarm run 2>&1 acknowledge-spec-drift` runs the
		// human-only command, but the patterns stop at the `&`.
		const probes = [
			...new Set(
				texts.flatMap((t) => [peelProbe(t), peelProbe(stripBashRedirects(t))]),
			),
		];
		return strongest([
			() => this.checkPatterns(probes),
			() => this.checkWords(statement, depth, feed),
		]);
	}

	private checkPatterns(probes: string[]): HumanOnlyFinding | null {
		// A dequoted copy defeats quoting the subcommand; a $VAR-resolved copy
		// defeats shell-variable indirection (issue #2033 + PR #2200 review).
		// Every variant is matched independently: a partial match in one must
		// not suppress the others.
		const withDequoted = (texts: string[]) => [
			...new Set(texts.flatMap((text) => [text, dequote(text)])),
		];
		const written = withDequoted(probes);
		const resolved = withDequoted(probes.map((probe) => this.resolve(probe)));
		const named = namedByPattern([...written, ...resolved]);
		if (named !== null) return named;
		// Fail closed on indirection that is left after the variables are
		// resolved. With `IFS` assigned here, bash can split a value anywhere. In
		// a command that can reach a human-only call that way, a resolved value
		// says nothing, so the written probes are read too.
		const isUnresolved = (
			this.canIfsSplit ? [...resolved, ...written] : resolved
		).some(
			(variant) =>
				SWARM_RUNNER_SHAPE.test(variant) ||
				decidingWordUnresolved(variant, this.isReachable),
		);
		return isUnresolved || probes.some((probe) => this.splitsIntoCli(probe))
			? UNRESOLVED
			: null;
	}

	/**
	 * Whether the command word is a variable whose value holds the CLI name and
	 * then `run`: `c=bunxyopencode-swarmyrun; $c acknowledge-spec-drift` is a
	 * call when an earlier call left `IFS=y`. A path is no such value.
	 */
	private splitsIntoCli(probe: string): boolean {
		if (!this.isReachable) return false;
		const name = /^\$\{?([A-Za-z_]\w*)\}?(?:\s|$)/.exec(probe)?.[1];
		const value = name === undefined ? undefined : this.variables.get(name);
		return value !== undefined && /opencode-swarm[^/\\]*run/i.test(value);
	}

	/** The rules that read the words of a statement. */
	private checkWords(
		statement: string,
		depth: number,
		feed: Feed | null,
	): HumanOnlyFinding | null {
		// A variable that this command assigned is judged by its value: only the
		// environment rule reads the written text too, for a name in a value.
		const resolved = new Set(this.readings(this.resolve(statement)));
		const written = this.readings(statement);
		return strongest(
			[...new Set([...written, ...resolved])]
				.filter(canHoldFinding)
				.flatMap((reading) => {
					const text = reading.replace(/^[\s({]+/, '');
					const environment = () => checkEnvironment(text);
					if (!resolved.has(reading)) return [environment];
					const words = peelStatement(text);
					return [
						() => this.checkStoredValues(text),
						environment,
						() => this.checkCall(words, feed),
						() => this.checkCarrier(words, depth, feed),
					];
				}),
		);
	}

	/** With and without carets, and with and without redirections. */
	private readings(statement: string): string[] {
		return [statement, statement.replace(/\^/g, '')].flatMap((text) => [
			text,
			stripBashRedirects(text).trim(),
		]);
	}

	private checkCall(
		words: ShellWord[],
		feed: Feed | null,
	): HumanOnlyFinding | null {
		const cli = readSwarmCli(words, 0);
		return cli && judgeCall(words, cli, { isCmd: this.isCmd, feed });
	}

	/** A stored value that is a human-only call, for `$C` or a later `eval`. */
	private checkStoredValues(text: string): HumanOnlyFinding | null {
		for (const value of storedValues(text)) {
			if (!canHoldFinding(value)) continue;
			const named = namedByPattern([peelProbe(value)]);
			if (named !== null) return named;
			const words = peelStatement(value);
			const cli = readSwarmCli(words, 0);
			const name = cli && literalSubcommand(words, cli);
			if (name) return { kind: 'named', name };
		}
		return null;
	}

	private checkCarrier(
		words: ShellWord[],
		depth: number,
		outer: Feed | null,
	): HumanOnlyFinding | null {
		if (depth >= MAX_CARRIER_DEPTH) return null;
		const run = carrierRun(words);
		if (run === null) return null;
		const name = programName(words[0]?.word ?? '');
		const feed: Feed | null = run.appendsInput
			? {
					appends: true,
					placeholders: [
						...(outer?.placeholders ?? []),
						...placeholdersOf(words),
					],
				}
			: // find fills `{}` but appends nothing.
				(outer ??
				(name === 'find' ? { appends: false, placeholders: [] } : null));
		const payloads =
			name === 'parallel'
				? parallelCommands(run.payloads, words)
				: run.payloads;
		return strongest([
			...payloads
				.filter(canHoldFinding)
				.map(
					(payload) => () =>
						this.checkPayload(payload, run.isScript, depth + 1, feed),
				),
			() =>
				/^(?:find|fd|fdfind|trap)$/.test(name)
					? null
					: namedCallInLaterWords(words),
		]);
	}

	private checkPayload(
		payload: string,
		isScript: boolean,
		depth: number,
		feed: Feed | null,
	): HumanOnlyFinding | null {
		// A script, and a command that itself runs one (`sh -c '...'`), can hold
		// several statements: the shared collector splits them.
		const statements =
			isScript || dcUnwrapWrappers(payload) !== payload
				? [...this.collect(payload, payload)]
				: [payload];
		return strongest(
			statements.map((s) => () => this.checkStatement(s, depth, feed)),
		);
	}
}

/** Whether the word rules can find anything in `text`. */
function canHoldFinding(text: string): boolean {
	const plain = text.replace(/['"\\^]/g, '');
	return (
		SWARM_CLI_NAMED.test(text) ||
		SWARM_CLI_NAMED.test(plain) ||
		GUARDED_NAMED.test(plain) ||
		/[*?[{]/.test(plain)
	);
}

function checkEnvironment(text: string): HumanOnlyFinding | null {
	const variable = changedVariable(text);
	if (variable !== null) return { kind: 'environment', variable };
	return clearsEnvironment(text)
		? { kind: 'environment', variable: null }
		: null;
}

/** The names that `xargs -I NAME` and `parallel -I NAME` replace. */
function placeholdersOf(words: ShellWord[]): string[] {
	const names: string[] = [];
	words.forEach(({ word }, i) => {
		const glued = /^(?:-[Ii]|--replace=)(.+)$/.exec(word)?.[1];
		const name = glued ?? (word === '-I' ? words[i + 1]?.word : undefined);
		if (name) names.push(name);
	});
	return names;
}

/** `parallel cmd ::: input`, or `parallel ::: cmd cmd` without a command. */
function parallelCommands(payloads: string[], words: ShellWord[]): string[] {
	const [payload = ''] = payloads;
	const at = payload.search(/(?:^|\s):::[:+]*(?:\s|$)/);
	const command = (at === -1 ? payload : payload.slice(0, at)).trim();
	if (command !== '') return [command];
	const inputs = words.findIndex((w) => /^:::[:+]*$/.test(w.word));
	return inputs === -1 ? [] : words.slice(inputs + 1).map((w) => w.word);
}

/**
 * A full literal call that starts at any later word. It covers a carrier
 * option that the table does not know and whose value was read as the command.
 */
function namedCallInLaterWords(words: ShellWord[]): HumanOnlyFinding | null {
	for (let i = 1; i < words.length; i++) {
		const cli = readSwarmCli(words, i);
		const name = cli && literalSubcommand(words, cli);
		if (name) return { kind: 'named', name };
	}
	return null;
}

// ---------------------------------------------------------------------------
// Written files and patches
// ---------------------------------------------------------------------------

let humanOnlyAlternation: string | null = null;
/** Longer names first, so that a name is not matched by a shorter one. */
function getHumanOnlyAlternation(): string {
	humanOnlyAlternation ??= [...HUMAN_ONLY_SWARM_COMMANDS]
		.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
		.sort((a, b) => b.length - a.length)
		.join('|');
	return humanOnlyAlternation;
}

/**
 * Whether `opencode-swarm` is followed anywhere by `run <human-only name>`.
 * Only the first CLI name matters, so the search is linear. `gap` is what may
 * stand between `run` and the name.
 */
function hasCallAfterCliName(text: string, gap: string): boolean {
	const cli = /\bopencode-swarm\b/i.exec(text);
	if (cli === null) return false;
	const run = new RegExp(
		`\\brun${gap}+(?:${getHumanOnlyAlternation()})\\b`,
		'gi',
	);
	run.lastIndex = cli.index + cli[0].length;
	return run.test(text);
}

/**
 * The text as the shell joins it. Each logical line is cleaned on its own, so
 * an apostrophe in a comment cannot hide a later line.
 */
function cleanedLines(text: string): string {
	return text
		.replace(/\\\r?\n/g, '')
		.split('\n')
		.map((line) => stripBashRedirects(line).replace(/\\/g, ''))
		.join('\n');
}

/** Whether a written text holds a call of a human-only swarm subcommand. */
export function writesHumanOnlyInvocation(
	text: string,
	options: { isPatch: boolean },
): boolean {
	if (hasCallAfterCliName(text, '\\s')) return true;
	// Usage text such as `run <command>` before a line that starts with a
	// command name is no call, so the cleaned text allows no line end there.
	if (hasCallAfterCliName(cleanedLines(text), '[ \\t]')) return true;
	if (!options.isPatch) return false;
	// A continued line of a patch starts with its marker.
	const unmarked = text.replace(/^[+ -]/gm, '');
	return hasCallAfterCliName(cleanedLines(unmarked), '[ \\t]');
}
