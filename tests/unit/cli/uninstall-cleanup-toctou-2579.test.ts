import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _test_exports, isSafePromptsDir } from '../../../src/cli/index.js';
import { _internals as atomicInternals } from '../../../src/utils/atomic-write.js';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const roots: string[] = [];
// Restore the production seams (rename and unlinkPrompt carry the retry
// wrappers), not raw fs stand-ins, so later tests run the real code.
const originalSeams = { ..._test_exports.cleanupFs };
const originalAtomicUnlink = atomicInternals.unlinkSync;
const originalAtomicRename = atomicInternals.renameSync;

afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
	Object.assign(_test_exports.cleanupFs, originalSeams);
	atomicInternals.unlinkSync = originalAtomicUnlink;
	atomicInternals.renameSync = originalAtomicRename;
});

function makeTarget(): { configDir: string; target: string } {
	const root = canonicalMkdtemp('opencode-swarm-cleanup-toctou-', {
		nativeWindows: true,
	});
	roots.push(root);
	const configDir = path.join(root, 'opencode');
	const target = path.join(configDir, 'opencode-swarm.json');
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(target, '{}\n');
	return { configDir, target };
}

describe('CLI cleanup target revalidation (#2579)', () => {
	test('refuses deletion when the canonical parent becomes a symlink', () => {
		const { configDir, target } = makeTarget();
		const realLstat = _test_exports.cleanupFs.lstatSync;
		let parentChecks = 0;
		_test_exports.cleanupFs.lstatSync = (candidate) => {
			const stat = realLstat(candidate);
			if (candidate === configDir && parentChecks++ > 0) {
				return new Proxy(stat, {
					get(current, property) {
						if (property === 'isSymbolicLink') return () => true;
						return Reflect.get(current, property);
					},
				});
			}
			return stat;
		};

		const result = _test_exports.removeBoundCleanupTarget(
			target,
			configDir,
			'file',
		);

		expect(result.ok).toBe(false);
		expect(result.error).toContain('target or parent changed before deletion');
		expect(fs.existsSync(target)).toBe(true);
	});

	test('refuses deletion when the target identity changes before the syscall', () => {
		const { configDir, target } = makeTarget();
		const realLstat = _test_exports.cleanupFs.lstatSync;
		let targetChecks = 0;
		_test_exports.cleanupFs.lstatSync = (candidate) => {
			const stat = realLstat(candidate);
			if (candidate === target && targetChecks++ > 0) {
				return new Proxy(stat, {
					get(current, property) {
						if (property === 'isFile') return () => false;
						if (property === 'ino') return Number(current.ino) + 1;
						return Reflect.get(current, property);
					},
				});
			}
			return stat;
		};

		const result = _test_exports.removeBoundCleanupTarget(
			target,
			configDir,
			'file',
		);

		expect(result.ok).toBe(false);
		expect(result.error).toContain('target or parent changed before deletion');
		expect(fs.existsSync(target)).toBe(true);
	});
});

test('a before-remove error refuses cleanup and preserves the target', () => {
	const { configDir, target } = makeTarget();
	const result = _test_exports.removeBoundCleanupTarget(
		target,
		configDir,
		'file',
		false,
		() => {
			throw new Error('injected before-remove failure');
		},
	);

	expect(result).toEqual({
		ok: false,
		error: 'injected before-remove failure',
	});
	expect(fs.readFileSync(target, 'utf8')).toBe('{}\n');
});

test('rechecks the target identity after the before-remove callback', () => {
	const { configDir, target } = makeTarget();
	const realLstat = _test_exports.cleanupFs.lstatSync;
	const result = _test_exports.removeBoundCleanupTarget(
		target,
		configDir,
		'file',
		false,
		() => {
			_test_exports.cleanupFs.lstatSync = (candidate) => {
				const stat = realLstat(candidate);
				return candidate === target ? withNewInode(stat) : stat;
			};
		},
	);

	expect(result).toEqual({
		ok: false,
		error: 'target or parent changed during link cleanup',
	});
	expect(fs.readFileSync(target, 'utf8')).toBe('{}\n');
});

function withNewInode(stat: fs.Stats): fs.Stats {
	return new Proxy(stat, {
		get(current, property) {
			// A large Windows inode may round back to itself after adding one.
			if (property === 'ino') return current.ino === 0 ? 1 : 0;
			return Reflect.get(current, property);
		},
	});
}

