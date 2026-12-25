import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('native validation binds structured cases to the original bounded report', async () => {
	const root = canonicalMkdtemp('native-validation-');
	try {
		const file = 'tests/unit/native.test.ts';
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ scripts: { test: 'bun test' } }),
		);
		await mkdir(join(root, 'tests/unit'), { recursive: true });
		await mkdir(join(root, 'scripts/ci'), { recursive: true });
		await writeFile(join(root, 'scripts/ci/bun-32056-keepalive.ts'), '');
		await writeFile(
			join(root, file),
			`import {describe, test} from 'bun:test';
			console.error('x'.repeat(80000));
			describe('a', () => test('b', () => {}));
			test('a > b', () => {});
			test('repeat', () => {}); test('repeat', () => {});
			test.skip('skip', () => {}); test.todo('todo');`,
		);
		const report = '.swarm/repository-validation/unit-shard-1-1.json';
		const run = () =>
			Bun.spawnSync(
				[
					process.execPath,
					resolve('scripts/ci/repository-validation.ts'),
					'--native-identities',
					'--surface',
					'unit',
					'--report',
					report,
					'--max-output-bytes',
					'65536',
					'--',
					file,
				],
				{
					cwd: root,
					env: { ...process.env, GITHUB_SHA: undefined, RUNNER_TEMP: root },
				},
			);
		const first = run();
		expect(first.stderr.toString()).toBe('');
		expect(first.exitCode).toBe(0);
		const raw = await readFile(join(root, report), 'utf8');
		expect(JSON.parse(raw).results[0].stderr.length).toBeLessThanOrEqual(65536);
		const { payload, sha256 } = JSON.parse(
			await readFile(
				join(root, 'native-bun/unit-shard-1-1.json.identity'),
				'utf8',
			),
		);
		expect(sha256).toBe(sha(JSON.stringify(payload)));
		expect(payload.reportSha256).toBe(sha(raw));
		expect(payload.owner).toBe(file);
		expect(payload.files).toEqual([file]);
		expect(payload.end).toBe(true);
		expect(payload.lossless).toBe(true);
		expect(payload.counts).toEqual({
			passed: 4,
			skipped: 1,
			todo: 1,
			total: 6,
			files: 1,
		});
		expect(
			payload.rows.map((row: { title: string[] }) => row.title),
		).toContainEqual(['a', 'b']);
		expect(
			payload.rows.map((row: { title: string[] }) => row.title),
		).toContainEqual(['a > b']);
		expect(payload.blockers).toEqual(
			expect.arrayContaining(['duplicate', 'skip', 'todo']),
		);
		// A rerun with a fresh evidence directory still has report history.
		removeTreeWithRetry(join(root, 'native-bun'));
		expect(run().exitCode).toBe(0);
		const rerun = await readFile(
			join(root, 'native-bun/unit-shard-1-1.json.identity'),
			'utf8',
		);
		expect(JSON.parse(rerun).payload.blockers).toContain('retry');
	} finally {
		removeTreeWithRetry(root);
	}
});

test('native security check binds tracked children and flags redacted titles without leaking them', async () => {
	const root = canonicalMkdtemp('native-security-');
	try {
		await mkdir(join(root, 'tests/security'), { recursive: true });
		const file = 'tests/security/a.test.ts';
		const secret = `sk-${'a'.repeat(30)}`;
		await writeFile(
			join(root, file),
			`import { test } from 'bun:test'; test('${secret}', () => {});`,
		);
		for (const args of [
			['init', '-q'],
			['add', file],
		]) {
			expect(Bun.spawnSync(['git', ...args], { cwd: root }).exitCode).toBe(0);
		}
		const cmd = ['bun', 'test', 'tests/security', '--timeout', '120000'];
		const run = (sha?: string) =>
			Bun.spawnSync(
				[
					process.execPath,
					resolve('scripts/ci/native-bun.ts'),
					'security',
					...cmd,
				],
				{
					cwd: root,
					env: { ...process.env, GITHUB_SHA: sha, RUNNER_TEMP: root },
				},
			);
		const wrong = run('a'.repeat(40));
		expect(wrong.stderr.toString()).toContain('Native checkout mismatch');
		expect(wrong.exitCode).not.toBe(0);
		expect(run().exitCode).toBe(0);
		const raw = await readFile(
			join(root, 'native-bun/security-tests.identity'),
			'utf8',
		);
		expect(raw).not.toContain(secret);
		const { payload } = JSON.parse(raw);
		expect(payload.owner).toBe('surface:security/security-tests');
		expect(payload.argv.slice(0, cmd.length)).toEqual(cmd);
		expect(payload.files).toEqual([file]);
		expect(payload.blockers).toEqual(['lossy']);
		expect(payload.lossless).toBe(false);
		await writeFile(
			join(root, file),
			`import { test } from 'bun:test'; test('bad', () => { throw Error() });`,
		);
		expect(run().exitCode).not.toBe(0);
	} finally {
		removeTreeWithRetry(root);
	}
});
