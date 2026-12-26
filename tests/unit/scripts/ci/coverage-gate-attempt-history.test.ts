import {
	afterEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import { runStepScript, type StepRun } from '../../../helpers/workflow-step';

/*
 * run-coverage-gate.sh used to keep the output of the last attempt only, so
 * the failure behind a retry-pass was lost. The real script runs here with a
 * stub `bun` that fails a set number of attempts.
 */

const GATE = fs
	.readFileSync(
		path.join(import.meta.dir, '../../../../scripts/ci/run-coverage-gate.sh'),
		'utf8',
	)
	.replace(/\r\n/g, '\n');
const FILE = 'tests/unit/flaky.test.ts';
const LIMIT = 65_536;

// The missing-lcov case waits 5 s inside the gate.
setDefaultTimeout(30_000);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function runGate(
	failures: number,
	{ fillerBytes = 0, noLcov = 0, prelude = '' } = {},
): StepRun & { output: string } {
	const root = canonicalMkdtemp('coverage-history-');
	roots.push(root);
	const cwd = path.join(root, 'work');
	const stubDir = path.join(root, 'stub');
	fs.mkdirSync(path.join(cwd, 'scripts/ci'), { recursive: true });
	fs.mkdirSync(path.join(cwd, path.dirname(FILE)), { recursive: true });
	fs.mkdirSync(stubDir);
	fs.writeFileSync(path.join(cwd, 'scripts/ci/quarantined-tests.txt'), '');
	fs.writeFileSync(path.join(cwd, FILE), '');
	fs.writeFileSync(path.join(cwd, 'list.txt'), `${FILE}\n`);
	fs.writeFileSync(path.join(root, 'filler'), 'x'.repeat(fillerBytes));
	fs.writeFileSync(
		path.join(stubDir, 'bun'),
		[
			'#!/usr/bin/env bash',
			'if [ "$1" != "test" ]; then echo "TN:" > "$3"; echo 99.00 > "$4"; exit 0; fi',
			'echo x >> "$RUNNER_TEMP/attempts"',
			'n=0; while read -r _; do n=$((n + 1)); done < "$RUNNER_TEMP/attempts"',
			'echo "HEAD_OF_$n"; cat "$RUNNER_TEMP/filler"; echo; echo "END_OF_$n"',
			`if [ "$n" -le ${failures} ]; then exit 7; fi`,
			`if [ "$n" -le ${noLcov} ]; then exit 0; fi`,
			'echo "TN:" > coverage/lcov.info',
		].join('\n'),
		{ mode: 0o755 },
	);
	// macOS has no `timeout`; on Windows the real one comes first on PATH.
	fs.writeFileSync(
		path.join(stubDir, 'timeout'),
		'#!/usr/bin/env bash\nshift 3\nexec "$@"\n',
		{ mode: 0o755 },
	);
	const run = runStepScript(prelude + GATE, {
		cwd,
		scratch: root,
		stubDir,
		env: {
			COVERAGE_TEST_LIST: 'list.txt',
			COVERAGE_SHARD_INDEX: '',
			COVERAGE_SHARD_COUNT: '',
			COVERAGE_THRESHOLD: '65.00',
		},
	});
	return {
		...run,
		output: fs.readFileSync(path.join(cwd, 'coverage-output.txt'), 'utf8'),
	};
}

const headers = (output: string) =>
	output.split('\n').filter((line) => line.startsWith('### '));

describe('coverage-output.txt keeps every attempt', () => {
	test('a retry-pass keeps the failed attempts and stays green', () => {
		const run = runGate(2);
		expect(run.status).toBe(0);
		expect(headers(run.output)).toEqual([
			`### ${FILE} (failed attempt 1, exit 7)`,
			`### ${FILE} (failed attempt 2, exit 7)`,
			`### ${FILE}`,
		]);
		for (const n of [1, 2, 3]) expect(run.output).toContain(`END_OF_${n}`);
	});

	test('a hard failure keeps all three attempts and still fails', () => {
		const run = runGate(3);
		expect(run.status).toBe(1);
		expect(headers(run.output)).toHaveLength(3);
		for (const n of [1, 2, 3]) expect(run.output).toContain(`END_OF_${n}`);
	});

	test('a clean pass is recorded once', () => {
		const run = runGate(0);
		expect(run.status).toBe(0);
		expect(headers(run.output)).toEqual([`### ${FILE}`]);
	});

	test('a failed attempt is bounded and keeps its end, where the error is', () => {
		const filler = 200_000;
		const run = runGate(1, { fillerBytes: filler });
		expect(run.status).toBe(0);
		expect(run.output).not.toContain('HEAD_OF_1');
		expect(run.output).toContain('END_OF_1');
		// The last attempt is kept whole, the failed one up to the limit.
		expect(run.output).toContain('HEAD_OF_2');
		expect(run.output.length).toBeGreaterThan(filler + LIMIT);
		expect(run.output.length).toBeLessThan(filler + LIMIT + 1_000);
	});

	test('evidence that cannot be written does not change the result', () => {
		const run = runGate(1, { prelude: 'tail() { return 1; }\n' });
		expect(run.status).toBe(0);
		expect(headers(run.output)).toEqual([
			`### ${FILE} (failed attempt 1, exit 7)`,
			`### ${FILE}`,
		]);
	});

	test('an attempt that exits 0 without lcov.info is recorded as failed', () => {
		const run = runGate(0, { noLcov: 1 });
		expect(run.status).toBe(0);
		expect(headers(run.output)).toEqual([
			`### ${FILE} (failed attempt 1, exit 0)`,
			`### ${FILE}`,
		]);
	});
});
