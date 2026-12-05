import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { runUnitGate } from '../../../../scripts/ci/run-unit-tests-local';

const ROOT = path.resolve(import.meta.dir, '../../../..');
const FILE = 'retry-output-fixture.test.ts';

type RunTest = NonNullable<Parameters<typeof runUnitGate>[2]>;
type Report = Awaited<ReturnType<RunTest>>;

function failedAttempt(attempt: number): Report {
	return {
		status: 'failed',
		results: [
			{
				status: 'failed',
				stdout: `ATTEMPT_${attempt}_STDOUT`,
				stderr: `ATTEMPT_${attempt}_STDERR`,
			},
		],
	};
}

async function runGate(reports: Report[]) {
	const events: { stream: 'stdout' | 'stderr'; message: string }[] = [];
	const outputBeforeAttempts: string[][] = [];
	const runTest: RunTest = async (root, file) => {
		expect(root).toBe(ROOT);
		expect(file).toBe(FILE);
		outputBeforeAttempts.push(
			events
				.filter((event) => event.stream === 'stdout')
				.map((event) => event.message)
				.slice(1),
		);
		const report = reports.shift();
		if (!report) throw new Error('Gate exceeded the expected attempt count');
		return report;
	};
	const exitCode = await runUnitGate(ROOT, [FILE], runTest, {
		log: (message: string) => events.push({ stream: 'stdout', message }),
		warn: (message: string) => events.push({ stream: 'stderr', message }),
		error: (message: string) => events.push({ stream: 'stderr', message }),
	});
	expect(reports).toHaveLength(0);
	return {
		exitCode,
		outputBeforeAttempts,
		stdout: events
			.filter((event) => event.stream === 'stdout')
			.map((event) => event.message),
		stderr: events
			.filter((event) => event.stream === 'stderr')
			.map((event) => event.message),
	};
}

describe('issue #4050 local unit gate retry output', () => {
	test('prints both captured streams before a passing retry', async () => {
		const result = await runGate([
			failedAttempt(1),
			{ status: 'passed', results: [] },
		]);

		expect(result.exitCode).toBe(0);
		expect(result.outputBeforeAttempts).toEqual([
			[],
			['ATTEMPT_1_STDOUT\nATTEMPT_1_STDERR'],
		]);
		expect(result.stdout.slice(1)).toEqual([
			'ATTEMPT_1_STDOUT\nATTEMPT_1_STDERR',
			`Passed on retry 1 (flaky): ${FILE}`,
		]);
	});

	test('prints each failed attempt once and preserves the failure exit code', async () => {
		const result = await runGate([
			failedAttempt(1),
			failedAttempt(2),
			failedAttempt(3),
		]);

		expect(result.exitCode).toBe(1);
		expect(result.outputBeforeAttempts).toEqual([
			[],
			['ATTEMPT_1_STDOUT\nATTEMPT_1_STDERR'],
			[
				'ATTEMPT_1_STDOUT\nATTEMPT_1_STDERR',
				'ATTEMPT_2_STDOUT\nATTEMPT_2_STDERR',
			],
		]);
		expect(result.stdout.slice(1)).toEqual([
			'ATTEMPT_1_STDOUT\nATTEMPT_1_STDERR',
			'ATTEMPT_2_STDOUT\nATTEMPT_2_STDERR',
		]);
		expect(result.stderr).toEqual([
			`Attempt 1 failed, retrying (1/2): ${FILE}`,
			`Attempt 2 failed, retrying (2/2): ${FILE}`,
			`FAILED: ${FILE}`,
			'ATTEMPT_3_STDOUT\nATTEMPT_3_STDERR',
		]);
	});

	test('replays a reason-only failure with secrets redacted and output bounded', async () => {
		const credential = 'sk-' + 'syntheticcredential1234567890';
		const result = await runGate([
			{
				status: 'failed',
				results: [
					{
						status: 'crashed',
						reason:
							'Could not launch test: ' + credential + ' ' + 'a'.repeat(70_000),
					},
				],
			},
			{ status: 'passed', results: [] },
		]);

		expect(result.exitCode).toBe(0);
		const diagnostic = result.stdout[1];
		expect(diagnostic).toStartWith(
			'Could not launch test: [REDACTED:openai_api_key]',
		);
		expect(diagnostic).not.toContain(credential);
		expect(diagnostic).toEndWith('[TRUNCATED]');
		expect(Buffer.byteLength(diagnostic)).toBeLessThanOrEqual(65_536);
		expect(result.stdout[2]).toBe(`Passed on retry 1 (flaky): ${FILE}`);
	});

	test('redacts and bounds the final failure reason without losing its diagnostic', async () => {
		const credential = 'sk-' + 'syntheticcredential1234567890';
		const result = await runGate([
			failedAttempt(1),
			failedAttempt(2),
			{
				status: 'failed',
				results: [
					{
						status: 'crashed',
						reason:
							'Final launch failed: ' + credential + ' ' + 'a'.repeat(70_000),
					},
				],
			},
		]);

		expect(result.exitCode).toBe(1);
		expect(result.stderr[2]).toBe(`FAILED: ${FILE}`);
		const diagnostic = result.stderr[3];
		expect(diagnostic).toStartWith(
			'Final launch failed: [REDACTED:openai_api_key]',
		);
		expect(diagnostic).not.toContain(credential);
		expect(diagnostic).toEndWith('[TRUNCATED]');
		expect(Buffer.byteLength(diagnostic)).toBeLessThanOrEqual(65_536);
	});
});
