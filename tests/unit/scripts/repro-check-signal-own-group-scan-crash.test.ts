import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pidGoneBash, survivorsOfRun } from '../../helpers/bounded-log';
import {
	cleanupScenes,
	newScene,
	type Scene,
	signalRun,
	teardown,
} from '../../helpers/repro-own-group';

/**
 * Issue 4279: Git Bash `grep` sometimes crashes while it reads /proc. A crashed
 * scan finds nothing, but it is not a proof that nothing is left.
 */

const MESSAGE = 'could not confirm that every process of the check has stopped';

afterEach(() => {
	expect(cleanupScenes()).toEqual({
		fixtures: [],
		descendants: [],
		scenes: [],
		nativeJobs: [],
	});
});

/** The runner's first `crashes` scans end as the real crash does: status 129. */
function crashingGrep(scene: Scene, crashes: number) {
	const dir = path.dirname(scene.errFile);
	const log = path.join(dir, 'crashes');
	const file = path.join(dir, 'crashing-grep.sh');
	fs.writeFileSync(log, '');
	fs.writeFileSync(
		file,
		[
			'grep() {',
			`	if [ "$1" = -lzxF ] && [ "$(wc -c < "$GREP_LOG")" -lt ${crashes} ]; then`,
			'		printf x >> "$GREP_LOG"',
			'		return 129',
			'	fi',
			'	command grep "$@"',
			'}',
			'',
		].join('\n'),
	);
	const env = {
		BASH_ENV: file.replaceAll('\\', '/'),
		GREP_LOG: log.replaceAll('\\', '/'),
	};
	return { env, count: () => fs.readFileSync(log, 'utf8').length };
}

test.skipIf(process.platform !== 'win32')(
	'two crashed scans do not count as an empty process list',
	async () => {
		const scene = newScene();
		try {
			const grep = crashingGrep(scene, 2);
			const run = await signalRun(scene, '0', grep.env);
			expect(run.exited, 'the run must stop after TERM').not.toBeNull();
			expect(
				await survivorsOfRun(run.escaped),
				'escaped processes survived because a crashed scan counted as empty',
			).toEqual([]);
			expect(grep.count(), 'both scans must have crashed').toBe(2);
			expect(fs.readFileSync(scene.errFile, 'utf8')).not.toContain(MESSAGE);
		} finally {
			await teardown(scene);
		}
	},
	120_000,
);

test.skipIf(process.platform !== 'win32')(
	'the runner says so when no scan can finish',
	async () => {
		const scene = newScene();
		try {
			const grep = crashingGrep(scene, 1000);
			const run = await signalRun(scene, '0', grep.env);
			expect(run.exited, 'the run must stop after TERM').not.toBeNull();
			expect(await pidGoneBash(run.control), 'the control must die').toBe(true);
			expect(fs.readFileSync(scene.errFile, 'utf8')).toContain(MESSAGE);
			expect(grep.count(), 'every scan must have crashed').toBe(8);
		} finally {
			await teardown(scene);
		}
	},
	120_000,
);
