import { afterEach, expect, test } from 'bun:test';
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
	}
	resetSwarmState();
});

test('a truncation observed at the async comparison skips the entire flush', async () => {
	resetSwarmState();
	directory = canonicalMkdtemp('activity-async-truncation-');
	await mkdir(join(directory, '.swarm'));
	const target = join(directory, '.swarm', 'context.md');
	await writeFile(target, '# Context\n\nA host edit is starting.\n');
	swarmState.pendingEvents = 3;
	let observations = 0;
	_internals.stat = (async (path: string) => {
		if (++observations === 2) await writeFile(target, '');
		return realStat(path);
	}) as typeof realStat;

	await _flushForTesting(directory);

	expect({
		observations,
		body: await readFile(target, 'utf8'),
		pendingEvents: swarmState.pendingEvents,
	}).toEqual({ observations: 2, body: '', pendingEvents: 3 });
});
