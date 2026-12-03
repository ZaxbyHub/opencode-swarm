import { afterEach, describe, expect, test } from 'bun:test';
import {
	_internals,
	unlinkSyncWithRetry,
} from '../../../src/utils/atomic-write';

const realUnlink = _internals.unlinkSync;

afterEach(() => {
	_internals.unlinkSync = realUnlink;
});

function errno(code: string): NodeJS.ErrnoException {
	const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

function failFirst(codes: string[]): string[] {
	const calls: string[] = [];
	_internals.unlinkSync = (target: string) => {
		calls.push(target);
		const code = codes.shift();
		if (code) throw errno(code);
	};
	return calls;
}

describe('unlinkSyncWithRetry', () => {
	test('retries transient lock codes until the unlink succeeds', () => {
		const calls = failFirst(['EBUSY', 'EPERM', 'EACCES']);
		unlinkSyncWithRetry('/x/a.md', [0, 0, 0, 0]);
		expect(calls).toHaveLength(4);
	});

	test('rethrows a non-retryable error at once', () => {
		const calls = failFirst(['ENOENT', 'EBUSY']);
		expect(() => unlinkSyncWithRetry('/x/a.md', [0, 0, 0])).toThrow('ENOENT');
		expect(calls).toHaveLength(1);
	});

	test('does not retry EEXIST, which only a rename can hit', () => {
		const calls = failFirst(['EEXIST']);
		expect(() => unlinkSyncWithRetry('/x/a.md', [0, 0])).toThrow('EEXIST');
		expect(calls).toHaveLength(1);
	});

	test('rethrows the last error once the schedule is exhausted', () => {
		const calls = failFirst(['EBUSY', 'EBUSY', 'EPERM']);
		expect(() => unlinkSyncWithRetry('/x/a.md', [0, 0])).toThrow('EPERM');
		expect(calls).toHaveLength(3);
	});
});
