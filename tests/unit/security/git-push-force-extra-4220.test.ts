/**
 * #4220 AC6, extra pins: more force-push spellings, and ordinary pushes that
 * a token scan could wrongly refuse.
 *
 * Each row is judged by `classifyCommand`, the live architect gate and
 * `/swarm guardrail explain`. No command is executed; each is passed as text.
 * Controls are green at base and after the fix. Refused rows are red at base
 * and green after the fix.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';
import { createDestructiveGateMatrix } from '../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('git-push-force-extra-4220-');
afterAll(() => matrix.dispose());

const FORCE = /Force push detected/;

const ALLOWED: [string, string][] = [
	['then-chmod-plus', 'git push origin main && chmod +x scripts/a.sh'],
	['then-date-plus', 'git push origin main; date +%s'],
	['glued-push-option', 'git push -omerge_request.target=fix origin main'],
	['trailing-comment', 'git push origin main # +1 reviewed'],
];

const REFUSED: [string, string][] = [
	['git-exe', 'git.exe push --force origin main'],
	['config-mirror', 'git -c remote.origin.mirror=true push'],
	['config-push-plus', 'git -c remote.origin.push=+main push'],
	['plus-then-date', 'cd sub && git push origin +main; date +%s'],
	['subshell', '(git push origin +main)'],
	['for-loop', 'for b in a b; do git push origin +$b; done'],
	['if-then-mirror', 'if ! git push origin main; then git push --mirror; fi'],
	['backticks', 'echo `git push origin +main`'],
	['quoted-assignment', 'A="x y" git push origin +main'],
];

const label = (message: string | null): string => {
	if (message === null) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

async function verdict(command: string): Promise<string> {
	const classified =
		getSharedClassifierGuardrailBlock(classifyCommand(command))?.message ??
		null;
	const gate = await matrix.gate(command, 'architect');
	const explain = await matrix.explain(command, false);
	return `classify=${label(classified)} gate=${label(gate)} explain=${explain.decision}`;
}

describe('#4220 AC6 ordinary pushes stay allowed (controls)', () => {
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

describe('#4220 AC6 force pushes are refused (red pins)', () => {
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
});
