import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals } from '../../../src/session/worktree-link-suggestion.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import { git, gitWorktreeCount, initRepo } from './_worktree-link-helpers.js';

const CAP = 4096;

/** Report one changed `Stats` member for `file`; every other call is real. */
function stubStat(
	file: string,
	field: 'dev' | 'size' | 'isFile',
	value: number | (() => boolean),
) {
	const realStat = fs.statSync;
	const target = fs.realpathSync(file);
	return spyOn(fs, 'statSync').mockImplementation(((
		...args: Parameters<typeof fs.statSync>
	) => {
		const stats = realStat(...args);
		if (stats && String(args[0]) === target) {
			Object.defineProperty(stats, field, { value });
		}
		return stats;
	}) as typeof fs.statSync);
}

describe('worktree count bounds', () => {
	let main: ReturnType<typeof createSafeTestDir>;
	let host: ReturnType<typeof createSafeTestDir>;
	let linked: string;

	beforeEach(() => {
		main = createSafeTestDir('wt-bounds-main-');
		host = createSafeTestDir('wt-bounds-host-');
		initRepo(main.dir);
		linked = path.join(host.dir, 'wt');
		git(main.dir, ['worktree', 'add', '-q', linked]);
	});
	afterEach(() => {
		try {
			main.cleanup();
		} finally {
			host.cleanup();
		}
	});

	/** Rewrite a pointer file, padded with newlines to `bytes`. */
	function pad(file: string, content: string, bytes: number): void {
		// git on Windows hides `.git`, and a hidden file cannot be overwritten.
		fs.rmSync(file);
		fs.writeFileSync(file, content.trimEnd().padEnd(bytes, '\n'));
	}

	function pointerFiles(): string[] {
		const dotGit = path.join(linked, '.git');
		const gitDir = fs.readFileSync(dotGit, 'utf-8').slice(8).trimEnd();
		return [dotGit, path.join(gitDir, 'commondir')];
	}

	test('a pointer file of exactly the cap is read; one byte more is not', () => {
		for (const file of pointerFiles()) {
			const content = fs.readFileSync(file, 'utf-8');
			pad(file, content, CAP);
			expect(_internals.countWorktrees(linked)).toBe(2);
			pad(file, content, CAP + 1);
			expect(_internals.countWorktrees(linked)).toBe(0);
			pad(file, content, content.length);
		}
	});

	// Regression (FB-014): the old code trusted `stat.size`, then read with no
	// limit. procfs files report size 0 and then return megabytes.
	test('the read is capped even when the file reports size 0', () => {
		for (const file of pointerFiles()) {
			const content = fs.readFileSync(file, 'utf-8');
			pad(file, content, CAP + 1);
			const stat = stubStat(file, 'size', 0);
			try {
				expect(_internals.countWorktrees(linked)).toBe(0);
			} finally {
				stat.mockRestore();
			}
			pad(file, content, content.length);
		}
	});

	// Opening a FIFO can block, so the type is checked before the open.
	test('a pointer that is not a regular file is never opened', () => {
		const commonDirFile = pointerFiles()[1];
		const opened: string[] = [];
		const realOpen = fs.openSync;
		const stat = stubStat(commonDirFile, 'isFile', () => false);
		const open = spyOn(fs, 'openSync').mockImplementation(((
			...args: Parameters<typeof fs.openSync>
		) => {
			opened.push(path.basename(String(args[0])));
			return realOpen(...args);
		}) as typeof fs.openSync);
		try {
			expect(_internals.countWorktrees(linked)).toBe(0);
		} finally {
			open.mockRestore();
			stat.mockRestore();
		}
		// `.git` shows that the spy was live; `commondir` was not opened.
		expect(opened).toEqual(['.git']);
	});

	// One `readSync` may return less than was asked for.
	test('an oversized pointer is refused when reads come back short', () => {
		const dotGit = pointerFiles()[0];
		pad(dotGit, fs.readFileSync(dotGit, 'utf-8'), CAP + 1);
		const realRead = fs.readSync;
		const read = spyOn(fs, 'readSync').mockImplementation(((
			fd: number,
			buffer: NodeJS.ArrayBufferView,
			offset: number,
			length: number,
			position: fs.ReadPosition | null,
		) =>
			realRead(
				fd,
				buffer,
				offset,
				Math.min(length, 1024),
				position,
			)) as typeof fs.readSync);
		try {
			expect(_internals.countWorktrees(linked)).toBe(0);
			expect(read.mock.calls.length).toBeGreaterThan(1);
		} finally {
			read.mockRestore();
		}
	});

	test('every pointer file that is opened is closed', () => {
		const opened: number[] = [];
		const closed: number[] = [];
		const realOpen = fs.openSync;
		const realClose = fs.closeSync;
		const open = spyOn(fs, 'openSync').mockImplementation(((
			...args: Parameters<typeof fs.openSync>
		) => {
			const fd = realOpen(...args);
			opened.push(fd);
			return fd;
		}) as typeof fs.openSync);
		const close = spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
			closed.push(fd);
			realClose(fd);
		});
		try {
			expect(_internals.countWorktrees(linked)).toBe(2);
		} finally {
			open.mockRestore();
			close.mockRestore();
		}
		// `.git` and `commondir`. Compared in order: a number can be reused.
		expect(opened).toHaveLength(2);
		expect(closed).toEqual(opened);
	});

	test('a registry entry without a gitdir file is not counted', () => {
		fs.mkdirSync(path.join(main.dir, '.git', 'worktrees', 'empty-entry'));
		expect(gitWorktreeCount(main.dir)).toBe(2);
		expect(_internals.countWorktrees(main.dir)).toBe(2);
	});

	test('the walk reaches 39 levels up and no further', () => {
		const deep = path.join(main.dir, ...Array<string>(39).fill('d'));
		const deeper = path.join(deep, 'd');
		fs.mkdirSync(deeper, { recursive: true });
		expect(_internals.countWorktrees(deep)).toBe(2);
		expect(_internals.countWorktrees(deeper)).toBe(0);
	});

	// Regression (FB-004): the old walk went on into the parent filesystem.
	test('the walk stops at a filesystem boundary', () => {
		const nested = path.join(main.dir, 'a', 'b');
		fs.mkdirSync(nested, { recursive: true });
		expect(_internals.countWorktrees(nested)).toBe(2);

		const boundary = fs.realpathSync(main.dir);
		const stat = stubStat(main.dir, 'dev', -1);
		const exists = spyOn(fs, 'existsSync');
		try {
			expect(_internals.countWorktrees(nested)).toBe(0);
			// The device is checked before any name in that folder is looked up,
			// apart from `a`, the folder the walk came from.
			const inside = [...stat.mock.calls, ...exists.mock.calls]
				.map((call) => String(call[0]))
				.filter((file) => path.dirname(file) === boundary)
				.filter((file) => file !== path.join(boundary, 'a'));
			expect(inside).toEqual([]);
		} finally {
			exists.mockRestore();
			stat.mockRestore();
		}
	});
});
