import { expect, test } from 'bun:test';
import {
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
