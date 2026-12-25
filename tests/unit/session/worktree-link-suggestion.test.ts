import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	invalidateKnowledgeStoreDirCache,
	type LinkPointer,
	writeLinkPointer,
} from '../../../src/hooks/knowledge-link.js';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../src/services/warning-buffer.js';
import { _internals } from '../../../src/session/worktree-link-suggestion.js';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

function git(cwd: string, args: string[]): void {
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			execFileSync('git', args, {
				cwd,
				stdio: 'ignore',
				timeout: 30_000,
			});
			return;
		} catch (error) {
			lastError = error;
			const code =
				typeof error === 'object' && error !== null && 'code' in error
					? String((error as { code?: unknown }).code)
					: '';
			if (!['ETIMEDOUT', 'EBUSY', 'EPERM'].includes(code)) break;
		}
	}
	throw lastError;
}

function initRepo(dir: string): void {
	git(dir, ['init', '-q']);
	fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
	git(dir, ['add', '.']);
	git(dir, [
		'-c',
		'user.email=t@t.t',
		'-c',
		'user.name=t',
		'commit',
		'-q',
		'-m',
		'init',
	]);
}

/** Count that git itself reports, so the in-process count is checked against it. */
function gitWorktreeCount(cwd: string): number {
	const stdout = execFileSync('git', ['worktree', 'list', '--porcelain'], {
		cwd,
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'ignore'],
		timeout: 30_000,
	});
	return stdout.split('\n').filter((line) => line.startsWith('worktree '))
		.length;
}