describe('linked cleanup refusal', () => {
	function makePair() {
		const { configDir: liveRoot } = makeTarget();
		const { configDir: legacyRoot } = makeTarget();
		const alias = path.join(liveRoot, 'opencode-swarm');
		const target = path.join(legacyRoot, 'opencode-swarm');
		const marker = path.join(target, 'coder.md');
		fs.mkdirSync(target);
		fs.writeFileSync(marker, '# keep\n');
		fs.symlinkSync(
			target,
			alias,
			process.platform === 'win32' ? 'junction' : 'dir',
		);
		return { alias, target, marker, liveRoot, legacyRoot };
	}

	for (const changed of ['target', 'alias'] as const) {
		test(`refuses before unlink when the ${changed} identity changes`, () => {
			const pair = makePair();
			const entry = changed === 'target' ? pair.target : pair.alias;
			const realLstat = _test_exports.cleanupFs.lstatSync;
			let entryChecks = 0;
			_test_exports.cleanupFs.lstatSync = (candidate) => {
				const stat = realLstat(candidate);
				return candidate === entry && entryChecks++ > 0
					? withNewInode(stat)
					: stat;
			};

			const result = _test_exports.cleanupLinkedArtifacts(
				{
					label: 'custom prompts',
					target: pair.alias,
					root: pair.liveRoot,
					kind: 'directory',
					guard: isSafePromptsDir,
				},
				{
					label: 'legacy custom prompts',
					target: pair.target,
					root: pair.legacyRoot,
					kind: 'directory',
					guard: isSafePromptsDir,
					requirePlainPromptsDir: true,
				},
			);

			expect(result).toBe('refused');
			expect(entryChecks).toBeGreaterThan(1);
			expect(fs.lstatSync(pair.alias).isSymbolicLink()).toBe(true);
			expect(fs.readFileSync(pair.marker, 'utf8')).toBe('# keep\n');
		});
	}
});

