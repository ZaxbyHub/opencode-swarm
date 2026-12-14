import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { WINDOWS_CI_MAX_OUTPUT_BYTES } from '../../../scripts/ci/windows-container/run-suite';
import {
	parseBunCounts,
	partitionFiles,
	verifyReceipts,
} from '../../../scripts/ci/windows-container/suite-receipts';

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
});

test('Windows CI capture budget retains the Bun footer after verbose output', () => {
	// config-doctor printed more than 370 kB on the pinned Bun CLI.
	const stdout =
		'x'.repeat(400 * 1024) +
		'\n 1536 pass\n 0 fail\nRan 1536 tests across 1 file. [1.34s]\n';
	expect(
		parseBunCounts(stdout.slice(0, WINDOWS_CI_MAX_OUTPUT_BYTES)).total,
	).toBe(1536);
	expect(() => parseBunCounts(stdout.slice(0, 65_536))).toThrow('missing');
});

test('Windows container smoke commands and cold gate match their source contracts', () => {
	type Step = { run?: string; env?: Record<string, string> };
	type Workflow = { jobs: Record<string, { steps: Step[] }> };
	const read = (rel: string) =>
		readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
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
