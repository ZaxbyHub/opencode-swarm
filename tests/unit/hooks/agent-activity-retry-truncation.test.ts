import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	_flushForTesting,
	_internals,
} from '../../../src/hooks/agent-activity';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const realStat = _internals.stat;
let directory: string | undefined;

afterEach(async () => {
	_internals.stat = realStat;
	if (directory) {
		await rm(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
		directory = undefined;
	}
	resetSwarmState();
});

describe('agent-activity — regression: truncation between retry attempts publishes over a host edit (#4212 F1)', () => {
	test('a nonempty observation in an earlier attempt blocks publishing once a later attempt sees only an empty file', async () => {
		// Prior buggy behavior (c43fd2c5): truncation guards compared only stamps
		// taken inside one attempt. Attempt 0 saw nonempty -> longer nonempty,
		// retried, and the host truncated before attempt 1's sync baseline.
		// Attempt 1 then saw size 0 at every stamp, so it wrote the activity
		// section into the truncated file and cleared pendingEvents.
		// Only _internals.stat is replaced; statSync, reads and the atomic
		// writer stay real. A file empty at every observation (stable empty)
		// is covered by the frozen C7 check, not here.
		resetSwarmState();
		directory = canonicalMkdtemp('activity-retry-truncation-');
		await mkdir(join(directory, '.swarm'));
		const target = join(directory, '.swarm', 'context.md');
		await writeFile(target, '# Context\n\nA host edit is starting.\n');
		swarmState.pendingEvents = 3;
		let observations = 0;
		let injected = false;
		_internals.stat = (async (path: string) => {
			if (++observations !== 2) return realStat(path);
			writeFileSync(
				target,
				'# Context\n\nA host edit is starting.\n\nThe host appended a longer body.\n',
			);
			const longer = await realStat(path);
			writeFileSync(target, '');
			injected = true;
			return longer;
		}) as typeof realStat;

		await _flushForTesting(directory);

		expect({
			injected,
			body: await readFile(target, 'utf8'),
			pendingEvents: swarmState.pendingEvents,
		}).toEqual({ injected: true, body: '', pendingEvents: 3 });
	});
});
