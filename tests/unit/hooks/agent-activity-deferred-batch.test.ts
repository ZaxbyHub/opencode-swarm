import { afterEach, expect, test } from 'bun:test';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	_internals,
	createAgentActivityHooks,
} from '../../../src/hooks/agent-activity';
import { _internals as readInternals } from '../../../src/hooks/utils';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const realStat = _internals.stat;
const realRead = readInternals.readCachedTextFile;
let directory: string | undefined;

afterEach(async () => {
	_internals.stat = realStat;
	readInternals.readCachedTextFile = realRead;
	if (directory)
		await rm(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	resetSwarmState();
});

test('events during an in-flight flush produce one coalesced follow-up', async () => {
	resetSwarmState();
	directory = canonicalMkdtemp('activity-deferred-batch-');
	await mkdir(join(directory, '.swarm'));
	const body = '# Context\n\nPreserved body\n';
	const target = join(directory, '.swarm', 'context.md');
	await writeFile(target, body);
	const baseline = await stat(target);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let observations = 0;
	// Keep all post-release work on the microtask queue. Real read failures
	// and filesystem conflict injection remain covered by the frozen C7/C1 checks.
	readInternals.readCachedTextFile = async () => body;
	_internals.stat = (async () => {
		const observation = ++observations;
		if (observation === 1) await gate;
		return {
			isFile: () => true,
			mtimeMs: baseline.mtimeMs,
			ctimeMs: baseline.ctimeMs,
			size: baseline.size + observation,
		} as Awaited<ReturnType<typeof realStat>>;
	}) as typeof realStat;
	const hooks = createAgentActivityHooks({}, directory);
	swarmState.pendingEvents = 19;
	try {
		for (let i = 0; i < 60; i++) {
			const input = {
				tool: 'example',
				sessionID: 'batch-session',
				callID: `batch-${i}`,
			};
			await hooks.toolBefore(input, { args: {} });
			await hooks.toolAfter(input, {});
		}
	} finally {
		release();
		// All reads and stamps above resolve as microtasks, so this boundary
		// deterministically drains the released work without a wall-clock sleep.
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	expect({ observations, pendingEvents: swarmState.pendingEvents }).toEqual({
		observations: 12,
		pendingEvents: 79,
	});
});
