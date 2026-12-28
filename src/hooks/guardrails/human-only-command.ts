/**
 * Human-only `opencode-swarm run <subcommand>` calls in agent text: shell
 * commands (`createHumanOnlyScanner`, shared by the live gate and `/swarm
 * guardrail explain`) and written files or patches
 * (`writesHumanOnlyInvocation`).
 *
 * The loose patterns read any statement that names the CLI. Every other rule
 * reads only a statement for which `readSwarmCli` finds a CLI call, so a path,
 * a file argument or a search pattern with the same name is no call. There is
 * one exception: after a carrier (`sudo grep ...`) a full literal call that is
 * not in quotes counts at any later word, because an option that the carrier
 * table does not know can hide where the command starts. The text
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
	type CarrierRun,
	carrierRun,
	commandBaseName,
	countLeadingAssignments,
	expandBraces,
	expandWords,
	foldNumberRanges,
	globYields,
	MAX_BRACE_WORDS,
	peelStatement,
	type ShellWord,
	splitShellWords,
	statementWords,
	unquotedParts,
} from './command-carriers';
import {
	DC_UNWRAP_PARANOID_BOUND,
	dcCollectSegmentOccurrences,
	dcNormalizeCommand,
	dcPlainStatements,
	dcSplitSegments,
	dcStripOneWrapper,
	dcUnwrapWrappers,
} from './destructive-command';
import { stripBashRedirects } from './shell-redirect-strip';
import {
	ifsCharacters,
	namesChangedByBuiltin,
	namesSetByBuiltins,
	readableVariables,
	withoutHarmlessIfs,
} from './shell-variables';

const MAX_NESTING = 4; // `env -S` in `env -S`, and carriers after `env -i`
const MAX_RUNNER_OPTIONS = 64; // keeps the scan of every later word linear
/**
 * How much text the assigned values and the payloads of carriers may add to
 * the reading, over all statements of a command together. Above it, a command
 * that can name the CLI is refused. In any other command the word rules read
 * the text without the values, and they do not read later payloads of carriers.
 */
const MAX_ADDED_TEXT = 300_000;

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type HumanOnlyFinding =
	| { kind: 'named'; name: string }
	/**
	 * `variable` is null when the command clears the whole environment, and
	 * UNREADABLE when the check cannot tell which variables it changes.
	 */
	| { kind: 'environment'; variable: string | null }
	| { kind: 'unresolved' }
	/** The command is above MAX_ADDED_TEXT. */
	| { kind: 'limit' };

