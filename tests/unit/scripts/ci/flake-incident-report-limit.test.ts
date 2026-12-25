import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

/*
 * One delivery posts at most 20 reports. A delivery with more signatures used
 * to post none. The plan is made from local files, so no `gh` is involved.
 */

const SCRIPT = path.join(
	import.meta.dir,
	'../../../../scripts/ci/report-flake-incidents.mjs',
);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function plan(files: string[]) {
	const root = canonicalMkdtemp('flake-limit-');
	roots.push(root);
	const at = (name: string) => path.join(root, name);
	fs.writeFileSync(at('comments-1.json'), '[]');
	fs.writeFileSync(at('suggestions.txt'), `${files.join('\n')}\n`);
	fs.writeFileSync(
		at('annotations.txt'),
		files.map((file) => `::error file=${file}::FAILED: ${file}\n`).join(''),
	);
	const result = Bun.spawnSync(
		[
			process.execPath,
			SCRIPT,
			'plan',
			root,
			'fixture/repo',
			at('suggestions.txt'),
			at('annotations.txt'),
			'1',
		],
		{
			cwd: root,
			stdin: 'ignore',
			timeout: 20_000,
			env: {
				...process.env,
				DETECTION_RUN_ID: '123',
				DETECTION_RUN_ATTEMPT: '1',
				DETECTION_RUN_AT: '2026-12-07T10:00:00Z',
				DETECTION_RUN_URL: 'https://github.com/fixture/repo/actions/runs/123',
			},
		},
	);
	expect(result.stderr.toString()).toBe('');
	expect(result.exitCode).toBe(0);
	const posted = fs
		.readFileSync(at('updates.tsv'), 'utf8')
		.trimEnd()
		.split('\n')
		.map((row) => {
			const { body } = JSON.parse(
				fs.readFileSync(at(`${row.split('\t')[1]}.json`), 'utf8'),
			) as { body: string };
			return /flake <code>([^<]+)</.exec(body)?.[1];
		});
	return { posted, stdout: result.stdout.toString() };
}

const files = (count: number) =>
	Array.from(
		{ length: count },
		(_, n) => `tests/unit/f${String(n).padStart(3, '0')}.test.ts`,
	);

describe('flake report limit', () => {
	test('a delivery over the limit posts the first 20 and says how many it left out', () => {
		const run = plan(files(23));
		expect(run.posted).toEqual(files(20));
		expect(run.stdout).toContain('::warning::');
		expect(run.stdout).toContain('20 of 23');
		expect(run.stdout).toContain('3 left out');
	});

	test('the choice does not depend on the order of the annotations', () => {
		expect(plan(files(23).reverse()).posted).toEqual(files(20));
	});

	test('a delivery at the limit posts all and gives no warning', () => {
		const run = plan(files(20));
		expect(run.posted).toEqual(files(20));
		expect(run.stdout).toBe('');
	});
});
