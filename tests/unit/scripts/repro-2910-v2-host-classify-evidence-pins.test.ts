/**
 * Pins for scripts/repro-2910-v2-host.mjs classifyHostRun evidence arms that
 * the sibling classify test leaves unguarded (PR #4180 Stage B mutation pass):
 * each arm is exercised alone, in default AND loopback mode, so dropping or
 * loosening one evidence regex cannot hide behind the other three.
 */
import { describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import { classifyHostRun } from '../../../scripts/repro-2910-v2-host.mjs';

const LOAD =
	'[opencode] loading plugin file:///tmp/p/.opencode/plugins/local-v2-smoke.js';
const BANNER = '[opencode-swarm] running v7.9.9';
const AGENT = 'event.type=agent.updated';
const COMMAND = 'event.type=command.updated';
const LB = {
	promptRequests: 1,
	response: 'loopback-probe-accepted',
	exitCode: 0,
} as const;

const LOAD_REASON =
	'no `loading plugin` line naming local-v2-smoke.js in the host output';
const BANNER_REASON =
	'no /[opencode-swarm] running v/ banner in the host output';
const EVENT_REASON =
	'no agent.updated or command.updated event line in the host output';

function run(lines: string[], loopback?: typeof LB) {
	return classifyHostRun({
		timedOut: false,
		exitCode: 0,
		output: lines.join('\n'),
		swarmDirExists: true,
		loopback,
	}) as { pass: boolean; reasons: string[] };
}

describe.each([
	['default', undefined],
	['loopback', LB],
] as const)('classifyHostRun single-arm evidence (%s mode)', (_mode, lb) => {
	test('the loading-plugin arm alone: complete evidence passes', () => {
		expect(run([LOAD, BANNER, AGENT], lb)).toEqual({ pass: true, reasons: [] });
	});

	test('a loading line that does not name local-v2-smoke.js is rejected', () => {
		const other =
			'[opencode] loading plugin file:///tmp/p/.opencode/plugins/other.js';
		expect(run([other, BANNER, AGENT], lb).reasons).toEqual([LOAD_REASON]);
	});

	test('a local-v2-smoke.js mention without "loading plugin" is rejected', () => {
		const mention =
			'[opencode] wrote /tmp/p/.opencode/plugins/local-v2-smoke.js';
		expect(run([mention, BANNER, AGENT], lb).reasons).toEqual([LOAD_REASON]);
	});

	test('the loading-plugin phrase is matched case-insensitively', () => {
		const upper = '[opencode] Loading Plugin file:///x/local-v2-smoke.js';
		expect(run([upper, BANNER, AGENT], lb)).toEqual({
			pass: true,
			reasons: [],
		});
	});

	test('a bare banner prefix with no version is rejected', () => {
		expect(
			run([LOAD, '[opencode-swarm] running v', AGENT], lb).reasons,
		).toEqual([BANNER_REASON]);
	});

	test('agent.updated alone satisfies the event arm', () => {
		expect(run([LOAD, BANNER, AGENT], lb).pass).toBe(true);
	});

	test('command.updated alone satisfies the event arm', () => {
		expect(run([LOAD, BANNER, COMMAND], lb).pass).toBe(true);
	});

	test('an event type merely prefixed by agent.updated is rejected (word boundary)', () => {
		expect(
			run([LOAD, BANNER, 'event.type=agent.updatedX'], lb).reasons,
		).toEqual([EVENT_REASON]);
	});
});

describe('classifyHostRun prior failures short-circuit', () => {
	test('priorFailures are returned verbatim without invented evidence reasons', () => {
		const verdict = classifyHostRun({
			timedOut: false,
			exitCode: undefined,
			output: '',
			swarmDirExists: false,
			priorFailures: ['npm install failed: exit=1'],
		});
		expect(verdict).toEqual({
			pass: false,
			reasons: ['npm install failed: exit=1'],
		});
	});

	test('priorFailures win over a timeout and loopback checks', () => {
		const verdict = classifyHostRun({
			timedOut: true,
			exitCode: 1,
			output: '',
			swarmDirExists: false,
			priorFailures: ['host binary not found'],
			loopback: { promptRequests: 0, response: '', exitCode: 1 },
		});
		expect(verdict.reasons).toEqual(['host binary not found']);
	});
});
