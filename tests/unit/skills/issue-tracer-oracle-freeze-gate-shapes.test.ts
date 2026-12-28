import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitOut, initFreezeRepo } from '../../helpers/freeze-gate-repo';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/** Freeze-gate target/premise ranking and fail-closed paths (issue #4208 AC6). */
const GENERATOR = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/generate-checkpoint-artifacts.mjs',
);
const REL = 'tests/unit/skills/gt-shape.test.ts';
const HEADER = "import { expect, test } from 'bun:test';\n";

interface Options {
	table?: string;
	rel?: string;
	blob?: string;
	gitRepo?: boolean;
	base?: string;
	/** A second frozen input of the same check. */
	data?: string;
	/** argv recorded by an already-published manifest for the same row. */
	publishedArgv?: string;
}

function freeze(expectPattern: string, source: string, options: Options = {}) {
	const root = canonicalMkdtemp('oracle-freeze-shape-');
	try {
		const rel = options.rel ?? REL;
		const base =
			options.base ??
			(options.gitRepo === false ? 'b'.repeat(40) : initFreezeRepo(root).base);
		if (options.base) initFreezeRepo(root);
		fs.mkdirSync(path.join(root, path.dirname(REL)), { recursive: true });
		fs.writeFileSync(path.join(root, REL), source);
		const blob =
			options.blob ??
			(options.gitRepo === false
				? 'a'.repeat(40)
				: gitOut(root, ['hash-object', REL]));
		const trace = path.join(root, '.agents', 'issue-traces', 'shape');
		fs.mkdirSync(path.join(trace, 'repro'), { recursive: true });
		const candidate = path.join(root, 'candidate.manifest');
		const row = (seq: number, file: string, id: string, argv: string) =>
			`${seq}\tCHECKPOINT\t${file}\t${id}\t100644\tC1\t${argv}\t${expectPattern}\t${base}\t-`;
		const manifest = (rows: string[]) =>
			`# issue-tracer checkpoint manifest v2 rows=${rows.length}\n${rows.join('\n')}\n`;
		const rows = [row(1, rel, blob, `bun test ./${REL}`)];
		if (options.data !== undefined) {
			const dataRel = 'fixture.txt';
			fs.writeFileSync(path.join(root, dataRel), options.data);
			const dataBlob = gitOut(root, ['hash-object', dataRel]);
			rows.push(row(2, dataRel, dataBlob, `bun test ./${REL}`));
		}
		fs.writeFileSync(candidate, manifest(rows));
		let publishedHash = '';
		if (options.publishedArgv) {
			const published = path.join(trace, 'repro', 'checkpoint.manifest');
			fs.writeFileSync(
				published,
				manifest([row(1, rel, blob, options.publishedArgv)]),
			);
			publishedHash = gitOut(root, ['hash-object', '--no-filters', published]);
		}
		const result = Bun.spawnSync({
			cmd: [
				process.execPath,
				GENERATOR,
				candidate,
				trace,
				'shape',
				'--publish',
				publishedHash,
			],
			cwd: root,
			env: envWithoutGitRedirects(),
			stdin: options.table ? Buffer.from(options.table) : 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 90_000,
		});
		const replay = path.join(trace, 'repro', 'replay-base.sh');
		return {
			exitCode: result.exitCode,
			stderr: result.stderr.toString(),
			replay: fs.existsSync(replay) ? fs.readFileSync(replay, 'utf8') : '',
		};
	} finally {
		safeRmRecursive(root);
	}
}

/** The gate must refuse with status 1; the message alone does not prove that. */
function expectRejected(result: ReturnType<typeof freeze>, message: string) {
	expect(result.exitCode, result.stderr).toBe(1);
	expect(result.stderr).toContain(message);
}

const MULTI_LINE = `${HEADER}
test('GT: shape', () => {
	const observed = 'broken';
	expect(observed).toBe('fixed');
	expect(
		observed,
	)
		.toBe('fixed-and-verified');
});
`;

