/**
 * PR #4160 Stage B round 4: a glued cmd.exe switch run longer than the
 * normalizer's step bound is not read, so the payload behind it runs
 * unguarded. Verified on cmd.exe: `cmd /d/d/... (40 times) /c rd /s /q v`
 * removed the directory. The spaced spelling of the same run is refused (read
 * by the older unwrap), so only the glued spelling falls through.
 *
 * This file FAILS at b0d4f0a97: dcCmdLauncherNormalize returned null once
 * `count` reached 32, which every cell read as "no launcher". Round 5 (F1)
 * removed the bound: every pass consumes a switch, so the run ends.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { DC_PREFIX_UNREAD_REASON } from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-bound-');
afterAll(() => matrix.dispose());

const RD = 'rd /s /q ..\\outside-x';
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.\\outside-x"/;

async function expectRefused(command: string, reason: string | RegExp) {
	const row = await matrix.run(command);
	if (typeof reason === 'string') {
		expect(row.architect).toBe(reason);
		expect(row.coder).toBe(reason);
	} else {
		expect(row.architect).toMatch(reason);
		expect(row.coder).toMatch(reason);
	}
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('a glued switch run past 32 switches', () => {
	for (const [label, run] of [
		['32 /d', '/d'.repeat(32)],
		['40 /d', '/d'.repeat(40)],
		['40 //d', '//d'.repeat(40)],
		['20 /d/q pairs', '/d/q'.repeat(20)],
		['100 /e:on', '/e:on'.repeat(100)],
	] as const) {
		for (const binary of ['cmd', 'cmd.exe', '%COMSPEC%']) {
			test(`rd behind ${binary} ${label}`, async () => {
				await expectRefused(`${binary} ${run}/c ${RD}`, RD_REASON);
			});
		}
		test(`unread head behind cmd ${label}`, async () => {
			await expectRefused(`cmd ${run}/c ${UNREAD_IF}`, DC_PREFIX_UNREAD_REASON);
		});
	}
});
