import { afterEach, expect, test } from 'bun:test';
import {
	pidAliveBash,
	pidGoneBash,
	survivorsOfRun,
} from '../../helpers/bounded-log';
import {
	cleanupScenes,
	newScene,
	signalRun,
	teardown,
} from '../../helpers/repro-own-group';

/** Issue 4279, watchdog fallback route. The fixture is in the helper. */

afterEach(() => {
	expect(cleanupScenes()).toEqual({
		fixtures: [],
		descendants: [],
		scenes: [],
		nativeJobs: [],
	});
});

test.skipIf(process.platform !== 'win32')(
	'a signal stops processes that left the group (watchdog fallback route)',
	async () => {
		const scene = newScene();
		try {
			const run = await signalRun(scene, '1');
			expect(run.exited, 'the run must stop after TERM').not.toBeNull();
			expect(await pidGoneBash(run.control), 'the control must die').toBe(true);
			expect(pidAliveBash(run.bystander), 'the bystander must live').toBe(true);
			expect(
				await survivorsOfRun(run.escaped),
				"fallback route: processes outside the check's process group survived the signal",
			).toEqual([]);
		} finally {
			await teardown(scene);
		}
	},
	120_000,
);