test('a multi-line target does not hide a premise-satisfiable oracle', () => {
	const rejected = freeze('\\(fail\\) GT', MULTI_LINE);
	expectRejected(rejected, 'satisfied by a premise failure');
	const admitted = freeze('fixed-and-verified', MULTI_LINE);
	expect(admitted.exitCode, admitted.stderr).toBe(0);
}, 180_000);

test('node:assert checks are ranked like expect checks', () => {
	const source = `import { test } from 'bun:test';
import assert from 'node:assert';

test('GT: shape', () => {
	assert.strictEqual('broken', 'fixed');
	assert.strictEqual('broken', 'fixed-and-verified');
});
`;
	const rejected = freeze('\\(fail\\) GT', source);
	expectRejected(rejected, 'satisfied by a premise failure');
}, 90_000);

test("a later test's assertion is not mistaken for the target", () => {
	const source = `${HEADER}
test('GT: target', () => {
	expect('broken').toBe('fixed-and-verified');
});
test('GT: unrelated', () => {
	expect(1 + 1).toBe(2);
});
`;
	const admitted = freeze('fixed-and-verified', source);
	expect(admitted.exitCode, admitted.stderr).toBe(0);
}, 90_000);

test('a test with no recognizable assertion fails closed', () => {
	const source = `${HEADER}
test('GT: shape', () => {
	throw new Error('broken');
});
`;
	expectRejected(
		freeze('broken', source),
		'cannot identify the target assertion',
	);
}, 90_000);

test('a green probe fails closed', () => {
	const source = `${HEADER}
test('GT: shape', () => {
	expect('fixed').toBe('fixed'); // vacuous-ok: fixture green placeholder
});
`;
	expectRejected(freeze('fixed', source), 'produced no failure to compare');
}, 90_000);

test("'-' is not an oracle for a DISCRIMINATING check", () => {
	const table = `AC1\tDISCRIMINATING\tC1\tbun test ./${REL}\t-\n`;
	const result = freeze('-', MULTI_LINE, { table });
	expectRejected(result, '--expect must be a pattern');
}, 90_000);

test('frozen bytes that cannot be read fail closed', () => {
	const result = freeze('fixed-and-verified', MULTI_LINE, {
		blob: 'a'.repeat(40),
	});
	expectRejected(result, 'cannot read the frozen bytes');
}, 90_000);

test('a missing repository root fails closed', () => {
	const result = freeze('fixed-and-verified', MULTI_LINE, { gitRepo: false });
	expectRejected(result, 'no repository root found');
}, 90_000);

test('a manifest path outside the repository is refused', () => {
	const result = freeze('fixed-and-verified', MULTI_LINE, {
		rel: '../outside.test.ts',
	});
	expectRejected(result, 'invalid checkpoint row');
}, 90_000);

test('only NEW-SURFACE base legs run without the frozen copy', () => {
	for (const [classification, copied] of [
		['NEW-SURFACE', false],
		['PRESERVING', true],
	] as const) {
		const table = `AC1\t${classification}\tC1\tbun test ./${REL}\tfixed\n`;
		const result = freeze('fixed', MULTI_LINE, { table });
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.replay.includes('--frozen-copy')).toBe(copied);
	}
}, 120_000);

const premiseThenTarget = (before: string, premise: string) => `${HEADER}
test('GT: shape', () => {
	${before}
	${premise}
	expect('broken').toBe('premise2');
	expect('broken').toBe('fixed-and-verified');
});
`;

test('type arguments and unbalanced-looking literals do not hide a premise', () => {
	for (const source of [
		premiseThenTarget('', "expect('x').toBe<string>('premise1');"),
		premiseThenTarget('const m = `a ${`(`} b`;', ''),
		premiseThenTarget("if ('o') /'/.test('o');", ''),
	]) {
		const result = freeze('Expected: "premise2"', source);
		expectRejected(result, 'satisfied by a premise failure');
	}
}, 180_000);

