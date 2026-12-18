/**
 * PR #4160 mutation follow-up (F-1 / F-4 / F-8-new): closure branches that no
 * sibling test pinned. Each row below fails under a named single-line mutant
 * of dcPrefixUnwrapClosure / dcBashPrefixPeel (see the comment on the row).
 *
 * Every block row is judged in four cells: gate as architect, gate as a coder
 * scoped to `src/`, explain unscoped and explain `--scope src`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	DC_PREFIX_CLOSURE_REASON,
	DC_UNWRAP_PARANOID_BOUND,
} from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-prefix-closure-gaps-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

async function expectBlockedEverywhere(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(BLOCKED);
	expect(row.coder).toMatch(BLOCKED);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('bash `elif`/`else` and quoted assignments reach the verb arms', () => {
	for (const command of [
		// drop `elif` from the keyword set: `elif rd …` is a segment led by `elif`
		'if false; then echo a; elif rd /s /q ../outside-x; then echo b; fi',
		// drop `else` from the keyword set
		'if false; then echo a; else rd /s /q ../outside-x; fi',
		// drop the single-quoted value arm of the assignment run
		"X='a b' mklink /J lnk ../x",
		"X='a b' Y='c' mklink /J lnk ../x",
	]) {
		test(`blocks in every cell: ${command}`, async () => {
			await expectBlockedEverywhere(command);
		});
	}
});

describe('a chdir wrapper behind a statement prefix relocates the target', () => {
	// Mutant: skip dcExpandDestructiveSegments inside the closure. The bare
	// `env -C ../x rd …` is blocked by the top-level expansion, but a prefixed
	// one only reaches the wrapper after the peel, so the closure must expand
	// it: `@env -C ../x rd /s /q build` was ALLOWED without the expansion.
	for (const command of [
		'@env -C ../x rd /s /q build',
		'@@env -C ../x rd /s /q build',
		'@sudo -D ../x rd /s /q build',
		'if exist x env -C ../x rd /s /q build',
		'if exist x sudo -D ../x rd /s /q build',
		'for %i in (a) do env -C ../x rd /s /q build',
		'start "" /b env -C ../x rd /s /q build',
	]) {
		test(`blocks in every cell: ${command}`, async () => {
			await expectBlockedEverywhere(command);
		});
	}

	test('an in-workspace chdir wrapper behind a prefix keeps the bare verdict', async () => {
		const bare = 'env -C src rd /s /q build';
		for (const prefixed of [
			'@env -C src rd /s /q build',
			'if exist x env -C src rd /s /q build',
		]) {
			for (const role of ['architect', 'coder'] as const) {
				expect(await matrix.gate(prefixed, role)).toBe(
					await matrix.gate(bare, role),
				);
			}
		}
	});
});

describe('the unwrap depth bound holds behind a statement prefix', () => {
	// The top-level collector only sees `@cmd /c …` as a non-wrapper, so the
	// 70 hops are first unwrapped inside the closure. Mutant: ignore
	// depthExceeded there — the partially unwrapped text was analysed and the
	// command ALLOWED.
	const hops = (n: number) => 'cmd /c '.repeat(n);
	test('the literal depth exceeds the paranoid bound', () => {
		expect(DC_UNWRAP_PARANOID_BOUND).toBeLessThan(70);
	});
	for (const command of [
		`@${hops(70)}echo ok`,
		`if exist x ${hops(70)}echo ok`,
		`start /b ${hops(70)}echo ok`,
	]) {
		test(`refuses in every cell: ${command.slice(0, 32)}…`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/nesting exceeds the inspection bound/);
			expect(row.coder).toMatch(/nesting exceeds the inspection bound/);
			expect(row.explain.decision).toBe('block');
			expect(row.explain.text).toContain('exceeds the inspection bound');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	test('a shallow hop run behind a prefix stays allowed', async () => {
		for (const command of [
			`@${hops(10)}echo ok`,
			`if exist x ${hops(10)}echo ok`,
		]) {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
		}
	});
});

describe('the closure step bound counts wrapper unwrap hops', () => {
	// Each `cmd /c if exist x ` layer costs one unwrap hop AND one peel step.
	// Mutant: do not count the unwrap hop — twenty layers (40 steps) fell to
	// 20 steps, under the 32-step bound, and the in-workspace delete passed.
	test('twenty alternating layers refuse with the nesting reason', async () => {
		const command = `${'cmd /c if exist x '.repeat(20)}rd /s /q build`;
		const row = await matrix.run(command);
		expect(row.architect).toBe(DC_PREFIX_CLOSURE_REASON);
		expect(row.coder).toBe(DC_PREFIX_CLOSURE_REASON);
		expect(row.explain.decision).toBe('block');
		expect(row.explain.text).toContain('too deeply to analyse');
		expect(row.explainScoped.decision).toBe('block');
	});

	test('ten alternating layers (under the bound) stay allowed', async () => {
		const command = `${'cmd /c if exist x '.repeat(10)}rd /s /q build`;
		expect(await matrix.gate(command, 'architect')).toBeNull();
		expect(await matrix.gate(command, 'coder')).toBeNull();
	});
});
