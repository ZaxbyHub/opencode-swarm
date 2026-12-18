/**
 * The four-cell harness must give a verdict in every coder cell, however many
 * rows a file runs (PR #4160 Stage A).
 *
 * `installActiveScopeBinding` writes each coder cell's binding as a legacy
 * `binding-*.json` file into the shared workspace. Once the first imported
 * row was retired, the scope store archived and re-wrote every such file on
 * each read, so `.swarm/scopes` grew quadratically. Near the 82nd coder cell it
 * passed the 10,000-entry scan cap, and every later coder cell got
 * SCOPE_BINDING_STORE_UNREADABLE instead of a verdict. The run had to be on a
 * temp root with no polluted `.swarm` ancestor, as on CI.
 *
 * The harness now drops `.swarm/` after each coder cell and refuses a
 * scope-store message as a verdict.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
	createDestructiveGateMatrix,
	requireGateVerdict,
} from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('gate-matrix-isolation-');

afterAll(() => {
	matrix.dispose();
});

describe('each coder cell starts from an empty durable store', () => {
	test('a coder cell leaves no .swarm behind', async () => {
		expect(await matrix.gate('echo hi > src/a.txt', 'coder')).toBeNull();
		expect(existsSync(path.join(matrix.workspace, '.swarm'))).toBe(false);
	});

	test('the hundredth coder cell still gets a verdict', async () => {
		// The old harness failed from about the 82nd coder cell on.
		for (let i = 0; i < 100; i += 1) {
			expect(await matrix.gate('echo hi', 'coder')).toBeNull();
		}
		expect(await matrix.gate('rm -rf ../outside-x', 'coder')).toMatch(
			/^BLOCKED:/,
		);
	}, 120_000);
});

describe('a scope-store refusal is never a verdict', () => {
	test('SCOPE_BINDING_ messages throw', () => {
		for (const message of [
			'SCOPE_BINDING_STORE_UNREADABLE: the durable scope binding store could not be read',
			'SCOPE_BINDING_EXPIRED: the exact generation for task 1.1 expired',
		]) {
			expect(() => requireGateVerdict('coder', message)).toThrow(
				/fixture: the coder cell got no verdict/,
			);
		}
	});

	test('verdicts and allows pass through', () => {
		expect(requireGateVerdict('coder', null)).toBeNull();
		expect(requireGateVerdict('architect', 'BLOCKED: x')).toBe('BLOCKED: x');
		expect(
			requireGateVerdict('coder', 'WRITE BLOCKED: SCOPE_BINDING_X: y'),
		).toBe('WRITE BLOCKED: SCOPE_BINDING_X: y');
	});
});
