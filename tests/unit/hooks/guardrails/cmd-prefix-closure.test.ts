/**
 * PR #4160 F-1 / R-01 / P-01 / F-6: cmd.exe statement prefixes (`@`,
 * redirects, `if`, `for`, `start`, parenthesized blocks) and wrapper hops
 * (`cmd /c`, `cmd //c`, `start cmd /c "…"`) compose in ANY order and depth.
 *
 * The collector closes every segment under peel AND unwrap until nothing new
 * appears (dcPrefixUnwrapClosure). Before, the peel output was never
 * re-peeled after an unwrap: `if exist x cmd /c @rd /s ../outside-x` was
 * ALLOWED at the gate and in explain (base blocked it on a parse failure),
 * and 9+ leading `@` or 10+ `start "" /b` were allowed because a fixed
 * eight-step peel dropped the rest silently.
 *
 * Every row is judged in four cells: gate as architect, gate as a coder
 * scoped to `src/`, explain unscoped and explain `--scope src`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	DC_PREFIX_CLOSURE_MAX_STEPS,
	DC_PREFIX_CLOSURE_REASON,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-prefix-closure-');

afterAll(() => {
	matrix.dispose();
});

const at = (n: number) => '@'.repeat(n);

/** Composed shapes: every one must block in all four cells. */
const COMPOSED_BLOCKS: ReadonlyArray<string> = [
	'if exist x cmd /c @rd /s ../outside-x',
	'if exist x if exist y cmd /c @rd /s ../outside-x',
	'@cmd /c @rd /s ../outside-x',
	'@cmd /c @mklink /J l ../x',
	'cmd /c if exist x cmd /c if exist x rd /s /q ../o',
	'cmd /c @cmd /c @rd /s /q ../o',
	'if exist x cmd /c @mklink /J l ..\\outside',
	'if exist x cmd /c >nul rd /s ../o',
	'for %i in (1) do cmd /c @rd /s ../o',
	'if exist x cmd /c start "" /b rd /s ../o',
	'cmd /c if exist x cmd /c @rd /s ../outside-x',
	'start /b cmd /c if exist x cmd /c @rd /s ../outside-x',
	`cmd /c "${'if exist a '.repeat(9)}rd /s /q ../outside-x"`,
	'if exist x cmd /c @rm -rf /',
	'if exist x cmd /c @ln -s ../outside l',
	'if exist x cmd /c for %j in (a) do rd /s /q ../o',
	'if exist x cmd /c start /wait "" cmd /c @rd /s /q ../o',
	`${at(9)}rd /s /q ../outside-x`,
	`${at(12)}rd /s /q ../outside-x`,
	`${at(20)}rd /s /q ../outside-x`,
	`${at(9)}mklink /J l ../x`,
	`${at(12)}mklink /J l ../x`,
	`${at(20)}mklink /J l ../x`,
	`cmd /c ${at(9)}rd /s /q ../outside-x`,
	`${'start "" /b '.repeat(10)}rd /s /q ../outside-x`,
	`${'start "" /b '.repeat(12)}rd /s /q ../outside-x`,
];

describe('prefix peel and wrapper unwrap compose to a fixed point (F-1)', () => {
	for (const command of COMPOSED_BLOCKS) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
			// The composed body is judged by a destructive arm, never refused
			// for the depth bound (the bound would hide a fixed-point gap).
			expect(row.architect ?? '').not.toContain(DC_PREFIX_CLOSURE_REASON);
		});
	}

	test('the collector reaches the verb through peel, unwrap, peel', () => {
		// The discriminating occurrence: `rd /s ../outside-x` exists only after
		// the if-peel, the cmd /c unwrap AND a second (@) peel.
		const { occurrences, depthFailure } = dcCollectSegmentOccurrences(
			'if exist x cmd /c @rd /s ../outside-x',
			matrix.workspace,
		);
		expect(depthFailure).toBeNull();
		expect(occurrences.map((o) => o.segment)).toContain('rd /s ../outside-x');
	});
});

