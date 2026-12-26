import {
	afterEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import { runStepScript } from '../../../helpers/workflow-step';

// Bash startup on a loaded Windows host takes seconds.
setDefaultTimeout(30_000);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

describe('runStepScript', () => {
	test('a step that exceeds its time limit throws and names the cause', () => {
		const root = canonicalMkdtemp('workflow-step-');
		roots.push(root);
		// The sleep ends by itself: the kill need not reach a child of bash, and
		// that child must not hold the temp folder as its working directory.
		expect(() =>
			runStepScript('echo started >&2; sleep 8', {
				cwd: import.meta.dir,
				scratch: root,
				timeoutMs: 5_000,
			}),
		).toThrow(/did not finish: ETIMEDOUT[\s\S]*started/);
	});
});
