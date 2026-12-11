/**
 * hasGitBoundaryMarker: real-marker validation (clarify-preflight-readiness,
 * PR #4135 review F-2).
 *
 * The predicate narrows the directory secretscan (a nested checkout's
 * subtree is not scanned), so it accepts ONLY a real marker:
 * - a regular `.git` FILE whose first bytes are `gitdir:` (bounded read), or
 * - a `.git` DIRECTORY that directly holds a regular `HEAD` file.
 * Everything else — empty/arbitrary `.git` files, a `.git` directory
 * without HEAD, a symlinked marker, unreadable markers, a pointer that is
 * swapped between lstat and open — returns false (the subtree stays in
 * scope).
 *
 * The project-root boundary policy (`hasExplicitProjectBoundary`, AGENTS.md
 * invariant 4) is deliberately unchanged: it still accepts an empty `.git`
 * file as an explicit local opt-in. That contrast is pinned below.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	hasExplicitProjectBoundary,
	hasGitBoundaryMarker,
} from '../../../src/utils/project-boundary';
import { canCreateFileSymlink } from '../../helpers/file-symlink-capability';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const FILE_SYMLINKS_SUPPORTED = canCreateFileSymlink();
const originals = { ..._internals };

let dir: string;
let externalDir: string;

beforeEach(() => {
	dir = canonicalMkdtemp('git-boundary-marker-');
	externalDir = canonicalMkdtemp('git-boundary-marker-ext-');
});

afterEach(() => {
	Object.assign(_internals, originals);
	removeTreeWithRetry(dir);
	removeTreeWithRetry(externalDir);
});

/** Directory junction on Windows (no privilege), dir symlink on POSIX. */
function tryLinkDirectory(target: string, linkPath: string): boolean {
	try {
		fs.symlinkSync(target, linkPath, 'junction');
		return true;
	} catch {
		return false;
	}
}

function gitPath(): string {
	return path.join(dir, '.git');
}

describe('hasGitBoundaryMarker accepts only real markers', () => {
	test('a gitdir: pointer file (linked worktree / submodule) is real', () => {
		fs.writeFileSync(gitPath(), 'gitdir: /somewhere/.git/worktrees/wt\n');
		expect(hasGitBoundaryMarker(dir)).toBe(true);
	});

	test('a .git directory with a regular HEAD file is real', () => {
		fs.mkdirSync(gitPath());
		fs.writeFileSync(path.join(gitPath(), 'HEAD'), 'ref: refs/heads/main\n');
		expect(hasGitBoundaryMarker(dir)).toBe(true);
	});

	for (const [label, content] of [
		['empty', ''],
		['arbitrary content', 'hello\n'],
		['a leading-space prefix', ' gitdir: x\n'],
		['an uppercase prefix', 'GITDIR: x\n'],
		['a truncated prefix', 'gitdir'],
	] as const) {
		test(`a .git file with ${label} is NOT real`, () => {
			fs.writeFileSync(gitPath(), content);
			expect(hasGitBoundaryMarker(dir)).toBe(false);
		});
	}

	test('a .git directory without HEAD is NOT real', () => {
		fs.mkdirSync(gitPath());
		expect(hasGitBoundaryMarker(dir)).toBe(false);
	});

	test('a .git directory whose HEAD is a directory is NOT real', () => {
		fs.mkdirSync(path.join(gitPath(), 'HEAD'), { recursive: true });
		expect(hasGitBoundaryMarker(dir)).toBe(false);
	});

	test('no marker, or a non-absolute input, is NOT real', () => {
		expect(hasGitBoundaryMarker(dir)).toBe(false);
		expect(hasGitBoundaryMarker('relative/dir')).toBe(false);
		expect(hasGitBoundaryMarker(undefined)).toBe(false);
	});

	test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
		'a symlink to a real pointer file is NOT real',
		() => {
			const target = path.join(dir, 'pointer');
			fs.writeFileSync(target, 'gitdir: /x\n');
			fs.symlinkSync(target, gitPath(), 'file');
			expect(hasGitBoundaryMarker(dir)).toBe(false);
		},
	);
});

