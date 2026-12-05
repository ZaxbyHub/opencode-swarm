import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const review = readFileSync(
	new URL(
		'../../../.opencode/skills/swarm-pr-review/SKILL.md',
		import.meta.url,
	),
	'utf8',
);
const feedback = readFileSync(
	new URL(
		'../../../.opencode/skills/swarm-pr-feedback/SKILL.md',
		import.meta.url,
	),
	'utf8',
);

describe('review and feedback lane recovery guidance', () => {
	for (const [name, skill] of [
		['review', review],
		['feedback', feedback],
	] as const) {
		test(`${name} watches progress and preserves the safety boundary`, () => {
			expect(skill.match(/Subagent liveness watchdog/g) ?? []).toHaveLength(1);
			expect(skill).toContain('every **5 minutes**');
			expect(skill).toContain(
				'At **10 minutes without work-bearing progress**',
			);
			expect(skill).toContain('At **15 minutes without progress**');
			expect(skill).toContain('confirm termination');
			expect(skill).toContain(
				'One fresh retry, then one alternate compatible model/provider route',
			);
			expect(skill).toContain('resolved model, route, and prompt delta');
			expect(skill).toContain('preserve unaffected lane receipts');
			expect(skill).toContain('keep coverage incomplete');
			expect(skill).toContain('the observer never authorizes cancellation');
		});
	}

	test('quota refusal uses a probe and one serial same-contract retry', () => {
		expect(review).toContain('Dispatch quota-window recovery');
		expect(review).toContain('minimal dispatch of the same agent type');
		expect(review).toContain(
			'serially ONCE with the full original contract intact',
		);
		expect(review).toContain(
			'further attempts only after the recorded reset window',
		);
	});
});
