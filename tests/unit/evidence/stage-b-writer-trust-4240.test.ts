import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals as authenticatedFileInternals,
	evidenceRecordBinding,
	readAuthenticatedFiles,
	readAuthenticatedRecord,
	writeAuthenticatedFilesSync,
	writeAuthenticatedRecord,
} from '../../../src/evidence/authenticated-file.js';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const cleanups: Array<() => void> = [];
const rel = '.swarm/evidence/legacy/item.json';
const tests = () => {
	const env = createIsolatedTestEnv();
	cleanups.push(env.cleanup);
	const { dir, cleanup } = createSafeTestDir('stage-b-trust-');
	cleanups.push(cleanup);
	return { dir, env };
};

afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

describe('Stage-B authenticated writer trust', () => {
	test('replaces an untrusted member symlink when no head exists', async () => {
		const { dir } = tests();
		const target = path.join(dir, 'outside');
		const member = path.join(dir, ...rel.split('/'));
		fs.mkdirSync(path.dirname(member), { recursive: true });
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, 'keep.txt'), 'safe');
		try {
			fs.symlinkSync(target, member, 'junction');
		} catch {
			return;
		}
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'legacy-test',
			relativePath: rel,
		});

		await writeAuthenticatedRecord(binding, rel, Buffer.from('trusted'));

		expect(fs.lstatSync(member).isFile()).toBe(true);
		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe('trusted');
		expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('safe');
	});

	test('trusted write replaces headless legacy bytes instead of reading them', async () => {
		const { dir } = tests();
		const member = path.join(dir, ...rel.split('/'));
		fs.mkdirSync(path.dirname(member), { recursive: true });
		fs.writeFileSync(member, 'pre-upgrade evidence');
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'legacy-test',
			relativePath: rel,
		});

		await writeAuthenticatedRecord(binding, rel, Buffer.from('fresh record'));

		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe(
			'fresh record',
		);
	});

	test('re-registers a legitimate persisted head after restart and eviction', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'restart-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('persisted'));
		// Clear the bounded in-memory registries to model restart and cache eviction.
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();

		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe('persisted');
		expect(authenticatedFileInternals.committedHeads.size).toBe(1);
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe('persisted');
	});

	test('promotes a registered staged publication after restart (R27)', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'restart-stage-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('before'));
		const member = path.join(dir, ...rel.split('/'));
		const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
		const headFile = fs
			.readdirSync(headDir)
			.map((name) => path.join(headDir, name))
			.find((file) => {
				try {
					return (
						JSON.parse(fs.readFileSync(file, 'utf8')).binding?.recordFamily ===
						'restart-stage-test'
					);
				} catch {
					return false;
				}
			});
		if (!headFile) throw new Error('head missing');
		const oldHead = JSON.parse(fs.readFileSync(headFile, 'utf8')) as {
			counter: number;
			transactionToken: string;
			mac: string;
		};
		const key = Buffer.from(
			fs
				.readFileSync(
					path.join(resolveHiveDataDir(), 'stage-b-evidence-auth.key'),
					'utf8',
				)
				.trim(),
			'hex',
		);
		const token = randomBytes(32).toString('hex');
		const nextBytes = Buffer.from('staged-after-restart');
		const counter = oldHead.counter + 1;
		const mac = createHmac('sha256', key)
			.update(
				JSON.stringify({
					version: 1,
					binding,
					counter,
					transactionToken: token,
					entries: [{ path: rel, bytes: nextBytes.toString('base64') }],
				}),
			)
			.digest('hex');
		const stagedHead = {
			version: 1,
			counter,
			binding,
			transactionToken: token,
			mac,
			token,
			absent: [],
		};
		fs.writeFileSync(`${member}.${token}.stage`, nextBytes);
		fs.writeFileSync(`${headFile}.${token}.stage`, JSON.stringify(stagedHead));
		const log = path.join(
			resolveHiveDataDir(),
			'stage-b-evidence-commit-log',
			`${authenticatedFileInternals.bindingId(binding)}.jsonl`,
		);
		fs.mkdirSync(path.dirname(log), { recursive: true });
		fs.appendFileSync(
			log,
			`${JSON.stringify({ id: authenticatedFileInternals.bindingId(binding), kind: 'pending', token, serialized: JSON.stringify(stagedHead) })}\n`,
		);
		fs.unlinkSync(headFile);
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();

		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe(
			'staged-after-restart',
		);
		expect(fs.existsSync(`${headFile}.${token}.stage`)).toBe(false);
	});

	test('recovers a durable commit logged before head installation (R28)', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'log-first-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('before'));
		const realRename = fs.renameSync;
		const failInstall = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (
				String(from).endsWith('.stage') &&
				String(to).includes('stage-b-evidence-heads')
			)
				throw new Error('simulated head install crash');
			return realRename(from, to);
		}) as typeof fs.renameSync);
		await expect(
			writeAuthenticatedRecord(binding, rel, Buffer.from('after')),
		).rejects.toThrow('simulated head install crash');
		failInstall.mockRestore();
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();
		expect(readAuthenticatedRecord(binding, rel)?.toString()).toBe('after');
	});

	test('does not restore authority from an older logged head after eviction (R30)', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'rollback-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('older'));
		const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
		const headFile = fs
			.readdirSync(headDir)
			.map((name) => path.join(headDir, name))
			.find((file) => {
				try {
					return (
						JSON.parse(fs.readFileSync(file, 'utf8')).binding?.recordFamily ===
						'rollback-test'
					);
				} catch {
					return false;
				}
			});
		if (!headFile) throw new Error('head missing');
		const oldHead = fs.readFileSync(headFile, 'utf8');
		await writeAuthenticatedRecord(binding, rel, Buffer.from('newer'));
		fs.writeFileSync(headFile, oldHead);
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		expect(() => readAuthenticatedRecord(binding, rel)).toThrow(/QUARANTINED/);
	});

	test('recovers synchronous staged present and absent members after restart (R32)', async () => {
		const { dir } = tests();
		const absentRel = '.swarm/evidence/legacy/removed.json';
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'sync-stage-recovery',
			relativePath: rel,
		});
		const realAppend = fs.appendFileSync;
		const interruptAfterRegistration = spyOn(
			fs,
			'appendFileSync',
		).mockImplementation(((
			file: fs.PathOrFileDescriptor,
			data: string | NodeJS.ArrayBufferView,
			...args: unknown[]
		) => {
			if (
				String(file).includes('stage-b-evidence-commit-log') &&
				String(file).endsWith('.jsonl') &&
				String(data).includes('"kind":"commit"')
			) {
				throw new Error('simulated sync publication interruption');
			}
			return (realAppend as (...values: unknown[]) => void)(
				file,
				data,
				...args,
			);
		}) as typeof fs.appendFileSync);
		let interrupted = false;
		try {
			writeAuthenticatedFilesSync(binding, [
				{ path: rel, bytes: Buffer.from('sync-present') },
				{ path: absentRel, bytes: null },
			]);
		} catch (error) {
			interrupted = true;
			expect(String(error)).toContain(
				'simulated sync publication interruption',
			);
		}
		interruptAfterRegistration.mockRestore();
		// The interruption must fire, or the write succeeded and recovery is untested.
		expect(interrupted).toBe(true);
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();

		const recovered = readAuthenticatedFiles(binding, [rel, absentRel]);
		expect(recovered[0]?.bytes?.toString()).toBe('sync-present');
		expect(recovered[1]?.bytes).toBeNull();
	});

	test('newer durable commit supersedes stale cached head in another process (R34)', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'stale-process-cache',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('older'));
		const id = authenticatedFileInternals.bindingId(binding);
		const cachedOlder = authenticatedFileInternals.committedHeads.get(id);
		if (!cachedOlder) throw new Error('older cache entry missing');
		const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
		const headFile = fs
			.readdirSync(headDir)
			.map((name) => path.join(headDir, name))
			.find(
				(file) =>
					JSON.parse(fs.readFileSync(file, 'utf8')).binding?.recordFamily ===
					'stale-process-cache',
			);
		if (!headFile) throw new Error('head missing');
		const olderHead = fs.readFileSync(headFile);
		// Model a second process: it starts without this process's registry and commits.
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		await writeAuthenticatedRecord(binding, rel, Buffer.from('newer'));
		fs.writeFileSync(headFile, olderHead);
		fs.writeFileSync(path.join(dir, ...rel.split('/')), 'older');
		authenticatedFileInternals.committedHeads.set(id, cachedOlder);

		expect(() => readAuthenticatedRecord(binding, rel)).toThrow(/QUARANTINED/);
	});

	test('a failed head install in one binding leaves another committed binding authoritative (two-binding)', async () => {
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
		// Destructive window: B commits while A's rollback rewrites its log; a stale shared-log read-modify-write would drop B's append.
		const realWrite = fs.writeFileSync;
		const interleave = spyOn(fs, 'writeFileSync').mockImplementation(((
			file: fs.PathLike,
			data: string | NodeJS.ArrayBufferView,
			...rest: unknown[]
		) => {
			if (String(file) === logA) {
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
		// Fresh process: clear every in-memory registry, then B must stay authoritative.
		authenticatedFileInternals.committedHeads.clear();
		authenticatedFileInternals.liveWriteTokens.clear();
		authenticatedFileInternals.pendingHeadTokens.clear();
		expect(readAuthenticatedRecord(bindingB, relB)?.toString()).toBe(
			'b-committed',
		);
	});

	test('does not promote an unregistered staged transaction', async () => {
		const { dir } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'staged-forge-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('committed'));
		const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
		const headFile = fs
			.readdirSync(headDir)
			.map((name) => path.join(headDir, name))
			.find((file) => {
				try {
					return (
						JSON.parse(fs.readFileSync(file, 'utf8')).binding?.recordFamily ===
						'staged-forge-test'
					);
				} catch {
					return false;
				}
			});
		if (!headFile) throw new Error('head missing');
		const head = JSON.parse(fs.readFileSync(headFile, 'utf8')) as Record<
			string,
			unknown
		>;
		const token = randomBytes(32).toString('hex');
		const forged = {
			...head,
			counter: Number(head.counter) + 1,
			transactionToken: token,
			token,
		};
		fs.writeFileSync(`${headFile}.${token}.stage`, JSON.stringify(forged));
		fs.unlinkSync(headFile);
		authenticatedFileInternals.pendingHeadTokens.delete(
			authenticatedFileInternals.bindingId(binding),
		);

		expect(() => readAuthenticatedRecord(binding, rel)).toThrow(
			/missing authenticated head/,
		);
		expect(fs.existsSync(headFile)).toBe(false);
		expect(fs.existsSync(`${headFile}.${token}.stage`)).toBe(false);
	});

	test('rejects a directly written forged head without a live writer transaction', async () => {
		const { dir, env } = tests();
		const binding = evidenceRecordBinding(dir, {
			phase: '1',
			recordFamily: 'forge-test',
			relativePath: rel,
		});
		await writeAuthenticatedRecord(binding, rel, Buffer.from('legitimate'));
		const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
		const headFile = fs
			.readdirSync(headDir)
			.map((n) => path.join(headDir, n))
			.find(
				(f) =>
					JSON.parse(fs.readFileSync(f, 'utf8')).binding?.recordFamily ===
					'forge-test',
			);
		if (!headFile) throw new Error('head missing');
		const head = JSON.parse(fs.readFileSync(headFile, 'utf8')) as {
			counter: number;
			binding: unknown;
			transactionToken: string;
		};
		const key = Buffer.from(
			fs
				.readFileSync(
					path.join(resolveHiveDataDir(), 'stage-b-evidence-auth.key'),
					'utf8',
				)
				.trim(),
			'hex',
		);
		const forged = Buffer.from('shell-forged');
		fs.writeFileSync(path.join(dir, ...rel.split('/')), forged);
		const counter = head.counter + 1;
		const token = randomBytes(32).toString('hex');
		const entries = [{ path: rel, bytes: forged.toString('base64') }];
		const mac = createHmac('sha256', key)
			.update(
				JSON.stringify({
					version: 1,
					binding: head.binding,
					counter,
					transactionToken: token,
					entries,
				}),
			)
			.digest('hex');
		fs.writeFileSync(
			headFile,
			JSON.stringify({
				version: 1,
				counter,
				binding: head.binding,
				transactionToken: token,
				mac,
			}),
		);

		expect(() => readAuthenticatedRecord(binding, rel)).toThrow(/QUARANTINED/);
	});
});
