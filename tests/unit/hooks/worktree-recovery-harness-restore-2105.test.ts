import { describe, expect, mock, test } from 'bun:test';
import { _internals } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { setupRecoveryIsolationHarness } from '../../helpers/worktree-isolation-recovery-2105-shared';

const production = _internals.removeLandedWorktree;

describe('#2105 recovery harness seam restoration', () => {
	setupRecoveryIsolationHarness();

	test('a test may replace removeLandedWorktree', () => {
		_internals.removeLandedWorktree = mock(async () => ({})) as never;
		expect(_internals.removeLandedWorktree).not.toBe(production);
	});

	test('the next test sees the production removeLandedWorktree', () => {
		expect(_internals.removeLandedWorktree).toBe(production);
	});
});
