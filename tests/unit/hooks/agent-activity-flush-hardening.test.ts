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
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const realStat = activityInternals.stat;
const realFsync = atomicInternals.fsyncSync;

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
		expect(await readFile(contextPath, 'utf8')).toContain(
			'External edit after fsync',
		);
	});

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
