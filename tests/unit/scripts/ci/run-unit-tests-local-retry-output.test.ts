import { describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const REPO_ROOT = path.resolve(import.meta.dir, '../../../..');
const LOCAL_UNIT_ENTRY = path.join(
	REPO_ROOT,
	'scripts',
	'ci',
	'run-unit-tests-local.ts',
);
const CHILD_TIMEOUT_MS = 30_000;

interface ChildResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

async function runLocalUnitGate(filePath: string): Promise<ChildResult> {
	const child = Bun.spawn([process.execPath, LOCAL_UNIT_ENTRY, filePath], {
		cwd: REPO_ROOT,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: CHILD_TIMEOUT_MS,
	});
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, exitCode };
	} finally {
		try {
			child.kill('SIGKILL');
		} catch {
			// The bounded child may already have exited.
		}
	}
}

function createFixture(
	directory: string,
	name: string,
	source: string,
): string {
	const filePath = path.join(directory, name);
	writeFileSync(filePath, source, 'utf8');
	return filePath;
}

describe('issue #4050 local unit gate retry output', () => {
	test(
		'prints both output streams from a failed attempt before a passing retry',
		async () => {
			const fixtureDirectory = canonicalMkdtemp('unit-gate-retry-output-');
			const retryMarker = path.join(fixtureDirectory, 'retry.marker');
			const fixture = createFixture(
				fixtureDirectory,
				'retry-then-pass.test.ts',
				[
					"import { test, expect } from 'bun:test';",
					"import { existsSync, writeFileSync } from 'node:fs';",
					"test('fail once with diagnostic output', () => {",
					`  const marker = ${JSON.stringify(retryMarker)};`,
					'  if (!existsSync(marker)) {',
					"    console.log('FIRST_ATTEMPT_STDOUT_MARKER');",
					"    console.error('FIRST_ATTEMPT_STDERR_MARKER');",
					"    writeFileSync(marker, 'failed once');",
					'    expect(false).toBe(true);',
					'  }',
					'});',
					'',
				].join('\n'),
			);

			try {
				const result = await runLocalUnitGate(fixture);
				expect(result.exitCode).toBe(0);
				const stdoutIndex = result.stdout.indexOf(
					'FIRST_ATTEMPT_STDOUT_MARKER',
				);
				const stderrIndex = result.stdout.indexOf(
					'FIRST_ATTEMPT_STDERR_MARKER',
				);
				const passedIndex = result.stdout.indexOf('Passed on retry 1 (flaky)');
				expect(stdoutIndex).toBeGreaterThanOrEqual(0);
				expect(stderrIndex).toBeGreaterThanOrEqual(0);
				expect(stdoutIndex).toBeLessThan(passedIndex);
				expect(stderrIndex).toBeLessThan(passedIndex);
			} finally {
				rmSync(fixtureDirectory, { recursive: true, force: true });
			}
		},
		CHILD_TIMEOUT_MS + 5_000,
	);

	test(
		'prints each failed attempt once and preserves the failure exit code',
		async () => {
			const fixtureDirectory = canonicalMkdtemp('unit-gate-final-attempt-');
			const attemptsFile = path.join(fixtureDirectory, 'attempts.txt');
			const fixture = createFixture(
				fixtureDirectory,
				'always-fail.test.ts',
				[
					"import { test, expect } from 'bun:test';",
					"import { appendFileSync, readFileSync } from 'node:fs';",
					"test('always fails with attempt-specific output', () => {",
					`  const attemptsFile = ${JSON.stringify(attemptsFile)};`,
					"  appendFileSync(attemptsFile, 'attempt\\n');",
					"  const attempt = readFileSync(attemptsFile, 'utf8').trim().split('\\n').length;",
					'  console.log(`ATTEMPT_${attempt}_STDOUT_MARKER`);',
					'  console.error(`ATTEMPT_${attempt}_STDERR_MARKER`);',
					'  expect(false).toBe(true);',
					'});',
					'',
				].join('\n'),
			);

			try {
				const result = await runLocalUnitGate(fixture);
				expect(result.exitCode).toBe(1);
				const output = `${result.stdout}\n${result.stderr}`;
				const relative = path
					.relative(REPO_ROOT, fixture)
					.split(path.sep)
					.join('/');
				expect(result.stderr).toContain(`FAILED: ${relative}`);
				expect(result.stderr).toContain('ATTEMPT_3_STDOUT_MARKER');
				expect(result.stderr).toContain('ATTEMPT_3_STDERR_MARKER');
				expect(output.match(/ATTEMPT_1_STDOUT_MARKER/g)).toHaveLength(1);
				expect(output.match(/ATTEMPT_1_STDERR_MARKER/g)).toHaveLength(1);
				expect(output.match(/ATTEMPT_2_STDOUT_MARKER/g)).toHaveLength(1);
				expect(output.match(/ATTEMPT_2_STDERR_MARKER/g)).toHaveLength(1);
				expect(result.stderr.match(/ATTEMPT_3_STDOUT_MARKER/g)).toHaveLength(1);
				expect(result.stderr.match(/ATTEMPT_3_STDERR_MARKER/g)).toHaveLength(1);
			} finally {
				rmSync(fixtureDirectory, { recursive: true, force: true });
			}
		},
		CHILD_TIMEOUT_MS + 5_000,
	);
});
