import { afterEach, expect, test } from 'bun:test';
import { runPastDeadline, stopAllHolders } from '../../helpers/repro-deadline';
import { cleanupScenes } from '../../helpers/repro-own-group';

/** Issue 4349: the deadline stops no process that the check did not start. */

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
	test(`the deadline leaves a process with the same name and folder alive (${route} route)`, async () => {
		const { survivors, stranger } = await runPastDeadline(
			['set-m'],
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
	}, 120_000);
