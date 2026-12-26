import { afterEach, describe, expect, test } from 'bun:test';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import { runStepScript } from '../../../helpers/workflow-step';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

describe('runStepScript', () => {
	test('a step that exceeds its time limit throws and names the cause', () => {
		const root = canonicalMkdtemp('workflow-step-');
		roots.push(root);
		// The sleep ends by itself: the kill need not reach a child of bash.
		expect(() =>
			runStepScript('echo started >&2; sleep 3', {
				cwd: root,
				scratch: root,
				timeoutMs: 1_000,
			}),
		).toThrow(/did not finish: ETIMEDOUT[\s\S]*started/);
	});
});
