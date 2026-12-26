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

interface Annotation {
	file: string;
	level?: 'notice' | 'error';
	detail?: string;
}

interface Posted {
	file: string;
	signature: string;
	/** The comment body, as a later delivery reads it back. */
	body: string;
}

const asAnnotations = (names: string[]): Annotation[] =>
	names.map((file) => ({ file }));

function plan(
	annotations: Annotation[],
	{ comments = [] as string[], runId = '123', minute = '00' } = {},
) {
	const root = canonicalMkdtemp('flake-limit-');
	roots.push(root);
	const at = (name: string) => path.join(root, name);
	fs.writeFileSync(
		at('comments-1.json'),
		JSON.stringify(
			comments.map((body, n) => ({
				id: n + 1,
				body,
				user: { type: 'Bot', login: 'github-actions[bot]' },
			})),
		),
	);
	const names = [...new Set(annotations.map(({ file }) => file))];
	fs.writeFileSync(at('suggestions.txt'), `${names.join('\n')}\n`);
	fs.writeFileSync(
		at('annotations.txt'),
		annotations
			.map(
				({ file, level = 'error', detail = `FAILED: ${file}` }) =>
					`::${level} file=${file}::${detail}\n`,
			)
			.join(''),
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
				DETECTION_RUN_ID: runId,
				DETECTION_RUN_ATTEMPT: '1',
				DETECTION_RUN_AT: `2026-12-07T10:${minute}:00Z`,
				DETECTION_RUN_URL: `https://github.com/fixture/repo/actions/runs/${runId}`,
			},
		},
	);
	expect(result.stderr.toString()).toBe('');
	expect(result.exitCode).toBe(0);
	const posted: Posted[] = fs
		.readFileSync(at('updates.tsv'), 'utf8')
		.split('\n')
		.filter((row) => row !== '')
		.map((row) => {
			const { body } = JSON.parse(
				fs.readFileSync(at(`${row.split('\t')[1]}.json`), 'utf8'),
			) as { body: string };
			const marker = /swarm-flake-signature-v1 (\S+)/.exec(body)?.[1] ?? '';
			const { path: file, signature } = JSON.parse(
				Buffer.from(marker, 'base64url').toString('utf8'),
			);
			return { file, signature, body };
		});
	return {
		posted,
		files: posted.map(({ file }) => file),
		stdout: result.stdout.toString(),
	};
}

/** The comments after `updates` were written over `comments`. */
function store(comments: Posted[], updates: Posted[]): Posted[] {
	const bySignature = new Map(
		[...comments, ...updates].map((entry) => [entry.signature, entry]),
	);
	return [...bySignature.values()];
}

const bodies = (entries: Posted[]) => entries.map(({ body }) => body);

const files = (count: number) =>
	Array.from(
		{ length: count },
		(_, n) => `tests/unit/f${String(n).padStart(3, '0')}.test.ts`,
	);

describe('flake report limit', () => {
	test('a delivery over the limit posts the first 20 and says how many it left out', () => {
		const run = plan(asAnnotations(files(23)));
		expect(run.files).toEqual(files(20));
		expect(run.stdout).toContain('::warning::');
		expect(run.stdout).toContain('20 of 23');
		expect(run.stdout).toContain('3 left out');
	});

	test('the choice does not depend on the order of the annotations', () => {
		expect(plan(asAnnotations(files(23).reverse())).files).toEqual(files(20));
	});

	test('two signatures of one path are chosen by signature, not by line order', () => {
		const last = 'tests/unit/z.test.ts';
		const annotations: Annotation[] = [
			...asAnnotations(files(19)),
			{ file: last, detail: 'first reason' },
			{ file: last, detail: 'second reason' },
		];
		const chosen = (input: Annotation[]) =>
			plan(input).posted.map(({ signature }) => signature);
		expect(chosen([...annotations].reverse())).toEqual(chosen(annotations));
	});

	test('a delivery at the limit posts all and gives no warning', () => {
		const run = plan(asAnnotations(files(20)));
		expect(run.files).toEqual(files(20));
		expect(run.stdout).toBe('');
	});

	test('a retry-pass is posted before hard failures', () => {
		const flaky = 'tests/unit/zz-flaky.test.ts';
		const run = plan([
			...asAnnotations(files(23)),
			{ file: flaky, level: 'notice', detail: 'Passed on retry 1 (flaky): x' },
		]);
		expect(run.files).toEqual([flaky, ...files(19)]);
	});

	test('a replay of the same run posts the ones left out', () => {
		const first = plan(asAnnotations(files(23)));
		const replay = plan(asAnnotations(files(23)), {
			comments: bodies(first.posted),
		});
		expect(replay.files).toEqual(files(23).slice(20));
		expect(replay.stdout).toBe('');
	});

	test('later runs reach every signature of a recurring set', () => {
		const all = files(45);
		const delivery = asAnnotations(all);
		const first = plan(delivery);
		let comments = store([], first.posted);
		const second = plan(delivery, {
			comments: bodies(comments),
			runId: '124',
			minute: '01',
		});
		expect(second.files).toEqual([...all.slice(20, 40)]);
		comments = store(comments, second.posted);
		const third = plan(delivery, {
			comments: bodies(comments),
			runId: '125',
			minute: '02',
		});
		// Never reported first, then the ones reported longest ago.
		expect(third.files).toEqual([...all.slice(40), ...all.slice(0, 15)]);
		comments = store(comments, third.posted);
		const fourth = plan(delivery, {
			comments: bodies(comments),
			runId: '126',
			minute: '03',
		});
		expect(fourth.files).toEqual([...all.slice(15, 35)]);
	});
});
