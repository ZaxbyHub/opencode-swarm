/**
 * #4220: a push argument in a variable is judged by the value that the shell
 * stores, not by the text of the assignment.
 *
 * - Bash removes quotes and backslashes from `F=--fo\rce`, and expands the
 *   brace lists of `for` and `printf -v` words. In double quotes it keeps `\r`.
 * - cmd.exe removes the carets of a `set` value.
 *
 * Commands are only passed as text to the reader.
 */
import { describe, expect, test } from 'bun:test';
import { forcePushIn } from '../../../src/security/git-force-push';

const REFUSED: string[] = [
	'F=--fo\\rce; git push $F',
	'F=--fo"rce"; git push $F',
	'F="--fo"rce; git push $F',
	'F=-"-force"; git push $F',
	'F=\'--fo\'rce; git push "$F"',
	'F=\\-\\-force; git push ${F}',
	'F="+"main; git push origin $F',
	'F=\\+main; git push origin $F',
	'F=+ma\\in; git push origin $F',
	'export F=--fo\\rce; git push $F',
	'export "F=--force"; git push $F',
	'export "F=--fo"rce; git push $F',
	'declare -x F=--fo\\rce; git push $F',
	"env F=--fo\\rce bash -c 'git push $F'",
	'F=--fo\\rce; G=$F; git push $G',
	'A=pu\\sh; git $A --force',
	'A="push --fo"rce; git $A',
	'for F in --fo\\rce; do git push $F; done',
	'for F in --fo"rce"; do git push $F; done',
	'for F in main --force; do git push "$F"; done',
	'for F in main +dev; do git push origin "$F"; done',
	'for F in --{force,x}; do git push $F; done',
	'for F in --{tags,force}; do git push "$F"; done',
	'printf -v F %s --fo\\rce; git push $F',
	'printf -v F %s --{force,x}; git push $F',
	'printf -v F %s --force; git push "$F"',
	'printf -v F %s --fo\\rce; git push "$F"',
	'printf -v"F" %s --force; git push $F',
	'printf "-v" F %s --force; git push $F',
	'printf -v F --fo\\rce; git push $F',
	'git push ${F:---fo\\rce}',
	'git push ${F:---fo"rce"}',
	'git push "${F:---force}"',
	': ${F:=--fo\\rce}; git push $F',
	': ${F:=--force}; git push $F',
	'set F=--fo^rce&& git push %F%',
	'set F=--force&& git push %F%',
	'set "F=--force"&& git push %F%',
	"$F = '--force'; git push $F",
	"$F='--force'; git push $F",
	"bash -c 'F=--fo\\rce; git push $F'",
	'pri\\ntf -v F %s --force; git push $F',
	'f\\or F in --force; do git push $F; done',
	"eval 'F=--force'; git push $F",
];

const ALLOWED: string[] = [
	'F=ma\\in; git push origin $F',
	'F="--fo\\rce"; git push $F',
	"F='--fo\\rce'; git push $F",
	'F="--tags"; git push $F',
	'for F in main dev; do git push origin "$F"; done',
	'for F in v{1..400}; do git push origin $F; done',
	'printf -v F %s ma\\in; git push origin $F',
	'F=--fo\\rce; git push origin main',
	'git commit -m "F=--force"; git push origin main',
	'export F=ma"in"; git push origin $F',
];

describe('a value that forces is refused', () => {
	for (const command of REFUSED) {
		test(command, () => {
			expect(forcePushIn(command)).toBe(true);
		});
	}

	test('after many other values of the same variable', () => {
		const others = Array.from({ length: 200 }, (_, i) => `F=v${i};`).join(' ');
		expect(forcePushIn(`${others} F=--fo\\rce; git push $F`)).toBe(true);
		expect(forcePushIn(`${others}\n$F = '--force'\ngit push $F`)).toBe(true);
	});

	test('in a value that is too long to read', () => {
		const long = 'x '.repeat(2_050);
		expect(forcePushIn(`F="${long}--force"; git push $F`)).toBe(true);
		expect(forcePushIn(`F="${long}--force"; git push origin main`)).toBe(false);
	});

	test('behind many words of other values', () => {
		const words = (word: string) => `${word} `.repeat(1_900);
		const text = `A="${words('x')}"; A="${words('y')}"; A="${words('z')}--force"; git push $A`;
		expect(forcePushIn(text)).toBe(true);
	});
});

describe('a value that forces nothing is allowed', () => {
	for (const command of ALLOWED) {
		test(command, () => {
			expect(forcePushIn(command)).toBe(false);
		});
	}
});
