/**
 * Runs scripts/repro-2910-v2.mjs against a stub `dist/`. CI reads only the exit
 * code, so a cleanup() that never settles and a setup() that is always slow,
 * hangs or returns no cleanup function must each end with 1.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileTempRoot } from '../../helpers/file-temp-root';

const SCRIPT = join(import.meta.dir, '../../../scripts/repro-2910-v2.mjs');
const TIMING = join(
	import.meta.dir,
	'../../../scripts/repro-2910-v2-timing.mjs',
);

/**
 * `hangOn` is the 1-based `cleanup()` call that never settles. `onSetup` runs at
 * the start of every `setup()`.
 */
function stubPlugin(hangOn: number, onSetup: string): string {
	return `import { writeFileSync } from 'node:fs';
let calls = 0;
let setups = 0;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
export default {
	id: 'stub',
	server: () => {},
	setup: async (ctx) => {
		++setups;
		${onSetup}
		// Outside the script's isolated home, which its exit handler removes.
		writeFileSync('cache-home-seen', String(process.env.XDG_CACHE_HOME));
		await ctx.agent.transform(() => {});
		await ctx.command.transform(() => {});
		await ctx.tool.transform(() => {});
		await ctx.session.hook('context');
		return () => {
			writeFileSync('cleanup-calls', String(++calls));
			return calls === ${hangOn} ? new Promise(() => {}) : Promise.resolve();
		};
	},
};
`;
}

function runRepro(
	hangOn: number,
	env: Record<string, string> = {},
	onSetup = '',
) {
	const root = fileTempRoot('repro-2910-stub-');
	mkdirSync(join(root, 'scripts'));
	mkdirSync(join(root, 'dist'));
	const script = join(root, 'scripts', 'repro.mjs');
	copyFileSync(SCRIPT, script);
	copyFileSync(TIMING, join(root, 'scripts', 'repro-2910-v2-timing.mjs'));
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'dist', 'index.js'), stubPlugin(hangOn, onSetup));
	const run = spawnSync('node', [script], {
		cwd: root,
		env: { ...process.env, ...env },
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 60_000,
	});
	return { ...run, root };
}

test('repro-2910-v2 does not hand the plugin the XDG_CACHE_HOME of its caller', () => {
	const planted = fileTempRoot('repro-2910-cache-');

	const run = runRepro(0, { XDG_CACHE_HOME: planted });

	const seen = readFileSync(join(run.root, 'cache-home-seen'), 'utf8');
	expect(seen).toContain('opencode-swarm-2910-home-');
}, 90_000);

describe('repro-2910-v2: a cleanup() that never settles', () => {
	test.each([
		['first', 1, 'FAILED: cleanup() rep 1: cleanup() did not resolve'],
		['last', 2, 'FAILED: cleanup() did not resolve within BUDGET_MS'],
	])(
		'of the %s repetition ends with exit 1',
		(_name, hangOn, message) => {
			const run = runRepro(hangOn);

			expect(run.stderr).toContain(message);
			expect(run.stderr).toContain('result=FAIL');
			expect(run.status).toBe(1);
		},
		90_000,
	);
});

describe('repro-2910-v2: a setup() that must fail the check', () => {
	test('slow on every try ends with exit 1 and names every time', () => {
		const run = runRepro(0, {}, 'await delay(600);');

		expect(run.stderr).toContain('TIMING_DEADLINE_MS=400ms');
		expect(run.stderr).toContain('tries=3/3');
		for (const rep of [1, 2, 3]) {
			expect(run.stderr).toContain(`rep${rep}=`);
		}
		expect(run.stderr).toContain('result=FAIL');
		expect(run.status).toBe(1);
	}, 90_000);

	test('that never settles after a good first call ends with exit 1 and no further try', () => {
		const run = runRepro(
			0,
			{},
			'if (setups === 2) await new Promise(() => {});',
		);

		expect(run.stderr).toContain('rep 2 hung past the 10000ms race');
		expect(run.stdout).not.toContain('rep=3');
		expect(run.status).toBe(1);
	}, 90_000);

	// The race timer starts after this block ends, so only the measured time
	// shows the hang.
	test('that blocks the event loop past the hang guard ends with exit 1 and no further try', () => {
		const run = runRepro(
			0,
			{},
			'if (setups === 1) { const end = performance.now() + 10_500; while (performance.now() < end); }',
		);

		expect(run.stderr).toContain(
			'rep 1 took longer than the SETUP_RACE_MS=10000ms hang guard',
		);
		expect(run.stdout).not.toContain('rep=2');
		expect(run.status).toBe(1);
	}, 90_000);

	test('that returns no cleanup function on an earlier try ends with exit 1', () => {
		const run = runRepro(0, {}, 'if (setups === 1) return;');

		expect(run.stderr).toContain(
			'setup() rep 1 did not return a cleanup function',
		);
		expect(run.status).toBe(1);
	}, 90_000);
});

test('repro-2910-v2 passes on the third try and cleans up all three', () => {
	const once = () => runRepro(0, {}, 'if (setups < 3) await delay(600);');
	let run = once();
	// There is no fourth try, so one more run if a momentary stall of the
	// machine made the instant third setup() slow.
	const third = /rep=3 resolved in ([\d.]+) ms/.exec(run.stdout);
	if (Number(third?.[1]) > 400) run = once();

	expect(run.stdout).toContain('tries=3/3');
	for (const rep of [1, 2, 3]) {
		expect(run.stdout).toContain(`rep${rep}=`);
	}
	expect(readFileSync(join(run.root, 'cleanup-calls'), 'utf8')).toBe('3');
	expect(run.status).toBe(0);
}, 90_000);
