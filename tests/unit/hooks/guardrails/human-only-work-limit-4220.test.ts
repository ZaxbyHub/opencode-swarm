/**
 * #4220 review rows: the human-only check reads a limited amount of text.
 *
 * A short command can yield very much text through its variables. Above the
 * limit a command that names the CLI is refused, and any other command keeps
 * the verdict of the rules that read the text as it was written.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('human-only-limit-');
afterAll(() => matrix.dispose());
// The first call loads the parser.
beforeAll(async () => {
	await matrix.gate('git status', 'architect');
});

const CLI = 'opencode-swarm run';
const value = (size: number): string => `a="${'y '.repeat(size)}"`;
const uses = (count: number): string => '$a '.repeat(count);
/** Each variable holds the one before it twice. */
const doubling = (levels: number): string =>
	Array.from({ length: levels }, (_, i) => `a${i + 1}=$a${i}$a${i}; `).join('');

/** `env` in `env`, each with brace words from a value. */
const nestedEnv = `a="${'{A,B}=1 '.repeat(200)}"; ${'env $a '.repeat(30)}`;

type Form = (size: number) => string;

/** Refused only for their size: the same form with little text is allowed. */
const TOO_LONG: [id: string, form: Form][] = [
	['one statement', (n) => `${value(n)}; echo ${uses(n)}${CLI} status`],
	['quoted uses', (n) => `${value(n)}; echo "${uses(n)}" ${CLI} status`],
	['in the call', (n) => `${value(n)}; bunx ${CLI} status ${uses(n)}`],
	[
		'before the call',
		(n) => `${value(n)}; echo ${uses(n)}; bunx ${CLI} status`,
	],
	[
		'only a path',
		(n) => `${value(n)}; echo ${uses(n)}node_modules/opencode-swarm`,
	],
];
const SMALL = 20;
const LARGE = 1500;

/** Refused at any size: these rows pin the time only. */
const SLOW: [id: string, command: string][] = [
	['commands in commands', `${nestedEnv}bunx ${CLI} status`],
	['doubling', `a0="${'y '.repeat(200)}"; ${doubling(14)}bunx ${CLI} $a14`],
	['glued -S options', `env ${'-S'.repeat(10_000)} ${CLI} status`],
];

const ALLOWED: [id: string, command: string][] = [
	['no CLI', `${value(2000)}; echo ${uses(1500)}`],
	['no CLI, a glob', `${value(2000)}; echo ${uses(1500)}*`],
	['no CLI, statements', `${value(2000)}; ${'echo $a *; '.repeat(400)}`],
	[
		'many assignments and calls',
		`${'a=status; '.repeat(300)}${`bunx ${CLI} $a; `.repeat(100)}`,
	],
	['no CLI, commands in commands', `${nestedEnv}bunx x *`],
];

/** More than a slow machine needs, less than reading all the text takes. */
const MAX_MS = 3000;

async function verdict(command: string): Promise<string> {
	let ms = Number.POSITIVE_INFINITY;
	let reason: string | null = null;
	// Best of two, so that a busy machine does not decide the row.
	for (let run = 0; run < 2 && ms > MAX_MS; run++) {
		const started = performance.now();
		reason = await matrix.gate(command, 'architect');
		ms = Math.min(ms, Math.round(performance.now() - started));
	}
	if (ms > MAX_MS) return `slow (${ms} ms)`;
	if (!reason) return 'allowed';
	if (/too long for the human-only check/.test(reason)) return 'too long';
	return /human-only|unresolvable shell variable/.test(reason)
		? 'refused'
		: `other: ${reason.slice(0, 160)}`;
}

describe('above the limit, a command that names the CLI is refused', () => {
	for (const [id, form] of TOO_LONG) {
		test(`${id}: only the long form, and for its size`, async () => {
			expect(await verdict(form(SMALL))).toBe('allowed');
			expect(await verdict(form(LARGE))).toBe('too long');
		}, 60_000);
	}
});

describe('refused in a short time', () => {
	for (const [id, command] of SLOW) {
		test(id, async () => {
			expect(await verdict(command)).toMatch(/^(?:refused|too long)$/);
		}, 60_000);
	}
});

describe('other commands stay allowed', () => {
	for (const [id, command] of ALLOWED) {
		test(id, async () => {
			expect(await verdict(command)).toBe('allowed');
		}, 60_000);
	}
});
