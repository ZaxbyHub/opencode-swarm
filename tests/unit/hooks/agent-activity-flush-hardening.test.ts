/** Regression coverage for concurrent context.md edits (issue #4212). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	_flushForTesting,
	_internals as activityInternals,
	createAgentActivityHooks,
} from '../../../src/hooks/agent-activity';
import { skillPropagationGateBefore } from '../../../src/hooks/skill-propagation-gate';
import { resetSwarmState, swarmState } from '../../../src/state';
import { _internals as atomicInternals } from '../../../src/utils/atomic-write';
import { withFrozenClockAsync } from '../../helpers/test-clock';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const realStat = activityInternals.stat;
const realStatSync = activityInternals.statSync;
const realFsync = atomicInternals.fsyncSync;

async function recordResult(
	hooks: ReturnType<typeof createAgentActivityHooks>,
	index: number,
): Promise<void> {
	const input = {
		tool: 'example-tool',
		sessionID: 'session',
		callID: `call-${index}`,
	};
	await hooks.toolBefore(input, { args: {} });
	await hooks.toolAfter(input, {});
}

describe('agent activity context flush (#4212)', () => {
	let directory: string;
	let contextPath: string;

	beforeEach(async () => {
		resetSwarmState();
		directory = canonicalMkdtemp('activity-4212-');
		await mkdir(join(directory, '.swarm'), { recursive: true });
		contextPath = join(directory, '.swarm', 'context.md');
		await writeFile(contextPath, '# Context\n\nOriginal body\n');
		swarmState.toolAggregates.set('example-tool', {
			tool: 'example-tool',
			count: 1,
			successCount: 1,
			failureCount: 0,
			totalDuration: 1,
		});
		swarmState.pendingEvents = 1;
	});

	afterEach(async () => {
		activityInternals.stat = realStat;
		activityInternals.statSync = realStatSync;
		atomicInternals.fsyncSync = realFsync;
		await rm(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	});

	test('preserves an edit in the atomic writer event-loop yield', async () => {
		let calls = 0;
		let injected = false;
		// Inject only the second stamp; error and non-regular cases are covered
		// by agent-activity-lost-update-guard-states.test.ts.
		activityInternals.stat = (async (p: string) => {
			const stamp = await realStat(p);
			if (++calls === 2)
				setImmediate(() => {
					writeFileSync(
						contextPath,
						'# Context\n\nExternal edit during yield, longer body\n',
					);
					injected = true;
				});
			return stamp;
		}) as typeof realStat;
		await _flushForTesting(directory);
		expect(injected).toBe(true);
		const content = await readFile(contextPath, 'utf8');
		expect(content).toContain('External edit during yield');
		expect(content).toContain('## Agent Activity');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('preserves an external edit after temp-file fsync', async () => {
		let injected = false;
		// The seam delegates the real fsync; unsupported fsync and write errors
		// are covered by the canonical writer's own tests.
		atomicInternals.fsyncSync = (fd) => {
			try {
				realFsync(fd);
			} finally {
				if (!injected) {
					injected = true;
					writeFileSync(
						contextPath,
						'# Context\n\nExternal edit after fsync, longer body\n',
					);
				}
			}
		};
		await _flushForTesting(directory);
		expect(injected).toBe(true);
		const content = await readFile(contextPath, 'utf8');
		expect(content).toContain('External edit after fsync');
		expect(content).toContain('## Agent Activity');
		expect(swarmState.pendingEvents).toBe(0);
	});

	test('stops after three conflicting pre-rename observations', async () => {
		let writes = 0;
		const edit = (attempt: number) =>
			`# Context\nExternal edit ${'x'.repeat(attempt)}\n`;
		atomicInternals.fsyncSync = (fd) => {
			realFsync(fd);
			// Stop injecting after four writes so an unbounded retry test fails
			// without hanging or writing indefinitely.
			if (++writes <= 4) writeFileSync(contextPath, edit(writes));
		};
		await _flushForTesting(directory);
		expect(writes).toBe(3);
		expect(await readFile(contextPath, 'utf8')).toBe(edit(3));
		expect(swarmState.pendingEvents).toBe(1);
	});

	for (const phase of ['baseline', 'pre-rename'] as const) {
		for (const failure of ['stat error', 'non-regular file'] as const) {
			test(`skips on synchronous ${failure} at ${phase}`, async () => {
				let calls = 0;
				const failureCall = phase === 'baseline' ? 1 : 2;
				activityInternals.statSync = ((path: string) => {
					if (++calls !== failureCall) return realStatSync(path);
					if (failure === 'stat error') {
						throw Object.assign(new Error('stat denied'), { code: 'EACCES' });
					}
					return realStatSync(directory);
				}) as typeof realStatSync;
				await _flushForTesting(directory);
				expect(calls).toBe(failureCall);
				expect(await readFile(contextPath, 'utf8')).toBe(
					'# Context\n\nOriginal body\n',
				);
				expect(swarmState.pendingEvents).toBe(1);
			});
		}
	}

	test('preserves the same-process Available Skills writer', async () => {
		const skillDir = join(directory, '.opencode', 'skills', 'example');
		await mkdir(skillDir, { recursive: true });
		await writeFile(
			join(skillDir, 'SKILL.md'),
			'---\nname: example\ndescription: Example skill\n---\n',
		);
		let calls = 0;
		let ran = false;
		activityInternals.stat = (async (p: string) => {
			const stamp = await realStat(p);
			if (++calls === 2) {
				await skillPropagationGateBefore(
					directory,
					{
						tool: 'task',
						agent: 'architect',
						sessionID: 'session',
						args: { subagent_type: 'coder', prompt: 'SKILLS: none\nDo work' },
					},
					{ enabled: true },
				);
				ran = (await readFile(contextPath, 'utf8')).includes(
					'## Available Skills',
				);
			}
			return stamp;
		}) as typeof realStat;
		await _flushForTesting(directory);
		expect(ran).toBe(true);
		expect(await readFile(contextPath, 'utf8')).toContain(
			'## Available Skills',
		);
	});

	test('three flush triggers do not overlap after the first settles', async () => {
		let firstWrite = false;
		let blockSecond = true;
		let secondEntered!: () => void;
		let releaseSecond!: () => void;
		const entered = new Promise<void>((resolve) => {
			secondEntered = resolve;
		});
		const release = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		let overlapping = false;
		let secondWaiting = false;
		atomicInternals.fsyncSync = (fd) => {
			realFsync(fd);
			firstWrite = true;
		};
		activityInternals.stat = (async (p: string) => {
			if (secondWaiting) overlapping = true;
			if (firstWrite && blockSecond) {
				blockSecond = false;
				secondWaiting = true;
				secondEntered();
				await release;
				secondWaiting = false;
			}
			return realStat(p);
		}) as typeof realStat;
		const first = _flushForTesting(directory);
		const second = _flushForTesting(directory);
		await first;
		await entered;
		const third = _flushForTesting(directory);
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(overlapping).toBe(false);
		} finally {
			releaseSecond();
			await Promise.all([second, third]);
		}
	});

	test('leaves a file truncated during an edit and pending events intact', async () => {
		let injected = false;
		atomicInternals.fsyncSync = (fd) => {
			try {
				realFsync(fd);
			} finally {
				if (!injected) {
					injected = true;
					writeFileSync(contextPath, '');
				}
			}
		};
		await _flushForTesting(directory);
		expect(injected).toBe(true);
		expect({
			body: await readFile(contextPath, 'utf8'),
			pendingEvents: swarmState.pendingEvents,
		}).toEqual({ body: '', pendingEvents: 1 });
	});

	test('automatically publishes when the twentieth tool result arrives', async () => {
		const hooks = createAgentActivityHooks({}, directory);
		let observations = 0;
		activityInternals.stat = (async (path: string) => {
			observations++;
			return realStat(path);
		}) as typeof realStat;
		let onSync!: () => void;
		const synced = new Promise<void>((resolve) => {
			onSync = resolve;
		});
		atomicInternals.fsyncSync = (fd) => {
			realFsync(fd);
			onSync();
		};
		try {
			for (let i = 0; i < 19; i++) await recordResult(hooks, i);
			expect(observations).toBe(0);
			await recordResult(hooks, 19);
			expect(observations).toBeGreaterThan(0);
			await synced;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(await readFile(contextPath, 'utf8')).toContain(
				'| example-tool | 21 |',
			);
			expect(swarmState.pendingEvents).toBe(0);
		} finally {
			// Drain outstanding work even when an assertion above fails.
			await _flushForTesting(directory);
		}
	});

	test('skip warnings wait for the cooldown and rearm after a success', async () => {
		const hooks = createAgentActivityHooks({}, directory);
		const warning = spyOn(console, 'warn').mockImplementation(() => {});
		let index = 0;
		const warnings = () =>
			warning.mock.calls
				.map(([message]) => String(message))
				.filter((message) => message.includes('automatic context.md flush'));
		const failStat = () => {
			activityInternals.statSync = (() => {
				throw Object.assign(new Error('stat denied'), { code: 'EACCES' });
			}) as typeof realStatSync;
		};
		const batchAt = (fixedNow: number) =>
			withFrozenClockAsync(
				async () => {
					for (let i = 0; i < 20; i++) await recordResult(hooks, index++);
					// Wait for the automatic write and outcome before advancing time.
					await _flushForTesting(directory);
				},
				{ fixedNow },
			);
		try {
			failStat();
			for (let i = 0; i < 3; i++) await batchAt(100_000);
			expect(warnings()).toEqual([
				expect.stringMatching(/at least 3 consecutive times\. Latest cause:/),
			]);
			await batchAt(159_999);
			expect(warnings()).toHaveLength(1);
			await batchAt(160_000);
			expect(warnings()).toHaveLength(2);
			activityInternals.statSync = realStatSync;
			await batchAt(160_001);
			failStat();
			for (let i = 0; i < 2; i++) await batchAt(160_002);
			expect(warnings()).toHaveLength(2);
			await batchAt(160_002);
			expect(warnings()).toHaveLength(3);
		} finally {
			warning.mockRestore();
		}
	});

	test('persistent skips are bounded and produce one visible cause-naming warning', async () => {
		const oldDebug = process.env.OPENCODE_SWARM_DEBUG;
		delete process.env.OPENCODE_SWARM_DEBUG;
		const warning = spyOn(console, 'warn').mockImplementation(() => {});
		let starts = 0;
		// Every successive observation sees a different file length. Stop
		// injecting after 200 observations so a broken unbounded loop terminates.
		// Other guard failure paths are covered by the guard-state tests.
		activityInternals.stat = (async (p: string) => {
			starts++;
			if (starts <= 200)
				await writeFile(
					contextPath,
					`# Context\nconflict ${'x'.repeat(starts)}\n`,
				);
			return realStat(p);
		}) as typeof realStat;
		try {
			const hooks = createAgentActivityHooks({}, directory);
			swarmState.pendingEvents = 19;
			for (let i = 0; i < 60; i++) {
				const input = {
					tool: 'example-tool',
					sessionID: 'session',
					callID: `call-${i}`,
				};
				await hooks.toolBefore(input, { args: {} });
				await hooks.toolAfter(input, {});
				await new Promise<void>((resolve) => setImmediate(resolve));
				if ((i + 1) % 20 === 0) await _flushForTesting(directory);
			}
			// Drain all queued work before inspecting its output.
			await _flushForTesting(directory);
			// Three automatic flushes and four explicit drains each make six
			// observations while the conflict injection remains active.
			expect(await readFile(contextPath, 'utf8')).toContain('conflict');
			const messages = warning.mock.calls.map((args) => String(args[0]));
			expect({
				starts,
				pendingEvents: swarmState.pendingEvents,
				messages,
			}).toEqual({
				starts: 42,
				pendingEvents: 79,
				messages: [
					expect.stringMatching(
						/agent.activity.*(conflict|concurrent|changed)/i,
					),
				],
			});
		} finally {
			warning.mockRestore();
			if (oldDebug === undefined) delete process.env.OPENCODE_SWARM_DEBUG;
			else process.env.OPENCODE_SWARM_DEBUG = oldDebug;
		}
	});
});
