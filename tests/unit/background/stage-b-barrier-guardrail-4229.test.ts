/**
 * Issue #4229 Phase 4.2 guardrail: every Stage-B advancement decision goes
 * through the shared barrier predicate (src/background/stage-b-barrier.ts).
 *
 * The defect class: an advancement or completion decision that reads only the
 * volatile `session.stageBCompletion` projection (lost on restart, rehydration
 * or a recovery view refresh) as proof, without the generation-bound durable
 * fallback. The barrier helper owns that fallback, so a direct call of the
 * projection reader anywhere else is a new instance of the class.
 *
 * Static scan over src/: the call `hasBothStageBCompletions(` may appear only
 * in the allow-listed files, each with an exact expected count and a reason.
 * Adding a call anywhere else, or a second call in an allow-listed file,
 * turns this test red.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC_ROOT = path.resolve(import.meta.dir, '..', '..', '..', 'src');
const CALL_PATTERN = /\bhasBothStageBCompletions\s*\(/g;

/** Relative (forward-slash) path -> exact expected count, with its reason. */
const ALLOWED: Record<string, { count: number; reason: string }> = {
	'background/stage-b-barrier.ts': {
		count: 1,
		reason:
			'the shared barrier predicate itself: the projection is one proof among the exempt-reviewer and generation-bound durable proofs',
	},
	'state.ts': {
		count: 1,
		reason: 'the definition of the projection reader',
	},
	'tools/update-task-status.ts': {
		count: 1,
		reason:
			'PC-5 legacy direct-caller fallback (checkReviewerGate, stageBParallelEnabled): fail-open direction, a different defect class from the #4229 wedge, classified in Phase 4.2 and deliberately unchanged',
	},
};

function listSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listSourceFiles(full));
		else if (entry.isFile() && /\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

function callCounts(): Map<string, number> {
	const counts = new Map<string, number>();
	for (const file of listSourceFiles(SRC_ROOT)) {
		const matches = fs.readFileSync(file, 'utf8').match(CALL_PATTERN);
		if (!matches) continue;
		const relative = path.relative(SRC_ROOT, file).split(path.sep).join('/');
		counts.set(relative, matches.length);
	}
	return counts;
}

describe('#4229 guardrail: Stage-B advancement reads the projection only through the shared barrier', () => {
	test('the scan sees the source tree (non-vacuous)', () => {
		expect(
			fs.existsSync(path.join(SRC_ROOT, 'background', 'stage-b-gates.ts')),
		).toBe(true);
		expect(listSourceFiles(SRC_ROOT).length).toBeGreaterThan(100);
	});

	test('hasBothStageBCompletions( appears only at the allow-listed sites, with exact counts', () => {
		const counts = callCounts();
		const unexpected = [...counts.entries()]
			.filter(([file]) => !(file in ALLOWED))
			.map(([file, count]) => `${file}: ${count}`);
		expect(unexpected).toEqual([]);
		for (const [file, { count, reason }] of Object.entries(ALLOWED)) {
			expect({ file, reason, count: counts.get(file) ?? 0 }).toEqual({
				file,
				reason,
				count,
			});
		}
	});

	test('both advancement barriers call the shared helper', () => {
		for (const file of [
			'background/stage-b-gates.ts',
			'hooks/delegation-gate.ts',
		]) {
			const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf8');
			expect({
				file,
				calls: /\bisStageBBarrierSatisfied\s*\(/.test(source),
			}).toEqual({
				file,
				calls: true,
			});
		}
	});

	test('the foreground barrier binds its durable fallback to the launch generation', () => {
		// Structural pin (plan A.3, PC-6): the background call site's generation
		// bind is pinned behaviourally (stage-b-barrier-background-4229), but no
		// behavioural leg reaches the foreground arm with a cross-generation
		// durable tests_run, so its argument is pinned here.
		const source = fs.readFileSync(
			path.join(SRC_ROOT, 'hooks', 'delegation-gate.ts'),
			'utf8',
		);
		const calls = [
			...source.matchAll(
				/\bisStageBBarrierSatisfied\s*\(\s*\{([\s\S]*?)\}\s*\)/g,
			),
		].map((match) => match[1] ?? '');
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatch(/\bexpectedGeneration:\s*launchGeneration\s*,/);
	});
});
