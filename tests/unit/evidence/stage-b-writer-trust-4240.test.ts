import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	readAuthenticatedRecord,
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
