import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { buildSurfaceItems } from '../../../scripts/ci/repository-validation';
import { checkInventory } from '../../../scripts/ci/windows-container/run-suite';
import {
	assertNativeWindowsHost,
	assertNativeWindowsResult,
	parseBunCounts,
	parseBunRowCounts,
	partitionFiles,
	verifyReceipts,
	WINDOWS_CI_MAX_OUTPUT_BYTES,
} from '../../../scripts/ci/windows-container/suite-receipts';

test('checks freeze exact Git files per Bun command before execution', () => {
	const items = buildSurfaceItems({
		root: resolve(import.meta.dir, '../../..'),
		surfaces: [
			'security',
			'memory-recall-regression',
			'smoke',
			'php-validation',
		],
	});
	const tests = items.filter(
		(item) => item.argv[0] === 'bun' && item.argv.includes('test'),
	);
	const [security, smoke, php] = tests;
	const direct = tests
		.slice(2)
		.map((item) => item.file.replace('surface:php-validation/', ''));
	const tracked = [
		'tests/security/a.test.ts',
		'tests/security/sub/b.test.ts',
		'tests/smoke/c.test.ts',
		...direct,
	];
	const calls: string[][] = [];
	const lookup = checkInventory(items, (...args) => {
		calls.push(args);
		return `${tracked.join('\0')}\0`;
	});
	expect(calls).toEqual([
		[
			'ls-files',
			'-z',
			'--',
			'tests/security/*.test.ts',
			'tests/smoke/*.test.ts',
			...direct,
		],
	]);
	expect(lookup(security.file, security.argv)).toEqual(tracked.slice(0, 2));
	expect(lookup(smoke.file, smoke.argv)).toEqual([tracked[2]]);
	expect(lookup(php.file, php.argv)).toEqual([direct[0]]);
	expect(() => lookup(security.file, smoke.argv)).toThrow(/target/);
	expect(() => lookup('unknown', security.argv)).toThrow(/target/);
	expect(calls).toHaveLength(1);
	for (const bad of [
		tracked.slice(2),
		[...tracked, tracked[0]],
		tracked.slice(0, -1),
	]) {
		expect(() => checkInventory(items, () => `${bad.join('\0')}\0`)).toThrow(
			/inventory/,
		);
	}
	expect(() => checkInventory(items, () => tracked.join('\0'))).toThrow(
		/inventory/,
	);
	expect(() =>
		checkInventory(items, () => {
			throw new Error('Git failed');
		}),
	).toThrow('Git failed');
});

test('Windows CI shards cover every tracked test file exactly once regardless of discovery order', () => {
	const files = ['src/c.test.ts', 'src/a.test.ts', 'src/b.test.ts'];
	const shards = [1, 2].map((shard) => partitionFiles(files, shard, 2));
	expect(shards).toEqual([
		['src/a.test.ts', 'src/c.test.ts'],
		['src/b.test.ts'],
	]);
	expect(() => partitionFiles([files[0], files[0]], 1, 2)).toThrow('duplicate');
	expect(() => partitionFiles(files, 4, 4)).toThrow('empty');
});

test('a green Windows CI batch must contain one successful native receipt per expected file', () => {
	const files = ['a.test.ts', 'b.test.ts'];
	const a = {
		file: files[0],
		status: 'passed',
		startedAt: '2026-01-01T00:00:00Z',
		exitCode: 0,
	};
	const b = { ...a, file: files[1] };
	expect(() => verifyReceipts(files, [a, b])).not.toThrow();
	expect(() => verifyReceipts(files, [a])).toThrow('missing');
	expect(() => verifyReceipts(files, [a, a, b])).toThrow('duplicate');
	expect(() =>
		verifyReceipts(files, [a, { ...b, exitCode: null, startedAt: null }]),
	).toThrow('native result');
	expect(() => verifyReceipts(files, [a, { ...b, file: 'c.test.ts' }])).toThrow(
		'unexpected',
	);
	// Each success condition is required on its own: a single failing arm
	// with every other field green must still reject the receipt.
	expect(() => verifyReceipts(files, [a, { ...b, exitCode: 1 }])).toThrow(
		'native result',
	);
	expect(() => verifyReceipts(files, [a, { ...b, status: 'failed' }])).toThrow(
		'native result',
	);
	expect(() => verifyReceipts(files, [a, { ...b, startedAt: null }])).toThrow(
		'native result',
	);
});

test('Windows CI accepts only a native win32 x64 host and a green win32 runtime result', () => {
	expect(() => assertNativeWindowsHost('win32', 'x64')).not.toThrow();
	expect(() => assertNativeWindowsHost('linux', 'x64')).toThrow(
		'Expected native Windows x64',
	);
	expect(() => assertNativeWindowsHost('win32', 'arm64')).toThrow(
		'Expected native Windows x64',
	);
	expect(() => assertNativeWindowsResult('win32', 'passed')).not.toThrow();
	expect(() => assertNativeWindowsResult('linux', 'passed')).toThrow(
		'Native Windows validation not green: linux passed',
	);
	expect(() => assertNativeWindowsResult('win32', 'failed')).toThrow(
		'Native Windows validation not green: win32 failed',
	);
});

