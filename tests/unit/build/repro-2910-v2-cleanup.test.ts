/**
 * Runs scripts/repro-2910-v2.mjs against a stub `dist/`. CI reads only the exit
 * code, so a cleanup() that never settles must end with 1.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileTempRoot } from '../../helpers/file-temp-root';

const SCRIPT = join(import.meta.dir, '../../../scripts/repro-2910-v2.mjs');

/** `hangOn` is the 1-based `cleanup()` call that never settles. */
function stubPlugin(hangOn: number): string {
	return `import { writeFileSync } from 'node:fs';
let calls = 0;
export default {
	id: 'stub',
	server: () => {},
	setup: async (ctx) => {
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

function runRepro(hangOn: number, env: Record<string, string> = {}) {
	const root = fileTempRoot('repro-2910-stub-');
	mkdirSync(join(root, 'scripts'));
	mkdirSync(join(root, 'dist'));
	const script = join(root, 'scripts', 'repro.mjs');
	copyFileSync(SCRIPT, script);
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'dist', 'index.js'), stubPlugin(hangOn));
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
