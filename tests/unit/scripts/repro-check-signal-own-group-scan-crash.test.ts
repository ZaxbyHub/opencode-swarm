import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	pidAliveBash,
	pidGoneBash,
	survivorsOfRun,
} from '../../helpers/bounded-log';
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

/** A scan of the runner for which the shell test `when` holds ends with `status`. */
function failingGrep(scene: Scene, when: string, status: number) {
	const dir = path.dirname(scene.errFile);
	const log = path.join(dir, 'crashes');
	const file = path.join(dir, 'failing-grep.sh');
	fs.writeFileSync(log, '');
	fs.writeFileSync(
		file,
		[
			'grep() {',
			`	if [ "$1" = -lzxF ] && ${when}; then`,
			'		printf x >> "$GREP_LOG"',
			`		return ${status}`,
			'	fi',
			'	command grep "$@"',
			'}',
			'',
		].join('\n'),
	);
	const env = {
		BASH_ENV: file.replaceAll('\\', '/'),
		GREP_LOG: log.replaceAll('\\', '/'),
		GREP_BAD_PID_FILE: scene.bystanderPidFile.replaceAll('\\', '/'),
	};
	return { env, count: () => fs.readFileSync(log, 'utf8').length };
}

test.skipIf(process.platform !== 'win32')(
	'two crashed scans do not count as an empty process list',
	async () => {
		const scene = newScene();
		try {
			// 129 is the status of the real crash.
			const grep = failingGrep(
				scene,
				'[ "$(wc -c < "$GREP_LOG")" -lt 2 ]',
				129,
			);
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
	'a process that crashes every scan does not hide the others',
	async () => {
		const scene = newScene();
		try {
			const grep = failingGrep(
				scene,
				'[[ " $* " = *" /proc/$(< "$GREP_BAD_PID_FILE")/environ "* ]]',
				129,
			);
			const run = await signalRun(scene, '0', grep.env);
			expect(run.exited, 'the run must stop after TERM').not.toBeNull();
			expect(
				await survivorsOfRun(run.escaped),
				'escaped processes survived because one process crashed every scan',
			).toEqual([]);
			expect(pidAliveBash(run.bystander), 'the bystander must live').toBe(true);
			expect(grep.count(), 'the scans must have crashed').toBeGreaterThan(7);
			expect(fs.readFileSync(scene.errFile, 'utf8')).toContain(MESSAGE);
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
			// 126: the system refuses to start the program.
			const grep = failingGrep(scene, 'true', 126);
			const run = await signalRun(scene, '0', grep.env);
			expect(run.exited, 'the run must stop after TERM').not.toBeNull();
			expect(await pidGoneBash(run.control), 'the control must die').toBe(true);
			expect(fs.readFileSync(scene.errFile, 'utf8')).toContain(MESSAGE);
			expect(grep.count(), 'every scan must have failed').toBe(8);
		} finally {
			await teardown(scene);
		}
	},
	120_000,
);