/** A backtick behind an odd number of backslashes. */
const ESCAPED_BACKTICK = /(?<!\\)((?:\\\\)*)\\`/g;

const UNREADABLE = '?';
const UNRESOLVED: HumanOnlyFinding = { kind: 'unresolved' };
const PRECEDENCE = { named: 0, environment: 1, unresolved: 2, limit: 3 };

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
	if (finding.kind === 'limit') {
		const what =
			'the command can name the swarm CLI, and its variable values and nested commands are too long for the human-only check';
		return {
			message: `BLOCKED: ${what}. Shorten the values or split the command.`,
			rule: `human_only_command: ${what}`,
		};
	}
	if (finding.variable === UNREADABLE) {
		const what =
			'the command changes variables through a word that the human-only check cannot read';
		return {
			message: `BLOCKED: ${what}. Write the name of each variable in plain text.`,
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
 *
 * With `splitAt`, the characters of a known `IFS`, the command name must be a
 * whole word between them: `config.json` holds no `config` then.
 */
function humanOnlyReachable(
	texts: readonly string[],
	splitAt: string | null = null,
): boolean {
	const separators = splitAt?.toLowerCase();
	const ends = (c: string | undefined) =>
		c === undefined || separators?.includes(c) || /[^\w./-]/.test(c);
	const holds = (text: string, name: string) => {
		if (separators === undefined) return text.includes(name);
		for (let at = text.indexOf(name); at !== -1; ) {
			if (ends(text[at - 1]) && ends(text[at + name.length])) return true;
			at = text.indexOf(name, at + 1);
		}
		return false;
	};
	return texts.some((text) => {
		if (!SWARM_CLI_NAMED.test(text)) return false;
		const lower = text.toLowerCase();
		return (
			lower.includes('run') &&
			getCommandNames().firsts.some((name) => holds(lower, name))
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

/** Whether a value is a plain word that is no part of a human-only command. */
function isHarmlessValue(value: string): boolean {
	const { firsts, seconds } = getCommandNames();
	const names = [...firsts, ...[...seconds.values()].flat()];
	return (
		value === '' ||
		(/^[\w.-]+$/.test(value) &&
			!names.some((name) => name.includes(value.toLowerCase())))
	);
}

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
		? [word.word.toLowerCase().replace(/^npm:|@[^/]*$/g, '')]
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
	// `deno run npm:opencode-swarm` names a package too.
	const isPackage = isPackageRunner || /^npm:/i.test(operand.word);
	const isLiteral =
		(isPackage ? namesCli(operand, true) : null) ??
		(isScriptRunner ? namesCliScript(operand) : null);
	return isLiteral === null ? null : { next: at + 1, isLiteral };
}

/**
 * The first word from `start` that is literally the CLI, with `run` after it.
 * `npm --prefix ~/opencode-swarm run build` and `yarn workspace opencode-swarm
 * run build` name a folder or a package, and `run` belongs to the runner.
 */
function findRunCall(
	words: readonly ShellWord[],
	start: number,
): SwarmCli | null {
	const isYarn = programName(words[0]?.word ?? '') === 'yarn';
	for (let i = start; i + 1 < words.length; i++) {
		const word = words[i] as ShellWord;
		if (words[i + 1]?.word !== 'run' || word.word.startsWith('-')) continue;
		const before = words[i - 1]?.word ?? '';
		if (RUNNER_VALUE_OPTION.test(before)) continue;
		if (isYarn && before === 'workspace') continue;
		if (!spellings(word).some((text) => SWARM_CLI_NAMED.test(text))) continue;
		if (namesCli(word, true) || namesCli(word, false) || namesCliScript(word)) {
			return { next: i + 1, isLiteral: true };
		}
	}
	return null;
}

/**
 * The CLI calls that a statement can be. The value of a runner option that
 * RUNNER_VALUE_OPTION does not know is read as the package word, so after a
 * runner a later CLI name counts too, but only with `run` after it.
 */
function cliCalls(words: readonly ShellWord[]): SwarmCli[] {
	const first = readSwarmCli(words, 0);
	const isRunner = words
		.slice(0, 1)
		.flatMap(spellings)
		.map(programName)
		.some((name) => PACKAGE_RUNNER.test(name) || SCRIPT_RUNNER.test(name));
	const later = isRunner ? findRunCall(words, 1) : null;
	return [first, later].filter((cli) => cli !== null);
}

/** What `npx -c SCRIPT` and `npm exec --call SCRIPT` run. */
function runnerScript(words: readonly ShellWord[]): CarrierRun | null {
	const [name = '', ...args] = words.map(({ word }) => word);
	const end = args.indexOf('--');
	const own = end === -1 ? args : args.slice(0, end);
	const runner = programName(name);
	const isExec =
		runner === 'npx' ||
		(runner === 'npm' && own.some((w) => /^(?:exec|x)$/.test(w)));
	if (!isExec) return null;
	const at = own.findIndex((word) =>
		/^(?:-[a-z]*c|--call(?:=.*)?)$/s.test(word),
	);
	const option = own[at] ?? '';
	const script = option.includes('=')
		? option.slice(option.indexOf('=') + 1)
		: own[at + 1];
	return at === -1 || script === undefined
		? null
		: { payloads: [script], isScript: true, appendsInput: false };
}

/** What the command in `words` runs, or null when it runs no other command. */
const commandRun = (words: ShellWord[]): CarrierRun | null =>
	runnerScript(words) ?? carrierRun(words);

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
	if (!cli.isLiteral && holdsWholeCall(words[cli.next - 1] as ShellWord)) {
		return UNRESOLVED;
	}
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

/** Whether a list that is too long to read names the CLI, `run` and a command. */
const holdsWholeCall = ({ word, raw }: ShellWord): boolean =>
	hasPattern(raw) &&
	expandBraces(word, MAX_BRACE_WORDS) === null &&
	humanOnlyReachable([word], '');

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
	if (cliCalls(words).some((cli) => cli.isLiteral)) return true;
	const payloads = commandRun(words)?.payloads;
	if (depth >= MAX_NESTING) {
		return (payloads ?? []).some(
			(payload) =>
				findRunCall(statementWords(dcUnwrapWrappers(payload)), 0) !== null,
		);
	}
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

const GUARDED = [HUMAN_ONLY_OVERRIDE_ENV, AGENT_SHELL_ENV, HOST_SESSION_ENV];
const GUARDED_NAMED = new RegExp(GUARDED.join('|'), 'i');

// Windows reads environment names without case.
const guardedName = (name: string): string | null =>
	GUARDED.find((n) => n.toLowerCase() === name.toLowerCase()) ?? null;

/**
 * The guarded variable that a word of a builtin names, or can yield. A list
 * that is too long to read can yield any.
 */
function guardedWord({ word, raw }: ShellWord): string | null {
	const prefix = /^\$\{!(\w+)[*@]\}$/.exec(word)?.[1]?.toLowerCase();
	if (prefix !== undefined) {
		return GUARDED.find((n) => n.toLowerCase().startsWith(prefix)) ?? null;
	}
	const literal = guardedName(word.replace(/\[.*$/, ''));
	if (literal !== null || !hasPattern(raw)) return literal;
	const lower = expandBraces(
		foldNumberRanges(word.toLowerCase()),
		MAX_BRACE_WORDS,
	);
	if (lower === null) return UNREADABLE;
	return (
		GUARDED.find((n) => lower.some((w) => globYields(w, n.toLowerCase()))) ??
		null
	);
}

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
/** The cmdlets that change an item (`Env:NAME`), and their aliases. */
const ITEM_CMDLET =
	/^(?:(?:set|new|clear|remove|move|rename|copy)-item|(?:set|clear)-content|si|ni|cli|ri|rm|del|erase|rd|rmdir|mi|mv|move|rni|ren|cpi|cp|copy|sc|clc)$/;
/** `Env:NAME`, also after `-Path:`, in a comma list and with its provider. */
const ENV_ITEM = /(?:(?:^|[,:])env:|environment::)[\\/]?([^,]+)/gi;
const POWERSHELL_CHANGE =
	/^\$\{?env:(\w+)\}?\s*(?:\+|\?\?)?=(?!=)|^(?:\[void\]\s*|\$\w+\s*=\s*)?\[(?:System\.)?Environment\]::SetEnvironmentVariable\(\s*["']?(\w+)/i;

/**
 * The options and assignments of `env`, `sudo` and `cross-env`. Each `-S` in
 * the value of another one is `depth` deeper and reads the rest again.
 */
function changedByLauncher(
	name: string,
	words: ShellWord[],
	depth = 0,
): string | null {
	for (let i = 1; i < words.length; i++) {
		const { word } = words[i] as ShellWord;
		const isOption = word.startsWith('-');
		if (name === 'env' && isOption) {
			// GNU takes a short form of a long option.
			const unset =
				/^(?:-[0iv]*u|--u(?:n(?:s(?:e(?:t)?)?)?)?(?:=|$))(.*)$/.exec(word);
			if (unset !== null) {
				const glued = unset[1] as string;
				const value = glued === '' ? words[++i] : { word: glued, raw: glued };
				const removed = value === undefined ? null : guardedWord(value);
				if (removed !== null) return removed;
			} else if (/^(?:-C|--chdir)$/.test(word)) i++;
			const script = /^(?:-[0iv]*S|--split-string(?:=|$))(.*)$/s.exec(word);
			if (script !== null) {
				if (depth >= MAX_NESTING) return UNREADABLE;
				const value = script[1] || (words[i + 1]?.word ?? '');
				return changedByLauncher(
					name,
					[words[0] as ShellWord, ...statementWords(value)],
					depth + 1,
				);
			}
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

/** The guarded variable that the statement `text` of `words` changes. */
function changedVariable(text: string, words: ShellWord[]): string | null {
	const powershell = POWERSHELL_CHANGE.exec(text);
	if (powershell !== null) {
		return guardedName((powershell[1] ?? powershell[2]) as string);
	}
	return changedByWords(words);
}

function changedByWords(words: ShellWord[]): string | null {
	const count = countLeadingAssignments(words);
	const before = firstOf(words.slice(0, count), (w) => assignedIn(w.word));
	if (before !== null) return before;
	const call = words.slice(count);
	const args = call.slice(1).map((w) => w.word);
	const name = programName(call[0]?.word ?? '');
	const changed = firstOf(
		namesChangedByBuiltin(name, call.slice(1)),
		guardedWord,
	);
	if (changed !== null) return changed;
	if (ASSIGNING_BUILTIN.test(name)) return firstOf(args, assignedIn);
	if (name === 'setx') return guardedName(args[0] ?? '');
	if (ITEM_CMDLET.test(name)) {
		return firstOf(args, (arg) => {
			const items = arg.matchAll(ENV_ITEM);
			return firstOf(
				[...items].map((m) => m[1] as string),
				(item) => guardedWord({ word: item, raw: item }),
			);
		});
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

/** `env -i`, `env -`, `env --ignore-environment` or `exec -c` before a CLI call. */
function clearsEnvironment(words: ShellWord[]): boolean {
	const name = programName(words[0]?.word ?? '');
	if (name !== 'env' && name !== 'exec') return false;
	const clears = name === 'env' ? /^-(?:[0v]*i.*|-i[a-z-]*)?$/ : /^-[a-z]*c/;
	let isCleared = false;
	for (let i = 1; words[i]?.word.startsWith('-'); i++) {
		const { word } = words[i] as ShellWord;
		isCleared ||= clears.test(word);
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
function storedValues(text: string, words: ShellWord[]): string[] {
	const powershell = /^\$\{?env:\w+\}?\s*=\s*(\S[\s\S]*)$/i.exec(text)?.[1];
	if (powershell !== undefined) {
		return splitShellWords(powershell)
			.slice(0, 1)
			.map((w) => w.word);
	}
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

/** The words of each statement, also of scripts in quotes, `depth` deep. */
function statementsWithin(command: string, depth: number): ShellWord[][] {
	const statements = dcSplitSegments(command).map(statementWords);
	if (depth === 0) return statements;
	const scripts = statements.flat().filter(({ word }) => /\S\s+\S/.test(word));
	return [
		...statements,
		...scripts.flatMap(({ word }) => statementsWithin(word, depth - 1)),
	];
}

/** Whether the command assigns a variable whose name it computes. */
function assignsComputedName(command: string): boolean {
	if (!command.includes('$')) return false;
	return dcSplitSegments(command).some((statement) => {
		const [head, ...args] = peelStatement(statement);
		return (
			ASSIGNING_BUILTIN.test(head?.word ?? '') &&
			args.some(({ word }) => /^[^=]*\$/.test(word) && word.includes('='))
		);
	});
}

/** Whether bash can split a value into a human-only call at an `IFS` set here. */
function canIfsSplit(texts: readonly string[], isReachable: boolean): boolean {
	const changes = texts
		.map((text) => (assignsComputedName(text) ? null : ifsCharacters(text)))
		.filter((characters) => characters !== undefined);
	if (changes.length === 0) return false;
	return changes.includes(null)
		? isReachable || humanOnlyReachable(texts)
		: humanOnlyReachable(texts, changes.join(''));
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

/** `$NAME`, `${NAME}`, and the start of `${NAME...`. */
const ANY_REFERENCE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g;
/** Only the forms that yield the value of the variable itself. */
const PLAIN_REFERENCE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

class Scanner implements HumanOnlyScanner {
	private readonly variables = new Map<string, string>();
	private readonly isReachable: boolean;
	private readonly canIfsSplit: boolean;
	/** Whether the command can name the CLI, also in parts (`$p-swarm`). */
	private readonly namesCli: boolean;
	private readonly isCmd: boolean;
	/** Whether `$NAME` yields the value that the harvest holds. */
	private readonly isReadable: (name: string) => boolean;
	private addedText = 0;
	/** Statements already read by the word rules, with what was known then. */
	private readonly read = new Set<string>();
	private variablesVersion = 0;
	/** What `innerStatements` found. */
	private readonly inner = new Map<string, Set<string>>();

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
		const texts = [command, rawCommand].map(withoutHarmlessIfs);
		const plain = (texts[1] as string)
			.replace(/\\\r?\n/g, '')
			.replace(/["'\\]/g, '');
		const setByBuiltins = namesSetByBuiltins(statementsWithin(rawCommand, 2));
		this.canIfsSplit =
			canIfsSplit([...texts, plain], this.isReachable) ||
			// The value is not known then.
			(setByBuiltins?.has('IFS') === true && this.isReachable);
		const unescaped = plain.replace(/\^/g, '');
		this.namesCli =
			SWARM_CLI_NAMED.test(unescaped) || /opencode|swarm/i.test(unescaped);
		this.isReadable = readableVariables(
			rawCommand,
			setByBuiltins,
			isHarmlessValue,
		);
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
		let found = this.checkStatement(segment, 0, null, true);
		for (const inner of this.innerStatements(segment)) {
			if (found !== null) return found;
			this.harvest(inner);
			found = this.checkStatement(inner, 0, null, false);
		}
		return found;
	}

	/**
	 * The statements that the shared collector loses: in `bash -c "tcsh -c 'a';
	 * b"` it takes off both layers at once, and `b` goes with the inner one.
	 */
	private innerStatements(statement: string): Set<string> {
		const known = this.inner.get(statement);
		if (known !== undefined) return known;
		const found = new Set<string>();
		this.inner.set(statement, found);
		if (!/[;&|\n`(]/.test(statement)) return found;
		let text = dcStripOneWrapper(statement);
		for (
			let layer = 1;
			text !== null && layer < DC_UNWRAP_PARANOID_BOUND;
			layer++
		) {
			const next = dcStripOneWrapper(text);
			if (next === null || next === text) break;
			if (dcPlainStatements([text]).size > 1) {
				// Each nested script also costs a collector run, whatever its length.
				this.addedText += text.length + 100;
				if (this.addedText > MAX_ADDED_TEXT) break;
				for (const part of this.collect(text, text)) found.add(part);
				break;
			}
			text = next;
		}
		return found;
	}

	checkWholeCommand(checked: ReadonlySet<string>): HumanOnlyFinding | null {
		// The segment split cuts at a `;`, `|` or line end inside a process
		// substitution, so `bunx opencode-swarm run < <(true;true)
		// acknowledge-spec-drift` reached the per-segment redirection strip in
		// pieces and its subcommand stayed hidden (#4082 follow-up). Collect the
		// command once more with its redirections, process substitutions
		// included, removed before any split. The first collection still holds
		// each substitution body, so this only adds statements.
		const { command, rawCommand } = this.input;
		const stripped = this.checkStripped(command, rawCommand, checked, true);
		return (
			stripped ??
			this.checkJoinedLines(command, rawCommand) ??
			this.checkBackticks(rawCommand) ??
			strongest(
				this.innerAsWritten(rawCommand).map(
					(inner) => () => this.checkStatement(inner, 0, null, false),
				),
			) ??
			(this.addedText > MAX_ADDED_TEXT ? this.aboveLimit() : null) ??
			this.checkEscapedBackticks(rawCommand)
		);
	}

	/**
	 * The normalizer takes the backtick out of `\``, and the backslash that is
	 * left escapes the quote behind it: `-m "fix \`a\`"; call` hides the call.
	 * Read the command once more with a plain character for each pair.
	 */
	private checkEscapedBackticks(rawCommand: string): HumanOnlyFinding | null {
		const plain = rawCommand.replace(ESCAPED_BACKTICK, '$1_');
		if (plain === rawCommand) return null;
		const command = dcNormalizeCommand(plain);
		const again = new Scanner({ ...this.input, command, rawCommand: plain });
		again.addedText = this.addedText + plain.length;
		if (again.addedText > MAX_ADDED_TEXT) return this.aboveLimit();
		const segments = again.collect(command, plain);
		for (const segment of segments) {
			again.harvest(segment);
			const found = again.check(segment);
			if (found !== null) return found;
		}
		return again.checkWholeCommand(segments);
	}

	/**
	 * Assignments are not read again here: the first pass knows the last value
	 * of each variable, and an earlier assignment would replace it.
	 */
	private checkStripped(
		command: string,
		rawCommand: string,
		checked: ReadonlySet<string>,
		isUnlimited: boolean,
	): HumanOnlyFinding | null {
		const stripped = stripBashRedirects(command);
		if (stripped === command) return null;
		for (const segment of this.collect(
			stripped,
			stripBashRedirects(rawCommand),
		)) {
			const found = checked.has(segment)
				? null
				: this.checkStatement(segment, 0, null, isUnlimited);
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
			const found = this.checkStatement(segment, 0, null, false);
			if (found !== null) return found;
		}
		return this.checkStripped(joined, join(rawCommand), new Set(), false);
	}

	/**
	 * The normalized command has lost its backticks, so a substitution in a
	 * deciding word (`run \`cmd\``) is visible only in the written text. A
	 * backtick before a line end is a PowerShell line continuation.
	 */
	private checkBackticks(rawCommand: string): HumanOnlyFinding | null {
		if (!rawCommand.includes('`')) return null;
		const text = this.resolveWithin(
			rawCommand.replace(/`\r?\n/g, ' '),
			ANY_REFERENCE,
		);
		if (text === null) return this.aboveLimit();
		for (const statement of dcSplitSegments(text)) {
			if (!statement.includes('`')) continue;
			const found = this.checkCall(peelStatement(statement), null);
			if (found !== null) return found;
		}
		return null;
	}

	/**
	 * The statements of `command`. The gate refuses a statement that it cannot
	 * read, but only in the text as it was written, so the collector must not
	 * stop at one in another form of the text.
	 */
	private collect(command: string, rawCommand: string): Set<string> {
		const { occurrences } = dcCollectSegmentOccurrences(
			command,
			this.input.cwd,
			rawCommand,
			{ topLevelCmd: this.input.topLevelCmd, readsOn: true },
		);
		const segments = new Set(occurrences.map((o) => o.segment.trim()));
		segments.delete('');
		return new Set([
			...[...segments].flatMap((s) => [s, ...this.innerStatements(s)]),
			...this.innerAsWritten(rawCommand),
		]);
	}

	/** The same from the written text: the segments lose backticks and `'\\''`. */
	private innerAsWritten(rawCommand: string): string[] {
		return dcSplitSegments(rawCommand).flatMap((statement) => [
			...this.innerStatements(statement),
		]);
	}

	/** A `$NAME` that this command assigned becomes its last value. */
	private resolve(text: string): string {
		if (this.variables.size === 0) return text;
		return text.replace(
			ANY_REFERENCE,
			(full: string, name: string) => this.variables.get(name) ?? full,
		);
	}

	/**
	 * The same for a reading that adds refusals to those of `resolve`: null when
	 * the values add more than MAX_ADDED_TEXT to all such readings together.
	 */
	private resolveWithin(
		text: string,
		reference: RegExp,
		canRead: (name: string) => boolean = () => true,
	): string | null {
		if (this.variables.size === 0) return text;
		let out = '';
		let copied = 0;
		for (const m of text.matchAll(reference)) {
			const name = (m[1] ?? m[2]) as string;
			const value = this.variables.get(name);
			if (value === undefined || !canRead(name)) continue;
			this.addedText += value.length;
			if (this.addedText > MAX_ADDED_TEXT) return null;
			out += text.slice(copied, m.index) + value;
			copied = m.index + m[0].length;
		}
		return out + text.slice(copied);
	}

	/** What a reading that is too long says: it can hold any call. */
	private aboveLimit(): HumanOnlyFinding | null {
		return this.namesCli ? { kind: 'limit' } : null;
	}

	/**
	 * One statement: `depth` carriers run it, and `feed` is what they add. The
	 * loose patterns read the text as it was written with every value resolved
	 * when it `isUnlimited`; each other reading has the limit.
	 */
	private checkStatement(
		statement: string,
		depth: number,
		feed: Feed | null,
		isUnlimited: boolean,
	): HumanOnlyFinding | null {
		const key = `${this.variablesVersion}\0${depth}\0${JSON.stringify(feed)}\0${statement}`;
		if (this.read.has(key)) return null;
		this.read.add(key);
		// Each text with its bash redirections removed as well (#4082 follow-up):
		// `bunx opencode-swarm run 2>&1 acknowledge-spec-drift` runs the
		// human-only command, but the patterns stop at the `&`.
		const probesOf = (text: string) => [
			peelProbe(text),
			peelProbe(stripBashRedirects(text)),
		];
		const written = new Set(probesOf(statement));
		// Without its unquoted backslashes, and without cmd.exe carets.
		const others = [
			dropUnquotedBackslashes(statement),
			statement.replace(/\^/g, ''),
		]
			.filter((text) => text !== statement)
			.flatMap(probesOf)
			.filter((probe) => !written.has(probe));
		return strongest([
			() => this.checkPatterns([...written], isUnlimited),
			() => this.checkPatterns([...new Set(others)], false),
			() => this.checkWords(statement, depth, feed),
		]);
	}

	private checkPatterns(
		probes: string[],
		isUnlimited: boolean,
	): HumanOnlyFinding | null {
		// A dequoted copy defeats quoting the subcommand; a $VAR-resolved copy
		// defeats shell-variable indirection (issue #2033 + PR #2200 review).
		// Every variant is matched independently: a partial match in one must
		// not suppress the others.
		const withDequoted = (texts: string[]) => [
			...new Set(texts.flatMap((text) => [text, dequote(text)])),
		];
		const written = withDequoted(probes);
		const values = probes.map((probe) =>
			isUnlimited
				? this.resolve(probe)
				: this.resolveWithin(probe, ANY_REFERENCE),
		);
		const resolved = withDequoted(values.filter((text) => text !== null));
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
		if (isUnresolved || probes.some((probe) => this.splitsIntoCli(probe))) {
			return UNRESOLVED;
		}
		return values.includes(null) ? this.aboveLimit() : null;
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
		// `${NAME/x/y}`, and a variable that can hold another value, are read
		// once with the value and once as they are written.
		const values = [
			this.resolveWithin(statement, ANY_REFERENCE),
			this.resolveWithin(statement, PLAIN_REFERENCE, this.isReadable),
		];
		const isAbove = values.includes(null);
		const texts = isAbove ? [statement] : (values as string[]);
		const resolved = new Set([...new Set(texts)].flatMap(this.readings));
		const written = this.readings(statement);
		return strongest([
			...[...new Set([...written, ...resolved])]
				.filter(canHoldFinding)
				.map(
					(reading) => () =>
						this.checkReading(reading, resolved.has(reading), depth, feed),
				),
			() => (isAbove ? this.aboveLimit() : null),
		]);
	}

	private checkReading(
		reading: string,
		isResolved: boolean,
		depth: number,
		feed: Feed | null,
	): HumanOnlyFinding | null {
		// `{a,b} x` starts with a word, `{ a; }` and `(a)` with a group.
		const text = reading.replace(
			/^(?:[\s(]|\{(?![^\s{}]{0,200}(?:,|\.\.)\S{0,200}\}))+/,
			'',
		);
		const words = statementWords(text);
		const expanded = expandWords(words);
		return strongest(
			(expanded === null ? [words] : [words, expanded]).flatMap((all) => {
				const call = all.slice(countLeadingAssignments(all));
				const environment = () => checkEnvironment(text, all, call);
				if (!isResolved) return [environment];
				return [
					() => this.checkStoredValues(text, all),
					environment,
					() => this.checkCall(call, feed),
					() => this.checkCarrier(call, depth, feed),
				];
			}),
		);
	}

	/** With and without carets, and with and without redirections. */
	private readings(statement: string): string[] {
		return [...new Set([statement, statement.replace(/\^/g, '')])].flatMap(
			(text) => [text, stripBashRedirects(text).trim()],
		);
	}

	private checkCall(
		words: ShellWord[],
		feed: Feed | null,
	): HumanOnlyFinding | null {
		const context = { isCmd: this.isCmd, feed };
		return strongest(
			cliCalls(words).map((cli) => () => judgeCall(words, cli, context)),
		);
	}

	/** A stored value that is a human-only call, for `$C` or a later `eval`. */
	private checkStoredValues(
		text: string,
		stored: ShellWord[],
	): HumanOnlyFinding | null {
		for (const value of storedValues(text, stored)) {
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
		const run = commandRun(words);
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
		// A script in a script is read at each level, so depth costs more. This
		// is also the only bound of the depth.
		this.addedText += payload.length * depth;
		if (this.addedText > MAX_ADDED_TEXT) return this.aboveLimit();
		// A script, and a command that itself runs one (`sh -c '...'`), can hold
		// several statements: the shared collector splits them.
		const statements =
			isScript || dcUnwrapWrappers(payload) !== payload
				? [...this.collect(payload, payload)]
				: [payload];
		return strongest(
			statements.map((s) => () => this.checkStatement(s, depth, feed, false)),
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

/** `call` is `words` without the assignments before the command. */
function checkEnvironment(
	text: string,
	words: ShellWord[],
	call: ShellWord[],
): HumanOnlyFinding | null {
	const variable = changedVariable(text, words);
	if (variable !== null) return { kind: 'environment', variable };
	return clearsEnvironment(call)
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
 * `run <human-only name>` on one line, also with quotes around `run`, the name
 * or a word of it. A quote must follow a quoted name or word directly, so
 * `run "reset the form"` is no call. It can be the other kind of quote.
 */
function callOnOneLine(): string {
	const gap = '[ \\t]+';
	const quoted = (text: string) => `["']${text.replaceAll(' ', gap)}["']`;
	const names = getHumanOnlyAlternation()
		.split('|')
		.flatMap((name) => [
			quoted(name),
			name
				.split(' ')
				.map((word) => `(?:${quoted(word)}|${word}\\b)`)
				.join(gap),
		]);
	return `["']?${gap}(?:${names.join('|')})`;
}

/**
 * Whether `opencode-swarm` is followed anywhere by `run` and then `call`. Only
 * the first CLI name matters, so the search is linear.
 */
function hasCallAfterCliName(text: string, call: string): boolean {
	const cli = /\bopencode-swarm\b/i.exec(text);
	if (cli === null) return false;
	const run = new RegExp(`\\brun(?:${call})`, 'gi');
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
	const names = getHumanOnlyAlternation();
	if (hasCallAfterCliName(text, `\\s+(?:${names})\\b`)) return true;
	// Usage text such as `run <command>` before a line that starts with a
	// command name is no call, so the cleaned text allows no line end there.
	const call = callOnOneLine();
	if (hasCallAfterCliName(cleanedLines(text), call)) return true;
	if (!options.isPatch) return false;
	// A continued line of a patch starts with its marker.
	const unmarked = text.replace(/^[+ -]/gm, '');
	return hasCallAfterCliName(cleanedLines(unmarked), call);
}
