/**
 * Runs scripts/repro-2910-v2.mjs against a stub `dist/`. CI reads only the exit
 * code, so a cleanup() that never settles, a setup() that is always slow and a
 * setup() that hangs must each end with 1.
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

/** By default only the first `setup()` is slower than the 400 ms limit. */
const SLOW_ONCE = 'if (setups === 1) await delay(600);';

/**
 * `hangOn` is the 1-based `cleanup()` call that never settles. `setupDelay` runs
 * at the start of every `setup()`. With SLOW_ONCE the script makes a second
 * try, so there is an earlier cleanup and a last one.
 */
function stubPlugin(hangOn: number, setupDelay: string): string {
	return `import { writeFileSync } from 'node:fs';
let calls = 0;
let setups = 0;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
export default {
	id: 'stub',
	server: () => {},
	setup: async (ctx) => {
		++setups;
		${setupDelay}
		// Outside the script's isolated home, which its exit handler removes.
		writeFileSync('cache-home-seen', String(process.env.XDG_CACHE_HOME));
		await ctx.agent.transform(() => {});
		await ctx.command.transform(() => {});
		await ctx.tool.transform(() => {});
		await ctx.session.hook('context');
		return () =>
			++calls === ${hangOn} ? new Promise(() => {}) : Promise.resolve();
	},
};
`;
}

function runRepro(
	hangOn: number,
	env: Record<string, string> = {},
	setupDelay = SLOW_ONCE,
) {
	const root = fileTempRoot('repro-2910-stub-');
	mkdirSync(join(root, 'scripts'));
	mkdirSync(join(root, 'dist'));
	const script = join(root, 'scripts', 'repro.mjs');
	copyFileSync(SCRIPT, script);
	copyFileSync(TIMING, join(root, 'scripts', 'repro-2910-v2-timing.mjs'));
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'dist', 'index.js'), stubPlugin(hangOn, setupDelay));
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
		expect(run.stderr).toContain('tries=5/5');
		for (const rep of [1, 2, 3, 4, 5]) {
			expect(run.stderr).toContain(`rep${rep}=`);
		}
		expect(run.stderr).toContain('result=FAIL');
		expect(run.status).toBe(1);
	}, 90_000);

	test('that never settles ends with exit 1 without a second try', () => {
		const run = runRepro(0, {}, 'await new Promise(() => {});');

		expect(run.stderr).toContain('rep 1 hung past the 10000ms race');
		expect(run.stderr).not.toContain('rep=2');
		expect(run.stdout).not.toContain('rep=2');
		expect(run.status).toBe(1);
	}, 90_000);
});
