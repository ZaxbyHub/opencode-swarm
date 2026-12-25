/**
 * #4220 review rows for force pushes.
 *
 * - Above the work cap of the reader, every command that holds the words `git`
 *   and `push` is refused, however the push is spelled.
 * - A command above the classifier's 64 KB limit is read for a force push too.
 * - Brace lists, ranges and values can hold the subcommand and its arguments.
 *
 * Commands are only passed as text to `classifyCommand`.
 */
import { describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';

const FORCE = /Force push detected/;

const label = (command: string): string => {
	const message = getSharedClassifierGuardrailBlock(
		classifyCommand(command),
	)?.message;
	if (message === undefined) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

/** More work than the cap, below 64 KB; a push that forces nothing. */
const overCap = `A="${'a '.repeat(1_900)}";${Array.from(
	{ length: 2_600 },
	(_, i) => `git push $A ${i}$A;`,
).join('')}`;

/** Each spelling is refused, whether a word test can read it or not. */
const OVER_CAP: string[] = [
	'git push --force',
	'git push --{force,}',
	'git push --{force,quiet}',
	'git push -{f,q}',
	'git push origin +{main,dev}',
	'git push ${X:---force}',
	'git push ${X:--f}',
	'git -c remote.o.mirror=true push o',
	'git p"us"h --forc?',
	'git pu\\sh $(echo --force)',
];

const REFUSED: string[] = [
	'git {push,--force}',
	'git {push,origin,+main}',
	'git {push,origin,main,-f}',
	'{git,push,--force}',
	'{git,push} --force',
	'git pus{h..h} --force',
	'git push --forc{e..e}',
	'git push -{f..f}',
	'git push --{a,{b,force}}',
	'A="push --force"; git $A',
	'A="push origin +main"; git $A',
	'printf -v a %s --force; git push $a',
	"printf -v a '%s' '--force'; git push $a",
	'printf -vA %s -f; git push origin main $A',
];

const ALLOWED: string[] = [
	'git {push,origin,main}',
	'git {push,origin,main,--tags}',
	'A="push origin main"; git $A',
	'git push origin v{1..3}',
	'git push origin {main,dev}',
	'git push --{tags,porcelain}',
	'printf -v a %s main; git push origin $a',
	`printf -v msg '%s' "use --force"; git push origin main`,
];

describe('above the work cap', () => {
	test('the cap is reached: a push that forces nothing is refused', () => {
		expect(Buffer.byteLength(overCap)).toBeLessThan(64 * 1024);
		expect(label(overCap)).toBe('force');
		// The same shape below the cap is read, and allowed.
		expect(label('A="a a";git push $A 0$A;git push $A 1$A;')).toBe('allow');
	});

	test('without the word push the command stays allowed', () => {
		expect(label(overCap.replaceAll('push', 'pusx'))).toBe('allow');
	});

	for (const command of OVER_CAP) {
		test(command, () => {
			expect(label(`${overCap} ${command}`)).toBe('force');
			expect(label(`${command}; ${overCap}`)).toBe('force');
		});
	}
});

describe('above 64 KB', () => {
	const words = 'x'.repeat(66_000);

	for (const command of ['git push --force', 'git push origin +main']) {
		test(command, () => {
			expect(label(`${command} # ${words}`)).toBe('force');
			expect(label(`echo ${words}; ${command}`)).toBe('force');
		});
	}

	test('a push that forces nothing keeps its verdict', () => {
		expect(label(`git push origin main # ${words}`)).toBe('allow');
	});
});

describe('brace lists, ranges and values: refused', () => {
	for (const command of REFUSED) {
		test(command, () => {
			expect(label(command)).toBe('force');
		});
	}
});

describe('brace lists, ranges and values: allowed', () => {
	for (const command of ALLOWED) {
		test(command, () => {
			expect(label(command)).toBe('allow');
		});
	}
});
