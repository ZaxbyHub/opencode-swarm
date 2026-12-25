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

type Row = [id: string, command: string];

const REFUSED: Row[] = [
	['one statement', `${value(2000)}; echo ${uses(1500)}${CLI} status`],
	['quoted uses', `${value(2000)}; echo "${uses(1500)}" ${CLI} status`],
	['in the call', `${value(2000)}; bunx ${CLI} status ${uses(1500)}`],
	['before the call', `${value(2000)}; echo ${uses(1500)}; bunx ${CLI} reset`],
	['commands in commands', `${nestedEnv}bunx ${CLI} status`],
	['doubling', `a0="${'y '.repeat(200)}"; ${doubling(14)}bunx ${CLI} $a14`],
];

const ALLOWED: Row[] = [
	['no CLI', `${value(2000)}; echo ${uses(1500)}`],
	['no CLI, a glob', `${value(2000)}; echo ${uses(1500)}*`],
	['no CLI, statements', `${value(2000)}; ${'echo $a *; '.repeat(400)}`],
	[
		'many assignments and calls',
		`${'a=status; '.repeat(300)}${`bunx ${CLI} $a; `.repeat(100)}`,
	],
	['no CLI, commands in commands', `${nestedEnv}bunx x *`],
	['ordinary use', `${value(20)}; bunx ${CLI} status ${uses(20)}`],
];

/** More than a slow machine needs, less than reading all the text takes. */
const MAX_MS = 3000;

async function verdict(command: string): Promise<string> {
	const started = performance.now();
	const reason = await matrix.gate(command, 'architect');
	const ms = Math.round(performance.now() - started);
	if (ms > MAX_MS) return `slow (${ms} ms)`;
	if (!reason) return 'allowed';
	return /human-only|unresolvable shell variable/.test(reason)
		? 'refused'
		: `other: ${reason.slice(0, 160)}`;
}

describe('above the limit, a command that names the CLI is refused', () => {
	for (const [id, command] of REFUSED) {
		test(id, async () => {
			expect(await verdict(command)).toBe('refused');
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