describe('worktree-link-suggestion', () => {
	beforeEach(() => {
		_internals.resetSuggested();
		invalidateKnowledgeStoreDirCache();
		// Epic #1752 PR3: the worktree-link advisory now routes through
		// advisoryWarn (buffered for /swarm diagnose) instead of raw
		// console.warn. Clear the module-level deferred-warning buffer between
		// tests (AGENTS.md Invariant 7 — no cross-test pollution in the shared
		// bun test-runner process).
		clearDeferredWarnings();
	});
	afterEach(() => {
		_internals.resetSuggested();
		invalidateKnowledgeStoreDirCache();
		clearDeferredWarnings();
	});

	test('countWorktrees returns 0 for a non-git directory (fail-open)', () => {
		const { dir, cleanup } = createSafeTestDir('wt-suggest-nongit-');
		try {
			expect(_internals.countWorktrees(dir)).toBe(0);
		} finally {
			cleanup();
		}
	});

	test('does not suggest for a single-worktree repo', () => {
		const { dir, cleanup } = createSafeTestDir('wt-suggest-single-');
		try {
			initRepo(dir);

			expect(_internals.countWorktrees(dir)).toBe(1);
			const warn = spyOn(console, 'warn').mockImplementation(() => {});
			_internals.maybeSuggestWorktreeLink(dir, 'sess-single');
			expect(warn).not.toHaveBeenCalled();
			// Single-worktree repo: no advisory buffered.
			expect(getDeferredWarnings()).toHaveLength(0);
			warn.mockRestore();
		} finally {
			cleanup();
		}
	});

	test('suggests once for a multi-worktree, unlinked repo; dedups per session; silent once linked', async () => {
		const main = createSafeTestDir('wt-suggest-main-');
		const wtHost = createSafeTestDir('wt-suggest-host-');
		try {
			initRepo(main.dir);

			const wtPath = path.join(wtHost.dir, 'wt2');
			git(main.dir, ['worktree', 'add', '-q', wtPath]);

			expect(_internals.countWorktrees(main.dir)).toBe(2);

			// Unlinked + 2 worktrees → suggestion fires once.
			const warn = spyOn(console, 'warn').mockImplementation(() => {});
			_internals.maybeSuggestWorktreeLink(main.dir, 'sess-multi');
			// Epic #1752 PR3: the advisory now routes through advisoryWarn
			// (buffered), NOT raw console.warn. Prove no raw stderr is emitted.
			expect(warn).not.toHaveBeenCalled();
			expect(getDeferredWarnings().some((m) => m.includes('/swarm link'))).toBe(
				true,
			);

			// Same session again → deduped (no second warning). The source's
			// _suggestedSessions.has() check returns early before advisoryWarn,
			// so the buffer still holds exactly one /swarm link entry.
			_internals.maybeSuggestWorktreeLink(main.dir, 'sess-multi');
			expect(warn).not.toHaveBeenCalled();
			expect(
				getDeferredWarnings().filter((m) => m.includes('/swarm link')).length,
			).toBe(1);
			warn.mockRestore();

			// Once linked, a fresh session does not suggest.
			_internals.resetSuggested();
			clearDeferredWarnings();
			const pointer: LinkPointer = {
				version: 1,
				linkId: 'linked-proj',
				createdAt: new Date().toISOString(),
				source: 'manual',
			};
			await writeLinkPointer(main.dir, pointer);
			const warn2 = spyOn(console, 'warn').mockImplementation(() => {});
			_internals.maybeSuggestWorktreeLink(main.dir, 'sess-after-link');
			expect(warn2).not.toHaveBeenCalled();
			expect(getDeferredWarnings()).toHaveLength(0);
			warn2.mockRestore();

			// Clean up the linked worktree to avoid leaking git worktree registrations.
			try {
				git(main.dir, ['worktree', 'remove', '--force', wtPath]);
			} catch {
				/* best-effort */
			}
		} finally {
			main.cleanup();
			wtHost.cleanup();
		}
	});

	// Regression (#4223): session start ran `git -C <dir> worktree list` in the
	// background with nothing awaiting it. Windows cannot delete a folder that is
	// a live process's working directory, so fixture teardown failed with EBUSY.
	// A subprocess can never report back within a microtask flush.
	test('session start delivers the suggestion within one microtask', async () => {
		const main = createSafeTestDir('wt-suggest-start-');
		const wtHost = createSafeTestDir('wt-suggest-start-host-');
		try {
			initRepo(main.dir);
			git(main.dir, ['worktree', 'add', '-q', path.join(wtHost.dir, 'wt2')]);

			ensureAgentSession('sess-start', 'architect', main.dir);
			await Promise.resolve();

			expect(
				getDeferredWarnings().filter((m) => m.includes('/swarm link')),
			).toHaveLength(1);
		} finally {
			await Promise.allSettled([...swarmState.pendingRehydrations]);
			resetSwarmState();
			main.cleanup();
			wtHost.cleanup();
		}
	});

	test('counts a bare repo nested in another repo as its own repo', () => {
		const outer = createSafeTestDir('wt-count-bare-');
		const wtHost = createSafeTestDir('wt-count-bare-host-');
		try {
			initRepo(outer.dir);
			git(outer.dir, ['worktree', 'add', '-q', path.join(wtHost.dir, 'a')]);
			git(outer.dir, ['worktree', 'add', '-q', path.join(wtHost.dir, 'b')]);
			const bare = path.join(outer.dir, 'nested.git');
			git(outer.dir, ['clone', '-q', '--bare', outer.dir, bare]);

			for (const dir of [bare, path.join(bare, 'refs')]) {
				expect(gitWorktreeCount(dir)).toBe(1);
				expect(_internals.countWorktrees(dir)).toBe(1);
			}

			const linked = path.join(wtHost.dir, 'c');
			git(bare, ['worktree', 'add', '-q', '-b', 'linked', linked]);
			for (const dir of [bare, linked]) {
				expect(gitWorktreeCount(dir)).toBe(2);
				expect(_internals.countWorktrees(dir)).toBe(2);
			}
			// The outer repo's own count, also from inside its `.git` folder.
			for (const dir of [outer.dir, path.join(outer.dir, '.git')]) {
				expect(gitWorktreeCount(dir)).toBe(3);
				expect(_internals.countWorktrees(dir)).toBe(3);
			}
		} finally {
			outer.cleanup();
			wtHost.cleanup();
		}
	});

	test('counts the same worktrees as git from every kind of checkout', () => {
		const main = createSafeTestDir('wt-count-main-');
		const wtHost = createSafeTestDir('wt-count-host-');
		try {
			initRepo(main.dir);
			const linked = path.join(wtHost.dir, 'linked');
			const removed = path.join(wtHost.dir, 'removed');
			git(main.dir, ['worktree', 'add', '-q', linked]);
			git(main.dir, ['worktree', 'add', '-q', removed]);
			// Deleted without `git worktree prune`: git still lists the stale entry.
			fs.rmSync(removed, { recursive: true, force: true });
			const nested = path.join(linked, 'a', 'b');
			fs.mkdirSync(nested, { recursive: true });

			for (const dir of [main.dir, linked, nested]) {
				expect(gitWorktreeCount(dir)).toBe(3);
				expect(_internals.countWorktrees(dir)).toBe(3);
			}
		} finally {
			main.cleanup();
			wtHost.cleanup();
		}
	});

	test('counts a submodule on its own, not with its parent repo', () => {
		const parent = createSafeTestDir('wt-count-parent-');
		const source = createSafeTestDir('wt-count-source-');
		const wtHost = createSafeTestDir('wt-count-sub-host-');
		try {
			initRepo(source.dir);
			initRepo(parent.dir);
			git(parent.dir, ['worktree', 'add', '-q', path.join(wtHost.dir, 'wt')]);
			git(parent.dir, [
				'-c',
				'protocol.file.allow=always',
				'submodule',
				'add',
				'-q',
				source.dir,
				'sub',
			]);

			const sub = path.join(parent.dir, 'sub');
			expect(gitWorktreeCount(sub)).toBe(1);
			expect(_internals.countWorktrees(sub)).toBe(1);
			expect(_internals.countWorktrees(parent.dir)).toBe(2);
		} finally {
			parent.cleanup();
			source.cleanup();
			wtHost.cleanup();
		}
	});

	test('counts from the real folder behind a link', () => {
		const main = createSafeTestDir('wt-count-real-');
		const host = createSafeTestDir('wt-count-link-');
		try {
			initRepo(main.dir);
			git(main.dir, ['worktree', 'add', '-q', path.join(host.dir, 'wt')]);
			const nested = path.join(main.dir, 'a');
			fs.mkdirSync(nested);
			const link = path.join(host.dir, 'link');
			fs.symlinkSync(nested, link, 'junction');

			expect(gitWorktreeCount(link)).toBe(2);
			expect(_internals.countWorktrees(link)).toBe(2);
		} finally {
			main.cleanup();
			host.cleanup();
		}
	});

	// Bun on Windows panics on a path this long, and no try/catch can stop that.
	test('an oversized .git pointer counts as no repo', () => {
		const { dir, cleanup } = createSafeTestDir('wt-count-oversized-');
		try {
			const pointer = `gitdir: ${'a'.repeat(60_000)}\n`;
			fs.writeFileSync(path.join(dir, '.git'), pointer);
			expect(_internals.countWorktrees(dir)).toBe(0);
		} finally {
			cleanup();
		}
	});

	// A dead network share can block an fs call for about 20 seconds.
	test.skipIf(process.platform !== 'win32')(
		'a pointer to another network share is not followed',
		() => {
			const { dir, cleanup } = createSafeTestDir('wt-count-share-');
			const share = '//swarm-test.invalid/share';
			const touched: string[] = [];
			const refuse = (target: fs.PathLike): never => {
				touched.push(String(target));
				throw new Error('network access');
			};
			const local = path.join(dir, 'git-dir');
			fs.mkdirSync(local);
			fs.writeFileSync(path.join(local, 'commondir'), `${share}/repo/.git\n`);
			const realExists = fs.existsSync;
			const exists = spyOn(fs, 'existsSync').mockImplementation((target) =>
				String(target).includes('swarm-test.invalid')
					? refuse(target)
					: realExists(target),
			);
			try {
				for (const target of [`${share}/repo/.git/worktrees/wt`, local]) {
					fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${target}\n`);
					expect(_internals.countWorktrees(dir)).toBe(0);
				}
				expect(touched).toEqual([]);
			} finally {
				exists.mockRestore();
				cleanup();
			}
		},
	);

	// Windows reports the letter case of a share from its last use, not the pointer.
	test.skipIf(process.platform !== 'win32')(
		'a pointer within the same share is followed in any letter case',
		() => {
			const from = '\\\\HOST\\d$\\wt';
			expect(_internals.resolvePointer(from, '//host/D$/repo/.git')).toBe(
				'\\\\host\\D$\\repo\\.git',
			);
			expect(() =>
				_internals.resolvePointer(from, '//host/other/repo/.git'),
			).toThrow('another network share');
		},
	);

	test('a broken .git pointer counts as no repo; an empty .git folder is skipped', () => {
		const { dir, cleanup } = createSafeTestDir('wt-count-broken-');
		try {
			initRepo(dir);
			const broken = path.join(dir, 'broken');
			fs.mkdirSync(broken);
			fs.writeFileSync(path.join(broken, '.git'), 'gitdir: ../missing\n');
			expect(_internals.countWorktrees(broken)).toBe(0);
			fs.writeFileSync(path.join(broken, '.git'), 'not a pointer\n');
			expect(_internals.countWorktrees(broken)).toBe(0);

			const empty = path.join(dir, 'empty');
			fs.mkdirSync(path.join(empty, '.git'), { recursive: true });
			expect(gitWorktreeCount(empty)).toBe(1);
			expect(_internals.countWorktrees(empty)).toBe(1);
		} finally {
			cleanup();
		}
	});
});