describe('hasGitBoundaryMarker rejects linked directory markers and HEAD', () => {
	test('a .git directory junction/symlink to a real git dir is NOT real', () => {
		const realGit = path.join(externalDir, 'real-git');
		fs.mkdirSync(realGit);
		fs.writeFileSync(path.join(realGit, 'HEAD'), 'ref: refs/heads/main\n');
		if (!tryLinkDirectory(realGit, gitPath())) return; // creation unsupported
		expect(hasGitBoundaryMarker(dir)).toBe(false);
	});

	for (const headIsFile of [false, true]) {
		test(`a symlinked HEAD (stubbed lstat seam, isFile=${headIsFile}) is NOT real`, () => {
			fs.mkdirSync(gitPath());
			fs.writeFileSync(path.join(gitPath(), 'HEAD'), 'ref: x\n');
			const realLstat = originals.lstatSync;
			_internals.lstatSync = ((
				target: fs.PathLike,
				options?: fs.StatOptions,
			) => {
				const stat = realLstat(target, options as never) as fs.Stats;
				if (!String(target).endsWith('HEAD')) return stat;
				return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
					isSymbolicLink: () => true,
					isFile: () => headIsFile,
				});
			}) as unknown as typeof fs.lstatSync;

			expect(hasGitBoundaryMarker(dir)).toBe(false);
		});
	}

	test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
		'a real symlinked HEAD is NOT real',
		() => {
			fs.mkdirSync(gitPath());
			const target = path.join(externalDir, 'HEAD');
			fs.writeFileSync(target, 'ref: x\n');
			fs.symlinkSync(target, path.join(gitPath(), 'HEAD'), 'file');
			expect(hasGitBoundaryMarker(dir)).toBe(false);
		},
	);
});

describe('hasGitBoundaryMarker fails closed on probe hazards', () => {
	test('an fstat identity mismatch after open (swapped marker) is NOT real', () => {
		fs.writeFileSync(gitPath(), 'gitdir: /x\n');
		const realFstat = originals.fstatSync;
		// Bigint arithmetic: NTFS inodes exceed 2^53, so `ino + 1` on a number
		// is a no-op on Windows.
		const closed: number[] = [];
		_internals.closeSync = ((fd: number) => {
			closed.push(fd);
			originals.closeSync(fd);
		}) as typeof fs.closeSync;
		_internals.fstatSync = ((fd: number, options?: fs.StatOptions) => {
			const stat = realFstat(fd, { ...options, bigint: true });
			return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
				ino: stat.ino + 1n,
			});
		}) as unknown as typeof fs.fstatSync;

		expect(hasGitBoundaryMarker(dir)).toBe(false);
		expect(closed).toHaveLength(1);
	});

	test('a read error is NOT real and the descriptor is still closed', () => {
		fs.writeFileSync(gitPath(), 'gitdir: /x\n');
		const closed: number[] = [];
		_internals.readSync = (() => {
			throw Object.assign(new Error('EIO'), { code: 'EIO' });
		}) as typeof fs.readSync;
		_internals.closeSync = ((fd: number) => {
			closed.push(fd);
			originals.closeSync(fd);
		}) as typeof fs.closeSync;

		expect(hasGitBoundaryMarker(dir)).toBe(false);
		expect(closed).toHaveLength(1);
	});

	test('an inaccessible HEAD probe is NOT real', () => {
		fs.mkdirSync(gitPath());
		fs.writeFileSync(path.join(gitPath(), 'HEAD'), 'ref: x\n');
		const realLstat = originals.lstatSync;
		_internals.lstatSync = ((target: fs.PathLike) => {
			if (String(target).endsWith('HEAD')) {
				throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			}
			return realLstat(target);
		}) as typeof fs.lstatSync;

		expect(hasGitBoundaryMarker(dir)).toBe(false);
	});
});

describe('project-root boundary policy is unchanged (AGENTS.md invariant 4)', () => {
	test('an empty .git file still declares an explicit project boundary', () => {
		fs.writeFileSync(gitPath(), '');
		expect(hasExplicitProjectBoundary(dir)).toBe(true);
		// ...while it does NOT exclude the subtree from a secret scan.
		expect(hasGitBoundaryMarker(dir)).toBe(false);
	});
});
