import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
	evalMatrixRouter,
	expressionOf,
	namesPool,
	parseRouterExpression,
	routerInputs,
} from '../../../helpers/ci-router-expression';

/*
 * The `coverage-shard` job's runner switch, pinned on its own.
 *
 * ci-unit-matrix-router.test.ts proves, for every pool router, that no
 * untrusted event reaches the pool. This file pins what is specific to
 * coverage-shard: its exact truth table (the default is the self-hosted pool,
 * and only 'on' moves the shards to GitHub-hosted runners), and that a hosted
 * shard can run the job at all: every step that needs a pool machine is
 * guarded on the runner's own environment, not on the event.
 */

const POOL_LABELS = ['self-hosted', 'Linux', 'X64'];
const HOSTED_LABEL = 'ubuntu-latest';
const SWITCH = 'vars.COVERAGE_HOSTED';
const EVENTS = [
	'pull_request',
	'pull_request_target',
	'push',
	'workflow_dispatch',
	'workflow_run',
	'schedule',
	'merge_group',
];
/** The guard every working step carries: a merge group that is not a release or docs only. */
const WORK_GUARD =
	"github.event_name == 'merge_group' && needs.detect-release.outputs.is-release != 'true' && needs.detect-release.outputs.docs-only != 'true'";
const POOL_GUARD = "runner.environment == 'self-hosted'";
/** Values that must leave routing as it was before the switch existed. */
const NOT_ON = [
	undefined,
	'',
	'off',
	'OFF',
	'true',
	'1',
	'yes',
	'hosted',
	'on ',
	'o n',
];
/** GitHub compares strings without regard to case. */
const ON = ['on', 'ON', 'On'];

interface Step {
	name?: string;
	uses?: string;
	id?: string;
	if?: string;
	run?: string;
}

function coverageShard(): { 'runs-on'?: unknown; steps: Step[] } {
	const text = readFileSync(
		join(import.meta.dir, '../../../../.github/workflows/ci.yml'),
		'utf8',
	).replace(/\r\n/g, '\n');
	const workflow = load(text) as { jobs?: Record<string, unknown> };
	return workflow.jobs?.['coverage-shard'] as ReturnType<typeof coverageShard>;
}

const router = (): string => expressionOf(String(coverageShard()['runs-on']));

const route = (event: string, value: string | undefined) =>
	evalMatrixRouter(router(), { 'github.event_name': event, [SWITCH]: value });

describe('coverage-shard runner switch (COVERAGE_HOSTED)', () => {
	test('merge_group stays on the self-hosted pool for every value that is not on', () => {
		for (const value of NOT_ON) {
			expect(route('merge_group', value), String(value)).toEqual(POOL_LABELS);
		}
	});

	test('on moves the merge_group shards to the GitHub-hosted label', () => {
		for (const value of ON) {
			expect(route('merge_group', value), value).toBe(HOSTED_LABEL);
		}
	});

	test('every other event is GitHub-hosted whatever the switch says', () => {
		for (const event of EVENTS.filter((name) => name !== 'merge_group')) {
			for (const value of [...NOT_ON, ...ON]) {
				const label = `${event}/${String(value)}`;
				expect(route(event, value), label).toBe(HOSTED_LABEL);
				expect(namesPool(route(event, value)), label).toBe(false);
			}
		}
	});

	test('the switch is the only repository input the router reads', () => {
		expect(routerInputs(parseRouterExpression(router()))).toEqual([
			{ reference: SWITCH, literals: ['on'] },
		]);
	});

	test('steps that need a pool machine are guarded on the runner environment', () => {
		const { steps } = coverageShard();
		const poolOnly = steps.filter(
			(step) =>
				/RUNNER_TEMP|\.bun-lock-hash/.test(step.run ?? '') ||
				step.id === 'bun-present',
		);
		expect(poolOnly.map((step) => step.name)).toEqual([
			'Isolate temp dir on self-hosted runners',
			'Clean checkout but keep node_modules',
			'Use the preinstalled Bun when it matches the pin',
			'Record node_modules lockfile hash',
		]);
		// No other step may carry the pool guard: a step that does would be in
		// neither this list nor the one of the next test.
		expect(steps.filter((step) => step.if?.includes(POOL_GUARD))).toEqual(
			poolOnly,
		);
		for (const step of poolOnly) {
			// Exactly the two guards joined by &&, in either order.
			expect(
				[`${WORK_GUARD} && ${POOL_GUARD}`, `${POOL_GUARD} && ${WORK_GUARD}`],
				step.name,
			).toContain(step.if ?? '');
		}
	});

	test('every other step runs on either runner, with exactly the work guard', () => {
		const { steps } = coverageShard();
		const either = steps.filter((step) => !step.if?.includes(POOL_GUARD));
		expect(
			either.map((step) => [step.name ?? step.uses?.split('@')[0], step.if]),
		).toEqual([
			['actions/checkout', WORK_GUARD],
			// With the probe skipped its output is empty, so Bun is installed.
			[
				'oven-sh/setup-bun',
				`${WORK_GUARD} && steps.bun-present.outputs.need != 'false'`,
			],
			['Cache bun dependencies', WORK_GUARD],
			['Install dependencies', WORK_GUARD],
			['Build', WORK_GUARD],
			['Coverage gate enforcement', WORK_GUARD],
			['Upload shard coverage report', `always() && ${WORK_GUARD}`],
			['Upload coverage flake annotations', `always() && ${WORK_GUARD}`],
			[
				'Wait before retrying uploads',
				`always() && ${WORK_GUARD} && (steps.upload-coverage.outcome == 'failure' || steps.upload-coverage-flake.outcome == 'failure')`,
			],
			[
				'Retry shard coverage report upload',
				`always() && ${WORK_GUARD} && steps.upload-coverage.outcome == 'failure'`,
			],
			[
				'Retry coverage flake annotations upload',
				`always() && ${WORK_GUARD} && steps.upload-coverage-flake.outcome == 'failure'`,
			],
		]);
	});
});
