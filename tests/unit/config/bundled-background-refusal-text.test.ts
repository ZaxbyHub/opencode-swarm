import { describe, expect, test } from 'bun:test';
import { bundledWorkflowBackgroundRefusalText } from '../../../src/config/bundled-skills';

const URL = 'https://github.com/o/r/pull/1';

describe('bundledWorkflowBackgroundRefusalText per-cause recovery', () => {
	test('restore-failed keeps the destination repair step', () => {
		const text = bundledWorkflowBackgroundRefusalText(
			'swarm-pr-feedback',
			{ status: 'restore-failed', path: 'x' } as never,
			URL,
		);
		expect(text).toContain(
			'Recovery: check that .swarm/bundled-skills/swarm-pr-feedback/SKILL.md is not corrupted',
		);
		expect(text).toContain(`then run \`/swarm pr-feedback ${URL}\`.`);
	});
	test('timeout and sync-busy say the cause is transient', () => {
		for (const status of ['timeout', 'sync-busy'] as const) {
			const text = bundledWorkflowBackgroundRefusalText(
				'swarm-pr-feedback',
				{ status } as never,
				URL,
			);
			expect(text).toContain('transient');
			expect(text).not.toContain('retry the command');
		}
	});
	test('ready returns null; backticks are stripped from the URL', () => {
		expect(
			bundledWorkflowBackgroundRefusalText(
				'swarm-pr-feedback',
				{ status: 'ready' } as never,
				URL,
			),
		).toBeNull();
		const text = bundledWorkflowBackgroundRefusalText(
			'swarm-pr-feedback',
			{ status: 'sync-busy' } as never,
			`${URL}\`x`,
		);
		expect(text).toContain(`\`/swarm pr-feedback ${URL}x\``);
	});
});