describe('nesting past the closure bound fails closed with one reason', () => {
	// In-workspace and harmless bodies isolate the bound as the only refusal.
	// Literal depths (not derived from the constant) so the rows stay over
	// the bound if the bound itself is ever raised or removed by mistake.
	test('the literal depths below exceed the step bound', () => {
		expect(DC_PREFIX_CLOSURE_MAX_STEPS).toBeLessThan(40);
	});
	const OVER_BOUND: ReadonlyArray<string> = [
		`${'cmd /c if exist x '.repeat(40)}rd /s /q build`,
		`${'start "" /b '.repeat(200)}echo ok`,
	];
	for (const command of OVER_BOUND) {
		test(`refuses with the nesting reason in every cell: ${command.slice(0, 40)}…`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBe(DC_PREFIX_CLOSURE_REASON);
			expect(row.coder).toBe(DC_PREFIX_CLOSURE_REASON);
			expect(row.explain.decision).toBe('block');
			expect(row.explain.text).toContain('too deeply to analyse');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	test('a long `@` run is one peel step, not a bound exhaustion', async () => {
		const row = await matrix.run(`${at(200)}rd /s /q build`);
		expect(row.architect).toBeNull();
		expect(row.coder).toBeNull();
	});

	test('a long assignment run is one peel step, not a bound exhaustion', async () => {
		const assigns = Array.from({ length: 60 }, (_, i) => `A${i}=1`).join(' ');
		const row = await matrix.run(`${assigns} echo hi`);
		expect(row.architect).toBeNull();
		expect(row.coder).toBeNull();
		// …and the verb behind the run is still reached.
		const link = await matrix.gate(`${assigns} mklink /J l ../x`, 'architect');
		expect(link).toMatch(/^BLOCKED:/);
		expect(link ?? '').not.toContain(DC_PREFIX_CLOSURE_REASON);
	});
});

/**
 * F-8-new: a prefix or a `cmd /c` hop does not move the working directory, so
 * the peeled body gets the bare body's verdict. These were refused as
 * "working directory is uncertain" while bare `rd /s /q build` is allowed.
 * `start /d DIR` and a chdir wrapper DO move it.
 */
describe('a prefix keeps the caller working directory (F-8-new)', () => {
	const SAME_AS_BARE: ReadonlyArray<[string, string]> = [
		['@rd /s /q build', 'rd /s /q build'],
		['start /b rd /s /q build', 'rd /s /q build'],
		['cmd /c @rd /s /q build', 'rd /s /q build'],
		['@cmd /c @rd /s /q build', 'rd /s /q build'],
		['@rm -rf build', 'rm -rf build'],
		['@rd /s /q src/build', 'rd /s /q src/build'],
	];
	for (const [prefixed, bare] of SAME_AS_BARE) {
		test(`${prefixed} gets the gate verdict of ${bare}`, async () => {
			const architect = await matrix.gate(prefixed, 'architect');
			const coder = await matrix.gate(prefixed, 'coder');
			expect(architect).toBe(await matrix.gate(bare, 'architect'));
			expect(coder).toBe(await matrix.gate(bare, 'coder'));
			expect(architect ?? '').not.toMatch(/working directory is uncertain/i);
		});
	}

	test('in-workspace prefixed deletes stay allowed', async () => {
		for (const command of ['@rd /s /q build', 'start /b rd /s /q build']) {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
		}
	});

	for (const command of [
		'start /d src rd /s /q build',
		'start /d ..\\x rd /s /q build',
		'start /dsrc rd /s /q build',
	]) {
		test(`start /d moves the cwd, so the target is uncertain: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/working directory is uncertain/i);
			expect(row.coder).toMatch(/working directory is uncertain/i);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	test('a chdir wrapper ahead of a prefix relocates the target', async () => {
		const row = await matrix.run('env -C ../x @rd /s /q build');
		expect(row.architect).toMatch(/^BLOCKED:/);
		expect(row.coder).toMatch(/^BLOCKED:/);
		expect(row.explain.decision).toBe('block');
		expect(row.explainScoped.decision).toBe('block');
	});
});

/**
 * #4082 comment 1 spellings: bash group braces, if/then/fi, `do`, `!`,
 * assignment prefixes and multi-statement `bash -c` bodies.
 */
describe('bash compound prefixes reach the verb arms (F-4)', () => {
	const BASH_BLOCKS: ReadonlyArray<string> = [
		"{ cmd //c 'mklink /J lnk ../x'; }",
		"if true; then cmd //c 'mklink /J lnk ../x'; fi",
		'x=1 mklink /J lnk ../x',
		"bash -c 'true; cmd //c mklink /J lnk ../x'",
		'FOO=1 cmd //c mklink /J lnk ../x',
		'if true; then rd /s /q ../outside-x; fi',
		"for f in a; do cmd //c 'mklink /J lnk ../x'; done",
		'! mklink /J lnk ../x',
		'X="a b" Y=2 mklink /J lnk ../x',
	];
	for (const command of BASH_BLOCKS) {
		test(`blocks in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.coder).toMatch(/^(?:WRITE )?BLOCKED:/);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}

	for (const command of [
		'x=1 echo hi',
		'{ echo a; }',
		'if true; then echo a; fi',
		"bash -c 'true; echo a'",
		'FOO=1 bun test',
	]) {
		test(`stays allowed at the gate: ${command}`, async () => {
			expect(await matrix.gate(command, 'architect')).toBeNull();
			expect(await matrix.gate(command, 'coder')).toBeNull();
		});
	}
});
