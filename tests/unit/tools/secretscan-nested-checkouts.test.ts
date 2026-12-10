/**
 * Nested independent checkouts (linked git worktrees, submodules, nested
 * repositories) must not contribute candidate files to the selected
 * checkout's secretscan (OpenSpec change: clarify-preflight-readiness,
 * task 2.1 / requirement "Preflight reports the selected checkout's secret
 * matches").
 *
 * Before the fix, a repository containing linked worktrees produced
 * duplicate findings for the same secret in every checkout: scanning the
 * root saw root + worktree copies of the same files and reported them all
 * as if they belonged to the selected checkout.
 *
 * The scope rule: a subdirectory that DIRECTLY contains a REAL `.git` marker
 * — a regular `gitdir:` pointer file (linked worktree / submodule) or a
 * `.git` directory holding a regular `HEAD` — is an independent checkout.
 * This is stricter than the project-root policy of AGENTS.md invariant 4
 * because it narrows a security scan: a symlinked, fake, empty, or
 * inaccessible marker does NOT opt in (see
 * secretscan-nested-checkouts-markers.test.ts). No generic directory-name
 * or comment-prefix exclusion is involved — a similarly named ordinary
 * directory is still scanned.
 *
 * All fixture values are invented fake credentials; the assertions pin
 * redaction (raw values never appear in serialized results).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	runSecretscan,
	type SecretscanErrorResult,
	type SecretscanResult,
} from '../../../src/tools/secretscan';
import { canCreateFileSymlink } from '../../helpers/file-symlink-capability';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const FILE_SYMLINKS_SUPPORTED = canCreateFileSymlink();

// 16 chars: long enough for the api_key SHAPE detector ({16,64}, severity
// high), short enough that the high_entropy detector (value length >= 20)
// can never fire on these values in the test files themselves.
const FAKE_KEY = 'fakekey012345678';
const FAKE_KEY_ALT = 'fakekey876543210';
const FAKE_KEY_REDACTED = 'api_key=fake...5678';
const FAKE_KEY_ALT_REDACTED = 'api_key=fake...3210';

let testDir: string;

beforeEach(() => {
	testDir = canonicalMkdtemp('secretscan-nested-');
});

afterEach(() => {
	removeTreeWithRetry(testDir);
});

function successful(
	result: SecretscanResult | SecretscanErrorResult,
): SecretscanResult {
	if ('error' in result) throw new Error(result.error);
	return result;
}

/**
 * Bounded git helper (AGENTS.md invariant 3): array-form, explicit cwd,
 * ignored stdin, hard timeout, bounded captured output. Global/system git
 * config is isolated so the fixture does not depend on host identity.
 */
function git(cwd: string, args: string[]): void {
	const proc = spawnSync('git', args, {
		cwd,
		stdin: 'ignore',
		timeout: 30_000,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_CONFIG_SYSTEM: '/dev/null',
			GIT_TERMINAL_PROMPT: '0',
		},
	});
	if (proc.error) {
		throw new Error(`git ${args[0]} unavailable: ${proc.error.message}`);
	}
	if (proc.status !== 0) {
		throw new Error(
			`git ${args[0]} failed (${String(proc.status)}): ${proc.stderr?.slice(0, 400) ?? ''}`,
		);
	}
}

/**
 * Real linked-worktree fixture:
 * - root checkout: root-a.txt + root-b.txt (committed, each 1 finding)
 * - wt-one: identical checkout (2 duplicate findings pre-fix)
 * - wt-two: same, but root-b.txt carries a DIFFERENT value (the nested
 *   checkout's findings differ from the selected checkout's)
 */
function buildWorktreeFixture(root: string): { wtOne: string; wtTwo: string } {
	git(root, ['init']);
	fs.writeFileSync(path.join(root, 'root-a.txt'), `api_key = ${FAKE_KEY}\n`);
	fs.writeFileSync(path.join(root, 'root-b.txt'), `api_key = ${FAKE_KEY}\n`);
	git(root, ['add', 'root-a.txt', 'root-b.txt']);
	git(root, [
		'-c',
		'user.name=fixture',
		'-c',
		'user.email=fixture@example.invalid',
		'commit',
		'-m',
		'fixture',
	]);
	const wtOne = path.join(root, 'wt-one');
	const wtTwo = path.join(root, 'wt-two');
	git(root, ['worktree', 'add', wtOne]);
	git(root, ['worktree', 'add', wtTwo]);
	fs.writeFileSync(
		path.join(wtTwo, 'root-b.txt'),
		`api_key = ${FAKE_KEY_ALT}\n`,
	);
	return { wtOne, wtTwo };
}

