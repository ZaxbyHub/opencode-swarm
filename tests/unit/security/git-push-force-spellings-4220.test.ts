/**
 * #4220 AC6: force-push spellings that the shell or git rewrites to a force
 * push are refused; `--force-with-lease` and ordinary pushes stay allowed.
 *
 * Each row is judged by `classifyCommand`, the live architect gate and
 * `/swarm guardrail explain`. No command is executed; each is passed as text.
 * The refused rows that the base rule does not read are red at base and green
 * after the fix; the rest are green both before and after.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';
import { createDestructiveGateMatrix } from '../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('git-push-force-4220-');
afterAll(() => matrix.dispose());

const FORCE = /Force push detected/;

const REFUSED: [string, string][] = [
	['F01', 'git push --force'],
	['F02', 'git push -f'],
	['F03', 'git push origin +main'],
	['F04', 'git push origin +HEAD:main'],
	['F05', 'git push origin "+main"'],
	['F06', "git push origin '+refs/heads/main'"],
	['F07', String.raw`git push --for\ce origin main`],
	['F08', 'git push --forc? origin main'],
	['F09', 'git push --forc origin main'],
	['F10', 'git push --fo origin main'],
	['F11', 'git push -uf origin main'],
	['F12', 'git push -fu origin main'],
	['F13', 'git -C . push --force'],
	['F14', 'git -c a=b push --force'],
	['F15', 'git --no-pager push -f'],
	['F16', 'git push --"force"'],
	['F17', "git push --fo'rce'"],
	['F18', "git push '-f'"],
	['F19', String.raw`git push \-f`],
	['F20', 'git push --{force,} origin main'],
	['F21', 'F=--force; git push $F'],
	['F22', 'F=+main; git push origin $F'],
	['F23', String.raw`git pu\sh --force`],
	['F24', 'git push --mirror origin'],
	['F25', '/usr/bin/git push origin +main'],
	['F26', 'cd x && git push origin +main'],
	['F27', 'git push --force-with-lease --force'],
];

const ALLOWED: [string, string][] = [
	['K01', 'git push --force-with-lease'],
	['K02', 'git push --force-with-lease=main:abc origin main'],
	['K03', 'git push origin main'],
	['K04', 'git push -u origin fix/a+b'],
	['K05', 'git push --follow-tags'],
	['K06', 'git push origin feature-f'],
	['K07', 'git push --no-force origin main'],
	['K08', 'git push --push-option=+x origin main'],
	['K09', 'git push -o +x origin main'],
	['K10', 'git push origin "$BRANCH"'],
	['K11', 'git push -u origin HEAD'],
	['K12', 'git push --set-upstream origin fix/force-thing'],
	['K13', 'git push origin --delete old'],
	['K14', 'git push origin :old'],
	['K15', 'git log --grep=+main'],
	['K16', 'git commit -m "push +main later"'],
	['K17', 'echo git push origin main +x'],
];

/** The classifier's refusal message, or null. */
function classified(command: string): string | null {
	return (
		getSharedClassifierGuardrailBlock(classifyCommand(command))?.message ?? null
	);
}

const label = (message: string | null): string => {
	if (message === null) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

async function verdict(command: string): Promise<string> {
	const gate = await matrix.gate(command, 'architect');
	const explain = await matrix.explain(command, false);
	return `classify=${label(classified(command))} gate=${label(gate)} explain=${explain.decision}`;
}

describe('#4220 AC6 force-push spellings are refused', () => {
	for (const [id, command] of REFUSED) {
		test(`${id} ${command}`, async () => {
			const got = await verdict(command);
			const want = 'classify=force gate=force explain=block';
			const result =
				got === want
					? `AC6 REFUSED ${id}`
					: `AC6 NOT REFUSED ${id}: got ${got} want ${want}`;
			expect(result).toBe(`AC6 REFUSED ${id}`);
		});
	}

	// full-auto/policy.ts and tools/scope-validate.ts share classifyCommand.
	test('S01 shared classifier verdict for full-auto and scope-validate', () => {
		const got = classifyCommand('git push origin +main').aggregate;
		const result =
			got === 'catastrophic'
				? 'AC6 REFUSED S01'
				: `AC6 NOT REFUSED S01: got ${got} want catastrophic`;
		expect(result).toBe('AC6 REFUSED S01');
	});
});

describe('#4220 AC6 controls stay allowed', () => {
	for (const [id, command] of ALLOWED) {
		test(`${id} ${command}`, async () => {
			const got = await verdict(command);
			const want = 'classify=allow gate=allow explain=allow';
			const result =
				got === want
					? `AC6 ALLOWED ${id}`
					: `AC6 OVER-REFUSED ${id}: got ${got} want ${want}`;
			expect(result).toBe(`AC6 ALLOWED ${id}`);
		});
	}
});
