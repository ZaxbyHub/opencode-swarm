import { describe, expect, test } from 'bun:test';
import {
	evaluateIf,
	loadCiJobs,
	type WorkflowStep,
} from '../../../helpers/workflow-step';

/*
 * The checks of the `quality` job are independent of each other. A step whose
 * condition names no status function is bound to success(), so the first
 * failing check used to hide every check after it. The checks are read from
 * the workflow, not from a list: a new check without the condition fails here.
 */

const RELEASE = 'needs.detect-release.outputs.is-release';
const INSTALL_OUTCOME = 'steps.install.outcome';
const steps = loadCiJobs().quality.steps;
const installAt = steps.findIndex((step) => step.id === 'install');

/** Every step after the install but the one that is runner upkeep. */
const checks: WorkflowStep[] = steps
	.slice(installAt + 1)
	.filter((step) => step.name !== 'Record node_modules lockfile hash');

function runs(
	step: WorkflowStep,
	state: {
		failed?: boolean;
		cancelled?: boolean;
		release?: string;
		install?: string;
	},
): boolean {
	return evaluateIf(step.if, {
		failed: state.failed,
		cancelled: state.cancelled,
		values: {
			[RELEASE]: state.release ?? 'false',
			[INSTALL_OUTCOME]: state.install ?? 'success',
		},
	});
}

describe('quality runs every check', () => {
	test('the install step is identified and the checks follow it', () => {
		expect(installAt).toBeGreaterThan(-1);
		expect(steps[installAt].run).toBe('bun install --frozen-lockfile');
		expect(checks.length).toBeGreaterThanOrEqual(27);
		expect(checks.every((step) => typeof step.run === 'string')).toBe(true);
	});

	test('no check is left on the implicit success()', () => {
		const hidden = checks.filter((step) => !runs(step, { failed: true }));
		expect(hidden.map((step) => step.name)).toEqual([]);
	});

	test('the checks run on a clean job and stop on cancel, failed install or release', () => {
		for (const step of checks) {
			expect(runs(step, {}), step.name).toBe(true);
			expect(runs(step, { cancelled: true }), step.name).toBe(false);
			for (const install of ['failure', 'skipped', 'cancelled', '']) {
				expect(runs(step, { failed: true, install }), step.name).toBe(false);
			}
			expect(runs(step, { release: 'true' }), step.name).toBe(false);
		}
	});

	test('a failing check still fails the job', () => {
		const softened = steps.filter((step) =>
			Object.hasOwn(step, 'continue-on-error'),
		);
		expect(softened).toEqual([]);
		expect(Object.hasOwn(loadCiJobs().quality, 'continue-on-error')).toBe(
			false,
		);
		const swallowed = checks.filter((step) =>
			/\|\|\s*(?:true\b|:)|set \+e\b/.test(step.run ?? ''),
		);
		expect(swallowed.map((step) => step.name)).toEqual([]);
	});

	test('the setup steps still stop at the first failure', () => {
		for (const step of steps.slice(0, installAt + 1)) {
			if (step.name === 'Release-owner guard dependency check') continue;
			expect(step.if ?? '', step.name ?? step.uses).not.toMatch(
				/\b(?:always|cancelled|failure)\s*\(\)/,
			);
		}
	});
});
