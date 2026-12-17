/**
 * Pins for safeRmRecursive's reparse-point sweep arms that the sibling
 * safe-test-dir-reparse-sweep.test.ts cannot reach with real Dirents
 * (PR #4180 Stage B mutation pass):
 *
 *  - the lstat recheck before descending: a platform whose Dirent reports a
 *    link as a plain directory must NOT be traversed. Observed through the
 *    `_internals.readdirWithTypes` seam, which lies about one entry.
 *  - the top-level guard: a target that is itself a link is never swept
 *    (the sweep would otherwise read through it into the link's target).
 *
 * `_internals` is restored in afterEach; fixtures live under os.tmpdir() and
 * are removed with the real helper.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { _internals, safeRmRecursive } from '../../helpers/safe-test-dir';

const realRmSync = _internals.rmSync;
const realReaddir = _internals.readdirWithTypes;
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const created: string[] = [];

afterEach(() => {
	_internals.rmSync = realRmSync;
	_internals.readdirWithTypes = realReaddir;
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

/** Fixture: `outside/inner` is a link to `deep`; the sweep must never read outside. */
function makeOutsideWithInnerLink(): { outside: string; inner: string } {
	const outside = makeTmp('sweep-pin-outside-');
	const deep = makeTmp('sweep-pin-deep-');
	fs.writeFileSync(path.join(deep, 'keep.txt'), 'deep');
	const inner = path.join(outside, 'inner');
	fs.symlinkSync(deep, inner, LINK_TYPE);
	return { outside, inner };
}

function sweepOnly(root: string): void {
	_internals.rmSync = (() => {}) as typeof _internals.rmSync;
	try {
		safeRmRecursive(root);
	} finally {
		_internals.rmSync = realRmSync;
	}
}

describe('safeRmRecursive sweep pins', () => {
	it('does not descend into a link that a Dirent mis-reports as a directory', () => {
		const root = makeTmp('sweep-pin-root-');
		const { outside, inner } = makeOutsideWithInnerLink();
		const link = path.join(root, 'link');
		fs.symlinkSync(outside, link, LINK_TYPE);
		expect(isLink(inner)).toBe(true);

		_internals.readdirWithTypes = (dir: string) => {
			if (path.resolve(dir) !== path.resolve(root)) return realReaddir(dir);
			// Lie: the link entry looks like a plain directory.
			return [
				{
					name: 'link',
					isSymbolicLink: () => false,
					isDirectory: () => true,
					isFile: () => false,
				},
			] as unknown as fs.Dirent[];
		};
		sweepOnly(root);

		// The lstat recheck refused to traverse `link`, so the link inside the
		// outside directory was never reached or removed.
		expect(isLink(inner)).toBe(true);
		expect(
			fs.readFileSync(path.join(outside, 'inner', 'keep.txt'), 'utf8'),
		).toBe('deep');
	});

	it('does not sweep through a target that is itself a link', () => {
		const { outside, inner } = makeOutsideWithInnerLink();
		const rootLink = path.join(makeTmp('sweep-pin-holder-'), 'rootlink');
		fs.symlinkSync(outside, rootLink, LINK_TYPE);

		sweepOnly(rootLink);

		// Nothing behind the top-level link was read or unlinked.
		expect(isLink(inner)).toBe(true);
		expect(fs.existsSync(outside)).toBe(true);
	});
});
