/**
 * PR #4200 round 8 pin: the source-order check of index.ts's
 * tool.execute.before handler must read executable code only. Matching raw
 * text lets a comment (or a dead copy) that mentions the three calls in the
 * right order hide a real reorder, so comments are stripped and each call
 * must appear exactly once in the handler.
 *
 * The stripper is not string-aware: a future string in this block holding
 * `/*` or ` // ` would be cut. That can only make the test fail falsely,
 * never pass falsely, because every anchor must still appear exactly once.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const source = fs.readFileSync(
	path.resolve(__dirname, '..', '..', '..', 'src', 'index.ts'),
	'utf-8',
);
const start = source.indexOf("'tool.execute.before':");
const rawBlock = source.slice(
	start,
	source.indexOf("'tool.execute.after':", start),
);
/** Drop block and line comments (a `//` inside a string is not in this block's calls). */
const code = rawBlock
	.replace(/\/\*[\s\S]*?\*\//g, '')
	.replace(/^\s*\/\/.*$/gm, '')
	.replace(/\s\/\/ .*$/gm, '');

const occurrences = (haystack: string, needle: string): number =>
	haystack.split(needle).length - 1;

describe('index.ts tool.execute.before order reads code, not comments (#4200 round 8)', () => {
	const seedRe =
		/swarmState\.activeAgent\.set\(\s*input\.sessionID,\s*hostProvidedAgent \|\| ORCHESTRATOR_NAME,?\s*\)/g;
	const calls = {
		guardrails: 'await guardrailsHooks.toolBefore(input, output)',
		gate: 'await delegationGateHooks.toolBefore(input, output)',
		activity: 'await safeHook(activityHooks.toolBefore)(input, output)',
	};

	test('the handler block was found', () => {
		expect(start).toBeGreaterThan(-1);
		expect(code.length).toBeGreaterThan(1000);
	});

	test('each ordering anchor appears exactly once in executable code', () => {
		expect((code.match(seedRe) ?? []).length).toBe(1);
		for (const call of Object.values(calls)) {
			expect(occurrences(code, call)).toBe(1);
		}
	});

	test('seed, guardrails, delegation gate, agent-activity run in that order in executable code', () => {
		const seed = code.search(seedRe);
		const guardrails = code.indexOf(calls.guardrails);
		const gate = code.indexOf(calls.gate);
		const activity = code.indexOf(calls.activity);
		expect(seed).toBeGreaterThan(-1);
		expect(guardrails).toBeGreaterThan(seed);
		expect(gate).toBeGreaterThan(guardrails);
		expect(activity).toBeGreaterThan(gate);
	});
});
