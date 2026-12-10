/**
 * Nested-checkout marker validation and disclosure bounds for the
 * directory secretscan (clarify-preflight-readiness, PR #4135 review F-2 and
 * F-5).
 *
 * F-2: the exclusion narrows a security scan, so ONLY a real marker excludes
 * a subtree — a regular `.git` file starting with `gitdir:` or a `.git`
 * directory holding a regular `HEAD`. A planted fake marker (empty `.git`
 * file, arbitrary content, `.git` directory without `HEAD`) must NOT hide
 * the subtree: its files are scanned and it is not listed.
 *
 * F-5: the listed paths are bounded, but the disclosed count is uncapped and
 * a truncation flag says when the list was clipped.
 *
 * Fixture values are invented fake credentials (redaction is asserted).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	runSecretscan,
	type SecretscanErrorResult,
	type SecretscanResult,
} from '../../../src/tools/secretscan';
import { MAX_NESTED_CHECKOUTS } from '../../../src/tools/secretscan-nested-scope';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

// 16 chars: api_key shape detector fires; high_entropy (>= 20) cannot.
const FAKE_KEY = 'fakekey012345678';
const FAKE_KEY_REDACTED = 'api_key=fake...5678';

let testDir: string;
let externalDir: string;

beforeEach(() => {
	testDir = canonicalMkdtemp('secretscan-nested-markers-');
	externalDir = canonicalMkdtemp('secretscan-nested-markers-ext-');
	fs.writeFileSync(path.join(testDir, 'root.txt'), `api_key = ${FAKE_KEY}\n`);
});

afterEach(() => {
	removeTreeWithRetry(testDir);
	removeTreeWithRetry(externalDir);
});

function successful(
	result: SecretscanResult | SecretscanErrorResult,
): SecretscanResult {
	if ('error' in result) throw new Error(result.error);
	return result;
}

/** A subdirectory holding one fake secret, plus the given `.git` marker. */
function subtreeWithMarker(
	name: string,
	marker: { file: string } | { dir: { head: boolean } },
): string {
	const dir = path.join(testDir, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'inner.txt'), `api_key = ${FAKE_KEY}\n`);
	const gitPath = path.join(dir, '.git');
	if ('file' in marker) {
		fs.writeFileSync(gitPath, marker.file);
	} else {
		fs.mkdirSync(gitPath);
		if (marker.dir.head) {
			fs.writeFileSync(path.join(gitPath, 'HEAD'), 'ref: refs/heads/main\n');
		}
	}
	return dir;
}

describe('F-2: fake .git markers do not hide a subtree from the scan', () => {
	for (const [label, marker] of [
		['an empty .git file', { file: '' }],
		['a .git file without a gitdir: pointer', { file: 'not a pointer\n' }],
		['a .git file with a near-miss prefix', { file: ' gitdir: ../x\n' }],
		['a .git directory without HEAD', { dir: { head: false } }],
	] as const) {
		test(`${label} is scanned, not excluded`, async () => {
			subtreeWithMarker('planted', marker);

			const result = successful(await runSecretscan(testDir));

			expect(result.count).toBe(2);
			expect(
				result.findings.some((f) => f.path.split(/[\\/]/).includes('planted')),
			).toBe(true);
			expect(result.nested_checkouts).toEqual([]);
			expect(result.nested_checkouts_count).toBe(0);
			expect(result.nested_checkouts_truncated).toBe(false);
			expect(result.message ?? '').not.toContain('nested checkout');
			const json = JSON.stringify(result);
			expect(json).not.toContain(FAKE_KEY);
			expect(json).toContain(FAKE_KEY_REDACTED);
		});
	}

	test('a .git directory whose HEAD is itself a directory is scanned', async () => {
		const dir = subtreeWithMarker('planted', { dir: { head: false } });
		fs.mkdirSync(path.join(dir, '.git', 'HEAD'));

		const result = successful(await runSecretscan(testDir));

		expect(result.count).toBe(2);
		expect(result.nested_checkouts).toEqual([]);
	});

	test('a .git directory junction/symlink to a real git dir is scanned, not excluded', async () => {
		const realGit = path.join(externalDir, 'real-git');
		fs.mkdirSync(realGit);
		fs.writeFileSync(path.join(realGit, 'HEAD'), 'ref: refs/heads/main\n');
		const dir = path.join(testDir, 'linked');
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, 'inner.txt'), `api_key = ${FAKE_KEY}\n`);
		try {
			fs.symlinkSync(realGit, path.join(dir, '.git'), 'junction');
		} catch {
			return; // junction/dir-symlink creation unsupported on this host
		}

		const result = successful(await runSecretscan(testDir));

		expect(result.count).toBe(2);
		expect(
			result.findings.some((f) => f.path.split(/[\\/]/).includes('linked')),
		).toBe(true);
		expect(result.nested_checkouts).toEqual([]);
		expect(result.nested_checkouts_count).toBe(0);
	});

	for (const [label, marker] of [
		['a gitdir: pointer file', { file: 'gitdir: ../.git/worktrees/x\n' }],
		['a .git directory with HEAD', { dir: { head: true } }],
	] as const) {
		test(`${label} is a real marker: the subtree is excluded and disclosed`, async () => {
			subtreeWithMarker('checkout', marker);

			const result = successful(await runSecretscan(testDir));

			expect(result.count).toBe(1);
			expect(result.nested_checkouts).toEqual(['checkout']);
			expect(result.nested_checkouts_count).toBe(1);
			expect(result.nested_checkouts_truncated).toBe(false);
			expect(result.message).toContain(
				'1 nested checkout(s) excluded from selected scope',
			);
		});
	}
});

describe('F-5: uncapped nested-checkout count with a truncation flag', () => {
	test(`more than ${MAX_NESTED_CHECKOUTS} checkouts: real count, bounded list, truncated`, async () => {
		const total = MAX_NESTED_CHECKOUTS + 2;
		for (let i = 0; i < total; i++) {
			subtreeWithMarker(`co-${String(i).padStart(2, '0')}`, {
				file: 'gitdir: ../.git/worktrees/co\n',
			});
		}

		const result = successful(await runSecretscan(testDir));

		expect(result.count).toBe(1);
		expect(result.nested_checkouts_count).toBe(total);
		expect(result.nested_checkouts?.length).toBe(MAX_NESTED_CHECKOUTS);
		expect(result.nested_checkouts_truncated).toBe(true);
		// The message reports the REAL count, never the clamped list length.
		expect(result.message).toContain(
			`${total} nested checkout(s) excluded from selected scope`,
		);
		expect(result.message).not.toContain(
			`${MAX_NESTED_CHECKOUTS} nested checkout(s)`,
		);
	});

	test(`exactly ${MAX_NESTED_CHECKOUTS} checkouts: not truncated`, async () => {
		for (let i = 0; i < MAX_NESTED_CHECKOUTS; i++) {
			subtreeWithMarker(`co-${String(i).padStart(2, '0')}`, {
				dir: { head: true },
			});
		}

		const result = successful(await runSecretscan(testDir));

		expect(result.nested_checkouts_count).toBe(MAX_NESTED_CHECKOUTS);
		expect(result.nested_checkouts?.length).toBe(MAX_NESTED_CHECKOUTS);
		expect(result.nested_checkouts_truncated).toBe(false);
	});
});
