/**
 * Identical-content adoption in the Stage B workspace freshness check.
 *
 * Consumer field incident 2026-12-01 (tasks 3.16.4/3.16.5): the architect's
 * release commit — `git add` of the EXACT uncommitted/untracked files the
 * test_engineer had just verified, committed seconds after the gate's
 * completion — flipped the gate record stale through the in-scope
 * committed-change leg, deterministically burned the ingestion retries, and
 * silently lost the gate receipt (the architect learned of the loss only from
 * check_gate_status missing_gates). The chronologically last gate races the
 * parent's release commit by construction; the reviewer never loses because
 * it settles before the commit exists.
 *
 * Fixed behavior: a commit that ADOPTS the dispatch-time in-scope content
 * byte-for-byte (the blob at the current head hashes to the dispatch-time
 * scoped-dirty identity) is a commit-state transition, not a content change —
 * the verdict survives it. Every unprovable or differing in-scope commit
 * keeps the fail-closed stale verdict, exactly as before.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundDelegationRecord } from '../../../src/background/pending-delegations';
import { compareStageBWorkspace } from '../../../src/background/stage-b-gates';
import {
	type BackgroundWorkspaceSnapshot,
	captureWorkspaceSnapshot,
} from '../../../src/background/workspace-snapshot';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

function git(dir: string, ...args: string[]): void {
	execFileSync('git', ['-C', dir, ...args], {
		stdio: 'ignore',
		timeout: 10_000,
	});
}

function makeProject(): string {
	const dir = canonicalMkdtemp('swarm-adoption-');
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	git(dir, 'init', '-q');
	git(dir, 'config', 'user.email', 'reg@example.com');
	git(dir, 'config', 'user.name', 'Reg');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-qm', 'base');
	return dir;
}

function gateRecord(
	workspace: BackgroundWorkspaceSnapshot,
): BackgroundDelegationRecord {
	return {
		normalizedAgent: 'test_engineer',
		workspace,
	} as unknown as BackgroundDelegationRecord;
}

function snapshot(dir: string, scope: string): BackgroundWorkspaceSnapshot {
	// The production dispatch path (delegation-gate) captures with
	// captureChangedFileHashes: true — the adoption proof depends on it.
	return captureWorkspaceSnapshot(dir, {
		scope,
		captureChangedFileHashes: true,
	});
}

describe('stage-b workspace freshness — identical-content adoption', () => {
	test('a release commit adopting the exact dispatch-dirty content keeps the verdict', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'src-widget.ts'), 'export {}\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			fs.appendFileSync(
				path.join(dir, 'src-widget.ts'),
				'// release candidate\n',
			);
			const dispatch = snapshot(dir, 'src-widget.ts');
			expect(dispatch.changedFiles).toContain('src-widget.ts');
			// The architect's release commit: verbatim adoption, nothing else.
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'release the verified work');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'src-widget.ts'),
				dir,
			);
			expect(check.stale).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('a commit with DIFFERENT in-scope content still rejects the verdict', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'src-widget.ts'), 'export {}\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			fs.appendFileSync(
				path.join(dir, 'src-widget.ts'),
				'// release candidate\n',
			);
			const dispatch = snapshot(dir, 'src-widget.ts');
			fs.appendFileSync(path.join(dir, 'src-widget.ts'), '// foreign edit\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'changed content');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'src-widget.ts'),
				dir,
			);
			expect(check.stale).toBe(true);
			expect(check.reason).toContain('in-scope committed change');
			expect(check.reason).toContain('src-widget.ts');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('a commit changing a dispatch-clean in-scope file still rejects', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'src-widget.ts'), 'export {}\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			const dispatch = snapshot(dir, 'src-widget.ts');
			expect(dispatch.changedFiles).not.toContain('src-widget.ts');
			fs.appendFileSync(path.join(dir, 'src-widget.ts'), '// foreign edit\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'changed a clean file');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'src-widget.ts'),
				dir,
			);
			expect(check.stale).toBe(true);
			expect(check.reason).toContain('in-scope committed change');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('a reverted dispatch-dirty file (no commit) still rejects', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'src-widget.ts'), 'export {}\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			fs.appendFileSync(
				path.join(dir, 'src-widget.ts'),
				'// release candidate\n',
			);
			const dispatch = snapshot(dir, 'src-widget.ts');
			git(dir, 'checkout', '--', 'src-widget.ts');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'src-widget.ts'),
				dir,
			);
			expect(check.stale).toBe(true);
			expect(check.reason).toContain('in-scope dirty set changed');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('an empty untracked in-scope file committed verbatim is adopted', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'empty-note.md'), '');
			const dispatch = snapshot(dir, 'empty-note.md');
			expect(dispatch.changedFiles).toContain('empty-note.md');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'adopt the empty file');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'empty-note.md'),
				dir,
			);
			expect(check.stale).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('a mixed commit (one adopted + one changed) still rejects', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
			fs.writeFileSync(path.join(dir, 'b.ts'), 'export const b = 1;\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			fs.appendFileSync(path.join(dir, 'a.ts'), '// adopted edit\n');
			fs.appendFileSync(path.join(dir, 'b.ts'), '// adopted edit\n');
			const dispatch = snapshot(dir, 'a.ts,b.ts');
			// The commit adopts a.ts verbatim but rewrites b.ts.
			fs.appendFileSync(path.join(dir, 'b.ts'), '// foreign edit\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'mixed release');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'a.ts,b.ts'),
				dir,
			);
			expect(check.stale).toBe(true);
			expect(check.reason).toContain('in-scope committed change');
			expect(check.reason).toContain('b.ts');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});

	test('adoption of a deleted dispatch-dirty file is impossible (fail-closed)', () => {
		const dir = makeProject();
		try {
			fs.writeFileSync(path.join(dir, 'src-widget.ts'), 'export {}\n');
			git(dir, 'add', '-A');
			git(dir, 'commit', '-qm', 'implementation');
			fs.appendFileSync(
				path.join(dir, 'src-widget.ts'),
				'// release candidate\n',
			);
			const dispatch = snapshot(dir, 'src-widget.ts');
			git(dir, 'rm', '-qf', 'src-widget.ts');
			git(dir, 'commit', '-qm', 'deleted the file');
			const check = compareStageBWorkspace(
				gateRecord(dispatch),
				snapshot(dir, 'src-widget.ts'),
				dir,
			);
			expect(check.stale).toBe(true);
			expect(check.reason).toContain('in-scope committed change');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		}
	});
});