describe('plain-prompts directory delete is never recursive', () => {
	function makePrompts(): { root: string; prompts: string } {
		const root = canonicalMkdtemp('opencode-swarm-cleanup-prompts-');
		roots.push(root);
		const prompts = path.join(root, 'opencode-swarm');
		fs.mkdirSync(prompts);
		fs.writeFileSync(path.join(prompts, 'coder.md'), 'x');
		return { root, prompts };
	}

	test('removes a directory holding only *.md files', () => {
		const { root, prompts } = makePrompts();
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result).toEqual({ ok: true });
		expect(fs.existsSync(prompts)).toBe(false);
	});

	test('an entry that appears after the shape check is kept, not deleted', () => {
		const { root, prompts } = makePrompts();
		// Simulate the race: the entry appears between the caller's shape
		// check and the delete, in the directory being listed.
		const realReaddir = _test_exports.cleanupFs.readdirSync;
		_test_exports.cleanupFs.readdirSync = (target) => {
			fs.mkdirSync(path.join(target, 'src'));
			fs.writeFileSync(path.join(target, 'src', 'work.ts'), 'keep');
			return realReaddir(target);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('not a prompts directory (found src)');
		// Refused before anything was removed, and put back where it was.
		expect(fs.readFileSync(path.join(prompts, 'src', 'work.ts'), 'utf8')).toBe(
			'keep',
		);
		expect(fs.existsSync(path.join(prompts, 'coder.md'))).toBe(true);
	});

	for (const [label, make] of [
		[
			'a non-.md file',
			(p: string) => fs.writeFileSync(path.join(p, 'notes.txt'), 'x'),
		],
		[
			'a directory named *.md',
			(p: string) => fs.mkdirSync(path.join(p, 'dir.md')),
		],
	] as const) {
		test(`${label} refuses the delete`, () => {
			const { root, prompts } = makePrompts();
			make(prompts);
			const result = _test_exports.removeBoundCleanupTarget(
				prompts,
				root,
				'directory',
				true,
			);
			expect(result.ok).toBe(false);
			expect(result.error).toContain('not a prompts directory');
			expect(fs.readdirSync(prompts).length).toBe(2);
		});
	}

	test('an entry added after the listing makes rmdir fail and survives', () => {
		const { root, prompts } = makePrompts();
		const realReaddir = _test_exports.cleanupFs.readdirSync;
		_test_exports.cleanupFs.readdirSync = (target) => {
			const names = realReaddir(target);
			fs.mkdirSync(path.join(target, 'late'));
			fs.writeFileSync(path.join(target, 'late', 'keep.ts'), 'keep');
			return names;
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(path.join(prompts, 'late', 'keep.ts'), 'utf8')).toBe(
			'keep',
		);
	});

	test('a link swapped in after validation is never followed', () => {
		const { root, prompts } = makePrompts();
		const outside = path.join(root, 'outside');
		fs.mkdirSync(outside);
		fs.writeFileSync(path.join(outside, 'victim.md'), 'keep');
		const realRename = _test_exports.cleanupFs.rename;
		let swapped = false;
		_test_exports.cleanupFs.rename = (from, to) => {
			if (!swapped) {
				// The validated directory is replaced by a link to another
				// directory of *.md files just before the delete starts.
				swapped = true;
				realRename(from, path.join(root, 'moved-aside'));
				fs.symlinkSync(outside, from, 'junction');
			}
			realRename(from, to);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('target changed before deletion');
		expect(fs.readFileSync(path.join(outside, 'victim.md'), 'utf8')).toBe(
			'keep',
		);
	});

	test('a real directory swapped in fails the identity check', () => {
		const { root, prompts } = makePrompts();
		const realRename = _test_exports.cleanupFs.rename;
		let swapped = false;
		_test_exports.cleanupFs.rename = (from, to) => {
			if (!swapped) {
				swapped = true;
				realRename(from, path.join(root, 'moved-aside'));
				fs.mkdirSync(from);
				fs.writeFileSync(path.join(from, 'victim.md'), 'keep');
			}
			realRename(from, to);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('target changed before deletion');
		expect(fs.readFileSync(path.join(prompts, 'victim.md'), 'utf8')).toBe(
			'keep',
		);
	});

	test('an error after the rename puts the directory back', () => {
		const { root, prompts } = makePrompts();
		const realLstat = _test_exports.cleanupFs.lstatSync;
		_test_exports.cleanupFs.lstatSync = (candidate) => {
			if (candidate.includes('.uninstall-') && candidate.endsWith('coder.md')) {
				throw Object.assign(new Error('ENOENT: vanished'), { code: 'ENOENT' });
			}
			return realLstat(candidate);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('vanished');
		expect(fs.existsSync(path.join(prompts, 'coder.md'))).toBe(true);
		expect(fs.readdirSync(root)).toEqual(['opencode-swarm']);
	});

	test('an unlink error puts the remaining files back', () => {
		const { root, prompts } = makePrompts();
		fs.writeFileSync(path.join(prompts, 'zz.md'), 'x');
		const realUnlink = _test_exports.cleanupFs.unlinkSync;
		// Fail the SECOND unlink, not a named file: readdir order differs by
		// filesystem (APFS lists zz.md first), so a name-based failure is flaky.
		const removed: string[] = [];
		let kept = '';
		_test_exports.cleanupFs.unlinkPrompt = (target) => {
			if (removed.length === 1) {
				kept = path.basename(target);
				throw new Error('EBUSY: locked');
			}
			realUnlink(target);
			removed.push(path.basename(target));
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('EBUSY');
		expect(result.error).toContain('after removing 1 prompt file(s)');
		expect(fs.readdirSync(prompts)).toEqual([kept]);
		expect(removed).toHaveLength(1);
		expect(removed[0]).not.toBe(kept);
	});

	test('put-back never replaces something at the original name', () => {
		const { root, prompts } = makePrompts();
		fs.mkdirSync(path.join(prompts, 'sub'));
		const realReaddir = _test_exports.cleanupFs.readdirSync;
		_test_exports.cleanupFs.readdirSync = (target) => {
			fs.writeFileSync(prompts, 'precious');
			return realReaddir(target);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('not a prompts directory (found sub)');
		expect(result.error).toContain('left at');
		expect(fs.readFileSync(prompts, 'utf8')).toBe('precious');
	});

	test('a transient unlink lock is retried, not reported', () => {
		const { root, prompts } = makePrompts();
		let locked = 0;
		atomicInternals.unlinkSync = (target) => {
			if (locked === 0) {
				locked += 1;
				const error = new Error('EBUSY: locked') as NodeJS.ErrnoException;
				error.code = 'EBUSY';
				throw error;
			}
			fs.unlinkSync(target);
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result).toEqual({ ok: true });
		expect(locked).toBe(1);
		expect(fs.readdirSync(root)).toEqual([]);
	});

	test('an rmdir failure after every unlink reports the count and where it was left', () => {
		const { root, prompts } = makePrompts();
		fs.writeFileSync(path.join(prompts, 'zz.md'), 'x');
		_test_exports.cleanupFs.rmdirSync = () => {
			fs.writeFileSync(prompts, 'appeared');
			throw new Error('ENOTEMPTY: directory not empty');
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toStartWith(
			'ENOTEMPTY: directory not empty (after removing 2 prompt file(s)); left at ',
		);
		expect(fs.readFileSync(prompts, 'utf8')).toBe('appeared');
	});

	test('put-back is a single rename attempt', () => {
		const { root, prompts } = makePrompts();
		fs.writeFileSync(path.join(prompts, 'notes.txt'), 'x');
		const calls: string[] = [];
		atomicInternals.renameSync = (from, to) => {
			calls.push(to);
			if (calls.length === 1) return fs.renameSync(from, to);
			const error = new Error('EBUSY: locked') as NodeJS.ErrnoException;
			error.code = 'EBUSY';
			throw error;
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('not a prompts directory (found notes.txt)');
		expect(result.error).toContain('left at');
		expect(calls).toEqual([calls[0], prompts]);
	});
});
