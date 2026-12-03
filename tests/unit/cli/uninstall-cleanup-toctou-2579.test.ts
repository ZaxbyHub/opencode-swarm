import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _test_exports } from '../../../src/cli/index.js';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
	_test_exports.cleanupFs.lstatSync = (target) => fs.lstatSync(target);
	_test_exports.cleanupFs.readdirSync = (target) => fs.readdirSync(target);
});

function makeTarget(): { configDir: string; target: string } {
	const root = canonicalMkdtemp('opencode-swarm-cleanup-toctou-');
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
		const late = path.join(prompts, 'src');
		// Simulate the race: the entry appears between the caller's shape
		// check and the delete.
		const realReaddir = _test_exports.cleanupFs.readdirSync;
		_test_exports.cleanupFs.readdirSync = (target) => {
			if (!fs.existsSync(late)) {
				fs.mkdirSync(late);
				fs.writeFileSync(path.join(late, 'work.ts'), 'keep');
			}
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
		expect(fs.readFileSync(path.join(late, 'work.ts'), 'utf8')).toBe('keep');
		// Refused before anything was removed.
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
		const late = path.join(prompts, 'late', 'keep.ts');
		const realReaddir = _test_exports.cleanupFs.readdirSync;
		_test_exports.cleanupFs.readdirSync = (target) => {
			const names = realReaddir(target);
			fs.mkdirSync(path.dirname(late));
			fs.writeFileSync(late, 'keep');
			return names;
		};
		const result = _test_exports.removeBoundCleanupTarget(
			prompts,
			root,
			'directory',
			true,
		);
		expect(result.ok).toBe(false);
		expect(fs.readFileSync(late, 'utf8')).toBe('keep');
	});
});