test('Bun receipts require reconciled terminal test-case counts', () => {
	const summary =
		' 1 pass\n 1 skip\n 1 todo\n 0 fail\n 1 expect() calls\nRan 3 tests across 1 file. [18ms]\n';
	expect(parseBunCounts(summary)).toEqual({
		passed: 1,
		skipped: 1,
		todo: 1,
		total: 3,
		files: 1,
	});
	expect(() => parseBunCounts('acknowledged')).toThrow('missing');
	expect(() => parseBunCounts(summary.replace('Ran 3', 'Ran 4'))).toThrow(
		'inconsistent',
	);
	expect(() => parseBunCounts(summary.replace('0 fail', '1 fail'))).toThrow(
		'non-green',
	);
	// Counts that reconcile (1 pass + 1 fail = 2) isolate the failed-count arm.
	expect(() =>
		parseBunCounts(
			' 1 pass\n 1 fail\n 2 expect() calls\nRan 2 tests across 1 file. [9ms]\n',
		),
	).toThrow('non-green');
});

test('Windows Bun capture retains terminal counts after a verbose prefix', () => {
	expect(WINDOWS_CI_MAX_OUTPUT_BYTES).toBe(1_048_576);
	const summary =
		' 2 pass\n 0 fail\n 2 expect() calls\nRan 2 tests across 1 file. [18ms]\n';
	const stdout = `${'x'.repeat(65_536)}\n${summary}`;
	expect(
		parseBunRowCounts({
			file: 'tests/unit/verbose.test.ts',
			argv: ['bun', 'test', 'tests/unit/verbose.test.ts'],
			stdout,
			stderr: '',
		}),
	).toEqual({ passed: 2, skipped: 0, todo: 0, total: 2, files: 1 });
	expect(() =>
		parseBunRowCounts({
			file: 'tests/unit/verbose.test.ts',
			argv: ['bun', 'test', 'tests/unit/verbose.test.ts'],
			stdout: stdout.slice(0, 65_536),
			stderr: '',
		}),
	).toThrow(/verbose\.test\.ts.*stdout=65536.*stderr=0/);
});

test('Windows container smoke commands and cold gate match their source contracts', () => {
	type Step = { run?: string; env?: Record<string, string> };
	type Workflow = { jobs: Record<string, { steps: Step[] }> };
	const read = (rel: string) =>
		readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
	expect(read('scripts/ci/windows-container/run-suite.ts')).toContain(
		'maxOutputBytes: WINDOWS_CI_MAX_OUTPUT_BYTES',
	);
	const bare = (load(read('.github/workflows/ci.yml')) as Workflow).jobs.smoke
		.steps;
	const windows = (
		load(read('.github/workflows/windows-container-ci.yml')) as Workflow
	).jobs['windows-container'].steps;
	const matchCommand = (line: string) =>
		line.match(
			/node(?:\.exe)? (scripts\/repro-(?:2910-v2(?:-host)?|2670)\.mjs(?: --ci)?)$/,
		)?.[1];
	const commands = (steps: Step[]) =>
		steps
			.flatMap((step) =>
				(step.run ?? '')
					.split('\n')
					.flatMap((line) => matchCommand(line.trim()) ?? []),
			)
			.sort();
	expect(commands(bare)).toHaveLength(3);
	expect(commands(windows)).toEqual(commands(bare));
	const reps = bare.find((step) =>
		step.run?.includes('node scripts/repro-2670.mjs --ci'),
	)?.env?.REPRO_2670_REPS;
	expect(reps).toBe('2');
	expect(
		windows.some((step) =>
			step.run?.includes(
				`-e REPRO_2670_REPS=${reps} swarm-ci-win:local node.exe scripts/repro-2670.mjs --ci`,
			),
		),
	).toBe(true);
	const pins = [
		'Dockerfile.bun',
		'Dockerfile.rust',
		'require-cold-base.ps1',
	].map(
		(file) =>
			read(`scripts/ci/windows-container/${file}`).match(
				/mcr\.microsoft\.com\/windows\/servercore@sha256:[0-9a-f]{64}/,
			)?.[0],
	);
	expect(pins[0]).toBeDefined();
	expect(pins).toEqual([pins[0], pins[0], pins[0]]);
});

test('Windows container workflow pins its cold-base gate and PR-number-keyed cancellation', () => {
	type Workflow = {
		concurrency?: Record<string, string>;
		jobs: Record<string, { steps: Array<{ if?: string; run?: string }> }>;
	};
	const workflow = load(
		readFileSync(
			new URL(
				'../../../.github/workflows/windows-container-ci.yml',
				import.meta.url,
			),
			'utf8',
		),
	) as Workflow;
	expect(workflow.concurrency).toEqual({
		group:
			"${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.ref }}",
		'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
	});
	// The PR group must never be derivable from a branch name: a fork branch
	// named `main` would otherwise collide with (and cancel) push:main runs.
	expect(workflow.concurrency?.group).not.toContain('head_ref');
	expect(workflow.concurrency?.group).not.toContain('ref_name');
	const cold = workflow.jobs['windows-container'].steps.filter((step) =>
		step.run?.includes('require-cold-base.ps1'),
	);
	expect(cold).toHaveLength(1);
	expect(cold[0]?.if).toBe(
		"(github.event_name == 'pull_request' && github.run_attempt == 1) || inputs.cold_cache == true",
	);
});
