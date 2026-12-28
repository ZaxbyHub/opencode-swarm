/**
 * Pins removeTreeWithRetry: the error for a delete that reports success but
 * leaves the folder names what is left, and a delete that throws is retried.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	canonicalMkdtemp,
	removeTreeWithRetry,
} from '../../helpers/tmpdir';

const real = { ..._internals };
let dir: string;
let deletes: number;

beforeEach(() => {
	dir = canonicalMkdtemp('tmpdir-survivors-');
	deletes = 0;
	_internals.removeTree = () => {
		deletes++;
	};
});

afterEach(() => {
	Object.assign(_internals, real);
	removeTreeWithRetry(dir);
	expect(fs.existsSync(dir)).toBe(false);
});

/** The part of the error after the fixed start of the message. */
function survivors(): string {
	const start = `temp store still present after removal: ${dir} `;
	let message = 'removeTreeWithRetry did not throw';
	try {
		removeTreeWithRetry(dir);
	} catch (error) {
		message = (error as Error).message;
	}
	expect(message).toStartWith(start);
	return message.slice(start.length);
}

test('names the survivors with relative paths, after one delete', () => {
	fs.mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
	fs.writeFileSync(path.join(dir, '.git', 'objects', 'late.lock'), '');
	expect(survivors()).toBe(
		'(entries left: 3; .git/, .git/objects/, .git/objects/late.lock)',
	);
	expect(deletes).toBe(1);
});

test('retries a delete that throws once', () => {
	_internals.removeTree = (target) => {
		if (++deletes === 1) throw new Error('EBUSY');
		real.removeTree(target);
	};
	removeTreeWithRetry(dir);
	expect(deletes).toBe(2);
	expect(fs.existsSync(dir)).toBe(false);
});

test('rethrows the delete error after 4 attempts', () => {
	const failure = new Error('EBUSY');
	_internals.removeTree = () => {
		deletes++;
		throw failure;
	};
	let caught: unknown;
	try {
		removeTreeWithRetry(dir);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBe(failure);
	expect(deletes).toBe(4);
});

test('lists 20 paths and gives the total', () => {
	for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
	const text = survivors();
	expect(text).toStartWith('(entries left: 25; ');
	expect(text.split(', ')).toHaveLength(20);
});

test('stops the walk at the limit', () => {
	let reads = 0;
	_internals.readDir = () => {
		if (++reads > 6_000) throw new Error('the walk has no limit');
		return real.readDir(dir);
	};
	// Each read shows the same folder again, so the walk has no natural end.
	fs.mkdirSync(path.join(dir, 'again'));
	expect(survivors()).toStartWith('(entries left: more than 5000; ');
	expect(reads).toBe(5_001);
});

test('does not follow a link', () => {
	const target = canonicalMkdtemp('tmpdir-survivors-target-');
	const link = path.join(dir, 'link');
	try {
		fs.writeFileSync(path.join(target, 'outside'), '');
		fs.symlinkSync(target, link, 'junction');
		expect(survivors()).toBe('(entries left: 1; link)');
	} finally {
		// lstat, not existsSync: existsSync follows the link. The guard keeps a
		// failed setup from replacing its own error and leaking `target`.
		if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
		real.removeTree(target);
	}
});

test('a folder that vanishes or cannot be read does not replace the error', () => {
	fs.mkdirSync(path.join(dir, 'gone'));
	_internals.readDir = (target) => {
		if (path.resolve(target) !== dir) throw new Error('ENOENT');
		return real.readDir(target);
	};
	expect(survivors()).toBe('(entries left: 1, 1 unreadable; gone/)');
	_internals.readDir = () => {
		throw new Error('EACCES');
	};
	expect(survivors()).toBe('(entries left: 0, 1 unreadable; )');
});

/** A read that returns something other than what `readDir` declares. */
function readReturns(value: unknown): void {
	_internals.readDir = () => value as fs.Dirent[];
}

test('a read that returns no list does not replace the error', () => {
	readReturns(undefined);
	expect(survivors()).toBe('(entries left: 0, 1 unreadable; )');
});

test('lists plain strings returned by a stubbed read', () => {
	readReturns(['a', 'b']);
	expect(survivors()).toBe('(entries left: 2; a, b)');
});

test('an entry that cannot be inspected does not replace the error', () => {
	readReturns([null]);
	expect(survivors()).toBe('(entries left: unknown)');
});
