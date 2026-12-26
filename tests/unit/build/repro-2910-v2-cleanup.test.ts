/**
 * Runs scripts/repro-2910-v2.mjs against a stub `dist/` whose cleanup never
 * settles. CI reads only the exit code, so the script must end with 1.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileTempRoot } from '../../helpers/file-temp-root';

const SCRIPT = join(import.meta.dir, '../../../scripts/repro-2910-v2.mjs');

/** `hangOn` is the 1-based `cleanup()` call that never settles. */
function stubPlugin(hangOn: number): string {
	return `let calls = 0;
export default {
	id: 'stub',
	server: () => {},
	setup: async (ctx) => {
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

function runRepro(hangOn: number) {
	const root = fileTempRoot('repro-2910-stub-');
	mkdirSync(join(root, 'scripts'));
	mkdirSync(join(root, 'dist'));
	const script = join(root, 'scripts', 'repro.mjs');
	copyFileSync(SCRIPT, script);
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'dist', 'index.js'), stubPlugin(hangOn));
	return spawnSync('node', [script], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 60_000,
	});
}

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
