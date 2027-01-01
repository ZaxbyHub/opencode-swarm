import { afterEach, expect, test } from 'bun:test';
import { runPastDeadline, stopAllHolders } from '../../helpers/repro-deadline';
import { cleanupScenes } from '../../helpers/repro-own-group';

/** Issue 4349: a timed-out check leaves no process of its own behind (linux). */

afterEach(() => {
	expect(stopAllHolders()).toEqual([]);
	expect(cleanupScenes()).toEqual({
		fixtures: [],
		descendants: [],
		scenes: [],
		nativeJobs: [],
	});
});

for (const [route, forceFallback] of [
	['timeout', '0'],
	['fallback', '1'],
] as const)
	test.skipIf(process.platform !== 'linux')(
		`the deadline stops a set -m job, a nested timeout and a setsid child (${route} route)`,
		async () => {
			const { survivors, stranger } = await runPastDeadline(
				['set-m', 'timeout', 'setsid'],
				forceFallback,
			);
			expect(
				stranger,
				`${route} route: a process that the check did not start was stopped`,
			).not.toEqual([]);
			expect(
				survivors,
				`${route} route: processes of the check survived the deadline`,
			).toEqual([]);
		},
		120_000,
	);
