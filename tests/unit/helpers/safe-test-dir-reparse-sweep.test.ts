/**
 * safeRmRecursive's pre-removal reparse-point sweep (PR #4180 review B-4).
 *
 * The sweep must DESCEND into real subdirectories and remove every nested
 * link (a directory junction on Windows, a directory symlink on POSIX)
 * without following it, and it must leave regular files for the recursive
 * rm. A previous version read `Dirent.isSymbolicLink` / `isDirectory` as
 * properties (always truthy methods), so it unlinked top-level files and
 * never descended.
 *
 * To observe the sweep in isolation, `_internals.rmSync` (the recursive
 * removal that follows the sweep) is swapped for a recorder; it is restored
 * in `finally` and the real fixtures are then removed with the real rm.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _internals, safeRmRecursive } from '../../helpers/safe-test-dir';

const realRmSync = _internals.rmSync;
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const created: string[] = [];

afterEach(() => {
	_internals.rmSync = realRmSync;
	// Remove the fixture roots with the real helper; links were already
	// swept, and the outside target is a plain directory.
	for (const dir of created.splice(0)) {
		if (fs.existsSync(dir)) safeRmRecursive(dir);
	}
});

function makeTmp(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	created.push(dir);
	return dir;
}

function isLink(p: string): boolean {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Runs only the sweep: the recursive rm that follows it is recorded. */
function sweepOnly(root: string): string[] {
	const rmCalls: string[] = [];
	_internals.rmSync = ((target: fs.PathLike) => {
		rmCalls.push(String(target));
	}) as typeof _internals.rmSync;
	try {
		safeRmRecursive(root);
	} finally {
		_internals.rmSync = realRmSync;
	}
	return rmCalls;
}

describe('safeRmRecursive reparse-point sweep', () => {
	it('removes a NESTED link without following it and keeps regular files', () => {
		const root = makeTmp('reparse-sweep-root-');
		const outside = makeTmp('reparse-sweep-target-');
		const targetFile = path.join(outside, 'keep.txt');
		fs.writeFileSync(targetFile, 'target');
		// A link INSIDE the link's target: if the sweep ever followed the
		// nested link, it would reach and unlink this one.
		const deep = makeTmp('reparse-sweep-deep-');
		fs.writeFileSync(path.join(deep, 'deep.txt'), 'deep');
		const targetLink = path.join(outside, 'inner-link');
		fs.symlinkSync(deep, targetLink, LINK_TYPE);

		const topFile = path.join(root, 'top.txt');
		const nestedDir = path.join(root, 'a', 'b');
		const nestedFile = path.join(nestedDir, 'nested.txt');
		const nestedLink = path.join(nestedDir, 'link');
		fs.writeFileSync(topFile, 'top');
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(nestedFile, 'nested');
		fs.symlinkSync(outside, nestedLink, LINK_TYPE);
		expect(isLink(nestedLink)).toBe(true);

		const rmCalls = sweepOnly(root);

		// The nested link is gone, so the recursive rm can never cross it.
		expect(isLink(nestedLink)).toBe(false);
		expect(fs.existsSync(nestedLink)).toBe(false);
		// Regular files at every depth survive the sweep (the rm owns them).
		expect(fs.readFileSync(topFile, 'utf8')).toBe('top');
		expect(fs.readFileSync(nestedFile, 'utf8')).toBe('nested');
		// The link's target was never followed or emptied: its file and the
		// link it holds both survive.
		expect(fs.readFileSync(targetFile, 'utf8')).toBe('target');
		expect(isLink(targetLink)).toBe(true);
		expect(fs.readFileSync(path.join(targetLink, 'deep.txt'), 'utf8')).toBe(
			'deep',
		);
		// The recursive rm still ran on the target root after the sweep.
		expect(rmCalls).toEqual([root]);
	});

	it('removes a top-level link and leaves sibling directories intact', () => {
		const root = makeTmp('reparse-sweep-root-');
		const outside = makeTmp('reparse-sweep-target-');
		fs.writeFileSync(path.join(outside, 'keep.txt'), 'target');
		const topLink = path.join(root, 'link');
		const siblingDir = path.join(root, 'sibling');
		fs.mkdirSync(siblingDir);
		fs.writeFileSync(path.join(siblingDir, 'file.txt'), 'sibling');
		fs.symlinkSync(outside, topLink, LINK_TYPE);

		sweepOnly(root);

		expect(fs.existsSync(topLink)).toBe(false);
		expect(fs.readFileSync(path.join(siblingDir, 'file.txt'), 'utf8')).toBe(
			'sibling',
		);
		expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe(
			'target',
		);
	});

	it('end to end: removes a tree holding a nested link and keeps the target', () => {
		const root = makeTmp('reparse-sweep-root-');
		const outside = makeTmp('reparse-sweep-target-');
		fs.writeFileSync(path.join(outside, 'keep.txt'), 'target');
		const nestedDir = path.join(root, 'x', 'y');
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(path.join(nestedDir, 'f.txt'), 'f');
		fs.symlinkSync(outside, path.join(nestedDir, 'link'), LINK_TYPE);

		safeRmRecursive(root);

		expect(fs.existsSync(root)).toBe(false);
		expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe(
			'target',
		);
	});
});
