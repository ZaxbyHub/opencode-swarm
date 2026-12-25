import { afterAll, beforeAll } from 'bun:test';
import * as path from 'node:path';
import { _internals } from '../../src/services/pr-workflow-skill-contract.js';

/**
 * PR-workflow activation and wake copy the bundled skills into the project
 * under a time budget. A copy that exceeds it keeps writing after the caller
 * returns, so teardown fails with EBUSY on Windows. A package root that ships
 * no skills makes the verifier return before it starts a copy.
 */
export function disableSkillContractCopy(): void {
	const original = _internals.resolvePackageRoot;
	// File-wide, not per test: a late wake must not see the real package root
	// while the suite's own teardown deletes its folder.
	beforeAll(() => {
		_internals.resolvePackageRoot = () =>
			path.join(import.meta.dir, 'no-package-root');
	});
	afterAll(() => {
		_internals.resolvePackageRoot = original;
	});
}
