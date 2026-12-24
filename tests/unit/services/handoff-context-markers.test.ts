import { expect, test } from 'bun:test';
import { _internals } from '../../../src/services/handoff-service.js';

test('preserves the last five metrics before a generated context section', () => {
	const metrics = ['- First', '- Second', '- Third', '- Fourth', '- Fifth'];
	const context = [
		'## Phase Metrics',
		...metrics,
		'<!-- opencode-swarm:context:activity:start -->',
		'## Agent Activity',
		'No tool activity recorded yet.',
		'<!-- opencode-swarm:context:activity:end -->',
	].join('\r\n');
	expect(_internals.extractPhaseMetrics(context)).toBe(metrics.join('\r\n'));
});
