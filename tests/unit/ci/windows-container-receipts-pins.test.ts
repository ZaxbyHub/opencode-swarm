/**
 * Pins for scripts/ci/windows-container/suite-receipts.ts arms the sibling
 * windows-container-receipts test leaves unguarded (PR #4180 Stage B mutation
 * pass): inventory validation, shard geometry error identity, the terminal
 * Bun summary guards, and the missing-receipt message cap.
 */
import { describe, expect, test } from 'bun:test';
import {
	parseBunCounts,
	parseBunRowCounts,
	partitionFiles,
	verifyReceipts,
} from '../../../scripts/ci/windows-container/suite-receipts';

const ok = (file: string) => ({
	file,
	status: 'passed',
	exitCode: 0,
	startedAt: '2026-01-01T00:00:00Z',
});

describe('verifyReceipts inventory guards', () => {
	test('an empty expected inventory is rejected even with no receipts', () => {
		expect(() => verifyReceipts([], [])).toThrow(
			'empty or duplicate expected inventory',
		);
	});

	test('a duplicate expected inventory is rejected even when its receipts look complete', () => {
		expect(() =>
			verifyReceipts(['a.test.ts', 'a.test.ts'], [ok('a.test.ts')]),
		).toThrow('empty or duplicate expected inventory');
	});

	test('the missing-receipt message counts all and names at most five', () => {
		const expected = Array.from({ length: 7 }, (_, i) => `f${i}.test.ts`);
		let message = '';
		try {
			verifyReceipts(expected, []);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain('missing 7 test receipts');
		expect(message).toContain('f4.test.ts');
		expect(message).not.toContain('f5.test.ts');
	});
});

describe('partitionFiles shard geometry', () => {
	const files = ['a', 'b', 'c', 'd'];
	test.each([
		['shard zero', 0, 2],
		['negative shard', -1, 2],
		['shard above count', 3, 2],
		['fractional shard', 1.5, 2],
		['fractional count', 1, 1.5],
		['NaN shard', Number.NaN, 2],
		['infinite count', 1, Number.POSITIVE_INFINITY],
	])('%s fails as invalid geometry, not as an empty shard', (_n, shard, count) => {
		expect(() => partitionFiles(files, shard, count)).toThrow(
			'invalid shard geometry',
		);
	});
});

describe('parseBunCounts terminal summary guards', () => {
	const summary = (extra = '') =>
		` 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [3ms]\n${extra}`;

	test('a zero-test run is rejected even when its counts reconcile', () => {
		expect(() =>
			parseBunCounts(' 0 pass\n 0 fail\nRan 0 tests across 1 file. [1ms]\n'),
		).toThrow('inconsistent or non-green');
	});

	test('a zero-file run is rejected even when its counts reconcile', () => {
		expect(() =>
			parseBunCounts(' 1 pass\n 0 fail\nRan 1 test across 0 files. [1ms]\n'),
		).toThrow('inconsistent or non-green');
	});

	test('output after the summary is rejected (the summary must be terminal)', () => {
		expect(parseBunCounts(summary()).total).toBe(1);
		expect(() => parseBunCounts(summary('Segmentation fault\n'))).toThrow(
			'missing terminal Bun test counts',
		);
	});

	test('ANSI-coloured counts are stripped before matching', () => {
		const colored = ` \u001b[32m1 pass\u001b[0m\n 0 fail\nRan 1 test across 1 file. [3ms]\n`;
		expect(parseBunCounts(colored)).toEqual({
			passed: 1,
			skipped: 0,
			todo: 0,
			total: 1,
			files: 1,
		});
	});

	test('CRLF line endings are normalised before matching', () => {
		expect(
			parseBunCounts(
				' 1 pass\r\n 0 fail\r\nRan 1 test across 1 file. [3ms]\r\n',
			).total,
		).toBe(1);
	});
});

describe('parseBunRowCounts stream selection', () => {
	test('reads the summary from stderr when only stderr carries it', () => {
		expect(
			parseBunRowCounts({
				file: 'x.test.ts',
				argv: ['bun', 'test', 'x.test.ts'],
				stdout: 'noise only\n',
				stderr: ' 1 pass\n 0 fail\nRan 1 test across 1 file. [3ms]\n',
			}).total,
		).toBe(1);
	});
});