test.skipIf(process.platform === 'win32')(
	'a signal during the gate publishes nothing and leaves no worktree',
	async () => {
		const root = canonicalMkdtemp('oracle-freeze-signal-');
		try {
			const { base } = initFreezeRepo(root);
			const marker = path.join(root, 'probe-started');
			fs.mkdirSync(path.join(root, path.dirname(REL)), { recursive: true });
			fs.writeFileSync(
				path.join(root, REL),
				`${HEADER}import { writeFileSync } from 'node:fs';
test('GT: slow', async () => {
	writeFileSync(${JSON.stringify(marker)}, 'x');
	await Bun.sleep(3000);
	expect(1).toBe(2);
});
`,
			);
			const blob = gitOut(root, ['hash-object', REL]);
			const trace = path.join(root, '.agents', 'issue-traces', 'shape');
			fs.mkdirSync(path.join(trace, 'repro'), { recursive: true });
			const candidate = path.join(root, 'candidate.manifest');
			fs.writeFileSync(
				candidate,
				'# issue-tracer checkpoint manifest v2 rows=1\n' +
					`1\tCHECKPOINT\t${REL}\t${blob}\t100644\tC1\tbun test\tExpected: 2\t${base}\t-\n`,
			);
			const child = Bun.spawn(
				['node', GENERATOR, candidate, trace, 'shape', '--publish', ''],
				{
					cwd: root,
					env: envWithoutGitRedirects(),
					stdin: 'ignore',
					stdout: 'ignore',
					stderr: 'pipe',
				},
			);
			const deadline = performance.now() + 60_000;
			while (!fs.existsSync(marker) && performance.now() < deadline) {
				await Bun.sleep(50);
			}
			const probeStarted = fs.existsSync(marker);
			child.kill('SIGTERM');
			await child.exited;
			expect(probeStarted, 'the signal must arrive during the probe').toBe(
				true,
			);
			expect(child.exitCode).not.toBe(0);
			expect(
				fs.existsSync(path.join(trace, 'repro', 'checkpoint.manifest')),
			).toBe(false);
			expect(gitOut(root, ['worktree', 'list']).split('\n')).toHaveLength(1);
		} finally {
			safeRmRecursive(root);
		}
	},
	120_000,
);

test('an argv-only change to a frozen row is gated again', () => {
	const gated = freeze('\\(fail\\) GT', MULTI_LINE, {
		publishedArgv: 'bun test ./other.test.ts',
	});
	expectRejected(gated, 'satisfied by a premise failure');
	const skipped = freeze('\\(fail\\) GT', MULTI_LINE, {
		publishedArgv: `bun test ./${REL}`,
	});
	expect(skipped.exitCode, skipped.stderr).toBe(0);
}, 180_000);

test('an unavailable base commit fails closed', () => {
	const result = freeze('fixed-and-verified', MULTI_LINE, {
		base: 'e'.repeat(40),
	});
	expectRejected(result, 'cannot create a base worktree');
}, 90_000);

test('frozen data files are present when the probe runs', () => {
	const source = `${HEADER}import { readFileSync } from 'node:fs';
test('GT: shape', () => {
	const observed = readFileSync('fixture.txt', 'utf8');
	expect(observed).toBe('premise');
	expect(observed).toBe('fixed-and-verified');
});
`;
	const result = freeze('Expected: "premise"', source, { data: 'broken' });
	expectRejected(result, 'satisfied by a premise failure');
}, 90_000);

test('a premise probe that cannot run fails closed', () => {
	const source = `${HEADER}
test('GT: shape', () => {
	let raw: string | undefined;
	expect((raw = '{}')).toBe('premise');
	JSON.parse(raw as string);
	expect('broken').toBe('fixed-and-verified');
});
`;
	expectRejected(freeze('fixed-and-verified', source), 'did not run');
}, 90_000);

test.skipIf(process.platform === 'win32')(
	'a premise probe killed by a signal fails closed',
	() => {
		const source = `${HEADER}
test('GT: shape', () => {
	expect('broken').toBe('premise');
	process.kill(process.pid, 'SIGKILL');
	expect('broken').toBe('fixed-and-verified');
});
`;
		expectRejected(
			freeze('fixed-and-verified', source),
			'cannot run the frozen test',
		);
	},
	90_000,
);
