import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals as authenticatedFileInternals,
	evidenceRecordBinding,
	readAuthenticatedRecord,
	writeAuthenticatedFilesSync,
	writeAuthenticatedRecord,
} from '../../../src/evidence/authenticated-file.js';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const cleanups: Array<() => void> = [];
const tests = () => {
	const env = createIsolatedTestEnv();
	cleanups.push(env.cleanup);
	const { dir, cleanup } = createSafeTestDir('stage-b-two-binding-');
	cleanups.push(cleanup);
	return { dir, env };
};

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

describe('Stage-B two-binding commit-log isolation', () => {
	test('a failed head install in one binding leaves another committed binding authoritative', async () => {
		const { dir } = tests();
		const relA = '.swarm/evidence/legacy/a.json';
		const relB = '.swarm/evidence/legacy/b.json';
		const bindingA = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'two-binding-a',
			relativePath: relA,
		});
		const bindingB = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'two-binding-b',
			relativePath: relB,
		});
		const logA = path.join(
			resolveHiveDataDir(),
			'stage-b-evidence-commit-log',
			`${authenticatedFileInternals.bindingId(bindingA)}.jsonl`,
		);
		// Binding A's head installation fails at the commit-point rename.
		const realRename = fs.renameSync;
		const failA = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (
				String(to).includes('stage-b-evidence-heads') &&
				String(from).includes('.stage') &&
				JSON.parse(fs.readFileSync(String(from), 'utf8')).binding
					?.recordFamily === 'two-binding-a'
			)
				throw new Error('simulated A head install failure');
			return realRename(from, to);
		}) as typeof fs.renameSync);
		// Destructive window: the first commit-log write during A's rollback commits
		// B. The hook is path-independent (matches the per-binding log AND the former
		// shared log), so a stale shared-log read-modify-write drops B's append.
		let interleaved = false;
		const realWrite = fs.writeFileSync;
		const interleave = spyOn(fs, 'writeFileSync').mockImplementation(((
			file: fs.PathLike,
			data: string | NodeJS.ArrayBufferView,
			...rest: unknown[]
		) => {
			if (
				!interleaved &&
				String(file).includes('stage-b-evidence-commit-log')
			) {
				interleaved = true;
				writeAuthenticatedFilesSync(bindingB, [
					{ path: relB, bytes: Buffer.from('b-committed') },
				]);
			}
			return (realWrite as (...v: unknown[]) => unknown)(file, data, ...rest);
		}) as typeof fs.writeFileSync);
		let aError: unknown = null;
		try {
			await writeAuthenticatedRecord(bindingA, relA, Buffer.from('a-never'));
		} catch (error) {
			aError = error;
		}
		interleave.mockRestore();
		failA.mockRestore();
		expect(aError).toBeInstanceOf(Error);
		// The interleaving must have fired and B must have committed in the window.
		expect(interleaved).toBe(true);
		// A's failed install rolled its dangling commit out of A's log.
		const logAHasCommit = fs.existsSync(logA)
			? fs
					.readFileSync(logA, 'utf8')
					.split('\n')
					.some((line) => {
						try {
							return (JSON.parse(line) as { kind?: string }).kind === 'commit';
						} catch {
							return false;
						}
					})
			: false;
		expect(logAHasCommit).toBe(false);
		// Fresh process: clear every in-memory registry; B must stay authoritative.
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();
		expect(readAuthenticatedRecord(bindingB, relB)?.toString()).toBe(
			'b-committed',
		);
	});
});