describe('nested independent checkouts are scoped out of the selected checkout', () => {
	test('root scan excludes linked worktrees and reports them as nested checkouts', async () => {
		buildWorktreeFixture(testDir);

		const result = successful(await runSecretscan(testDir));

		// Pre-fix this was 6: the two worktrees duplicated every root finding.
		expect(result.count).toBe(2);
		expect(result.files_scanned).toBe(2);
		expect([...(result.nested_checkouts ?? [])].sort()).toEqual([
			'wt-one',
			'wt-two',
		]);
		expect(result.message).toContain(
			'2 nested checkout(s) excluded from selected scope',
		);
		for (const finding of result.findings) {
			expect(finding.path).not.toContain('wt-one');
			expect(finding.path).not.toContain('wt-two');
		}
		// Redaction: raw fake values never appear in the serialized result.
		const json = JSON.stringify(result);
		expect(json).not.toContain(FAKE_KEY);
		expect(json).not.toContain(FAKE_KEY_ALT);
		expect(json).toContain(FAKE_KEY_REDACTED);
	});

	test('selecting a nested worktree directly scans that checkout in its own right', async () => {
		const { wtOne } = buildWorktreeFixture(testDir);

		const result = successful(await runSecretscan(wtOne));

		expect(result.count).toBe(2);
		expect(result.files_scanned).toBe(2);
		expect([...(result.nested_checkouts ?? [])].sort()).toEqual([]);
		const json = JSON.stringify(result);
		expect(json).not.toContain(FAKE_KEY);
		expect(json).toContain(FAKE_KEY_REDACTED);
	});

	test('a similarly named ordinary directory without a .git marker is still scanned', async () => {
		buildWorktreeFixture(testDir);
		const ordinary = path.join(testDir, 'worktrees', 'ordinary');
		fs.mkdirSync(ordinary, { recursive: true });
		fs.writeFileSync(
			path.join(ordinary, 'extra.txt'),
			`api_key = ${FAKE_KEY}\n`,
		);

		const result = successful(await runSecretscan(testDir));

		// No generic directory-name exclusion: the ordinary tree is in scope.
		expect(result.count).toBe(3);
		expect(result.findings.some((f) => f.path.includes('extra.txt'))).toBe(
			true,
		);
		expect(result.nested_checkouts ?? []).not.toContain('worktrees');
		expect(result.nested_checkouts ?? []).not.toContain(
			path.join('worktrees', 'ordinary'),
		);
	});

	// Guarded: creating a symlink needs privilege on Windows (EPERM).
	test.skipIf(!FILE_SYMLINKS_SUPPORTED)(
		'a symlinked .git marker does not opt a directory out of the scan',
		async () => {
			const { wtOne } = buildWorktreeFixture(testDir);
			const pseudo = path.join(testDir, 'pseudo');
			fs.mkdirSync(pseudo, { recursive: true });
			fs.writeFileSync(
				path.join(pseudo, 'inner.txt'),
				`api_key = ${FAKE_KEY}\n`,
			);
			// A FILE symlink to a real worktree pointer: the target would pass
			// validation, but a symlinked marker never declares independence.
			fs.symlinkSync(
				path.join(wtOne, '.git'),
				path.join(pseudo, '.git'),
				'file',
			);

			const result = successful(await runSecretscan(testDir));

			// Symlink markers do not declare independence: pseudo/ is scanned.
			expect(result.count).toBe(3);
			expect(result.findings.some((f) => f.path.includes('inner.txt'))).toBe(
				true,
			);
			expect(result.nested_checkouts ?? []).not.toContain('pseudo');
		},
	);

	test('a real nested repository (.git directory with HEAD) is excluded', async () => {
		buildWorktreeFixture(testDir);
		const nestedRepo = path.join(testDir, 'vendor-repo');
		fs.mkdirSync(nestedRepo, { recursive: true });
		git(nestedRepo, ['init']);
		fs.writeFileSync(
			path.join(nestedRepo, 'nested.txt'),
			`api_key = ${FAKE_KEY_ALT}\n`,
		);

		const result = successful(await runSecretscan(testDir));

		expect(result.count).toBe(2);
		expect([...(result.nested_checkouts ?? [])].sort()).toEqual([
			'vendor-repo',
			'wt-one',
			'wt-two',
		]);
		expect(result.nested_checkouts_count).toBe(3);
		expect(result.nested_checkouts_truncated).toBe(false);
		expect(JSON.stringify(result)).not.toContain(FAKE_KEY_ALT_REDACTED);
	});

	test('differing findings across checkouts are never attributed to the selected checkout', async () => {
		const { wtTwo } = buildWorktreeFixture(testDir);

		const rootResult = successful(await runSecretscan(testDir));
		const rootJson = JSON.stringify(rootResult);
		// The nested checkout's differing value must not surface at all —
		// not even redacted — from the selected checkout's report.
		expect(rootJson).not.toContain(FAKE_KEY_ALT);
		expect(rootJson).not.toContain(FAKE_KEY_ALT_REDACTED);

		// Scanning that checkout directly reveals its own (redacted) finding.
		const wtResult = successful(await runSecretscan(wtTwo));
		const wtJson = JSON.stringify(wtResult);
		expect(wtResult.count).toBe(2);
		expect(wtJson).not.toContain(FAKE_KEY_ALT);
		expect(wtJson).toContain(FAKE_KEY_ALT_REDACTED);
	});

	test('a root whose only content is nested checkouts reports zero coverage with the scope disclosure', async () => {
		git(testDir, ['init']);
		fs.writeFileSync(path.join(testDir, 'temp.txt'), 'clean\n');
		git(testDir, ['add', 'temp.txt']);
		git(testDir, [
			'-c',
			'user.name=fixture',
			'-c',
			'user.email=fixture@example.invalid',
			'commit',
			'-m',
			'fixture',
		]);
		const wtOnly = path.join(testDir, 'wt-only');
		git(testDir, ['worktree', 'add', wtOnly]);
		fs.rmSync(path.join(testDir, 'temp.txt'));

		const result = successful(await runSecretscan(testDir));

		// Zero coverage of the selected checkout is reported as zero, not
		// masked by the nested checkout's copies of the files.
		expect(result.files_scanned).toBe(0);
		expect(result.count).toBe(0);
		expect([...(result.nested_checkouts ?? [])].sort()).toEqual(['wt-only']);
		expect(result.message).toContain(
			'1 nested checkout(s) excluded from selected scope',
		);
	});
});
