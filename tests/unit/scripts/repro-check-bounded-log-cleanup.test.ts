import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupFixtures, isAlive } from '../../helpers/bounded-log';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Failure-path cleanup of the bounded-log regression fixtures.
 *
 * The property under test: when a test body fails EARLY - before it has
 * finished what it started - the cleanup still runs, the processes it spawned
 * are stopped, and nothing it created is left behind. The scenario runs in a
 * child process, because the induced failure would otherwise fail THIS test
 * before it could observe the outcome.
 */
const HELPER = path.resolve(process.cwd(), 'tests/helpers/bounded-log.ts');

const roots: string[] = [];
afterEach(() => {
	cleanupFixtures();
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

test('an induced early failure still leaves no spawned process behind', async () => {
	const scratch = canonicalMkdtemp('repro-bounded-fail-');
	roots.push(scratch);
	const pidFile = path.join(scratch, 'descendant.pid');
	const scenario = path.join(scratch, 'scenario.ts');
	// The scenario registers the descendant it spawned and then FAILS, exactly
	// as a test body that fails before its own assertions would. Its cleanup
	// is the helper's, the same one the suites use.
	fs.writeFileSync(
		scenario,
		[
			`import { cleanupFixtures, registerDescendant } from ${JSON.stringify(HELPER)};`,
			'import * as fs from "node:fs";',
			`const pidFile = ${JSON.stringify(pidFile)};`,
			'const proc = Bun.spawn(["bash", "-c", "sleep 120"], {',
			'\tstdout: "ignore",',
			'\tstderr: "ignore",',
			'});',
			'fs.writeFileSync(pidFile, String(proc.pid));',
			'registerDescendant(proc.pid);',
			'try {',
			'\tthrow new Error("induced early failure");',
			'} finally {',
			'\tcleanupFixtures();',
			'}',
			'',
		].join('\n'),
	);

	const proc = Bun.spawn(['bun', scenario], {
		cwd: process.cwd(),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const exited = await proc.exited;
	// The scenario failed on purpose...
	expect(exited).not.toBe(0);
	// ...and the process it had spawned is gone anyway, because the cleanup
	// ran in its finally block.
	const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
	expect(Number.isFinite(pid)).toBe(true);
	expect(
		isAlive(pid),
		'an induced failure must not leave a process behind',
	).toBe(false);
}, 120_000);
