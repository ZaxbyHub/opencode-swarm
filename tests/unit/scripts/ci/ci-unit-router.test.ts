import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
	axisLabelOperands,
	evalMatrixRouter,
	expressionOf,
	parseRouterExpression,
} from '../../../helpers/ci-router-expression';

/*
 * The `unit` job's pool router (PR #3969), pinned on its own.
 *
 * ci-unit-matrix-router.test.ts evaluates every pool router in the
 * repository, this one included, over the labels its matrix supplies. This
 * file pins what is specific to `unit`: its exact truth table, its matrix (the
 * `os` axis as the reviewed scalar expression verbatim, the shard values, no
 * `include`/`exclude`), and the two self-hosted-only steps that make the pool
 * leg runnable. None of that is implied by the router text, which is why a
 * router pin alone cannot catch a change to any of it.
 */

const POOL = 'self-hosted';
const MAC_POOL_LABELS = ['self-hosted', 'macOS', 'ARM64'];
const OS_DOMAIN = ['ubuntu-latest', 'macos-latest', 'windows-latest'];
const SHARDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const EVENTS = [
	'pull_request',
	'pull_request_target',
	'push',
	'workflow_dispatch',
	'workflow_run',
	'schedule',
	'merge_group',
];
/** Repository-variable states: unset, the switch on (both casings), and off. */
const SWITCH_STATES = [undefined, '', 'on', 'ON', 'off', 'yes'] as const;

interface WorkflowJob {
	'runs-on'?: unknown;
	strategy?: { matrix?: unknown };
	steps?: Array<Record<string, unknown>>;
}

function unit(): WorkflowJob {
	const text = readFileSync(
		join(import.meta.dir, '../../../../.github/workflows/ci.yml'),
		'utf8',
	).replace(/\r\n/g, '\n');
	return (
		(load(text) as { jobs?: Record<string, WorkflowJob> }).jobs?.unit ?? {}
	);
}

/** Every (event, os, shard, switch) combination, with the router's result. */
function* outcomes() {
	const expression = expressionOf(String(unit()['runs-on']));
	for (const event of EVENTS) {
		for (const os of OS_DOMAIN) {
			for (const shard of SHARDS) {
				for (const switchState of SWITCH_STATES) {
					const value = evalMatrixRouter(expression, {
						'github.event_name': event,
						'matrix.os': os,
						'matrix.shard': shard,
						'vars.UNIT_MAC_POOL': switchState,
					});
					yield { event, os, shard, switchState, value };
				}
			}
		}
	}
}

/** The `os` axis expression the unit router was reviewed against. */
const UNIT_OS_AXIS =
	'(github.event_name == \'merge_group\' || needs.detect-paths.outputs.touches-platform-paths == \'true\') && fromJSON(\'["ubuntu-latest","macos-latest","windows-latest"]\') || fromJSON(\'["ubuntu-latest"]\')';

/**
 * Fail-closed check of the unit matrix. `include` and `exclude` add or remove
 * cells independently of the declared axes, so their presence is itself a
 * violation, as is any other key. The `os` axis must be the reviewed scalar
 * expression verbatim — a sequence, a mapping, or any other YAML shape is a
 * violation even when its text coerces to the same characters — and every
 * label it can yield must be a GitHub-hosted label, because the router falls
 * through to `matrix.os`.
 */
function unitMatrixViolations(matrix: unknown): string[] {
	const violations: string[] = [];
	const record = (matrix ?? {}) as Record<string, unknown>;
	const keys = Object.keys(record).sort();
	if (keys.join(',') !== 'os,shard') {
		violations.push(`matrix keys are ${keys.join(',') || '(none)'}`);
	}
	if (JSON.stringify(record.shard) !== JSON.stringify(SHARDS)) {
		violations.push('shard values changed');
	}
	const axis = record.os;
	if (typeof axis !== 'string') {
		violations.push(
			`os axis is ${Array.isArray(axis) ? 'a sequence' : typeof axis}, not a scalar expression`,
		);
		return violations;
	}
	// The axis is a `${{ … }}` expression; compare its body.
	const os = expressionOf(axis);
	if (os !== UNIT_OS_AXIS) {
		violations.push('os axis differs from the reviewed expression');
		return violations;
	}
	const operands = axisLabelOperands(os);
	if ('unreadable' in operands) {
		violations.push(`os axis cannot be read: ${operands.unreadable}`);
		return violations;
	}
	for (const label of operands.labels) {
		if (!OS_DOMAIN.includes(label))
			violations.push(`os axis can yield ${label}`);
	}
	return violations;
}

describe('unit router — bounded to macOS shards 1-3 behind the pool switch', () => {
	test('exactly merge_group × macOS × switch on × shard ≤ 3 resolves to the Mac pool', () => {
		const expression = expressionOf(String(unit()['runs-on']));
		expect(() => parseRouterExpression(expression)).not.toThrow();
		let poolCells = 0;
		for (const o of outcomes()) {
			const switchedOn = o.switchState?.toLowerCase() === 'on';
			const expectedPool =
				o.event === 'merge_group' &&
				o.os === 'macos-latest' &&
				switchedOn &&
				o.shard <= 3;
			if (expectedPool) {
				poolCells++;
				expect(o.value).toEqual(MAC_POOL_LABELS);
			} else {
				// Every other cell keeps its own GitHub-hosted matrix label —
				// including macOS shards 4-10 with the switch on, and every
				// macOS shard with it unset.
				expect(o.value).toBe(o.os);
			}
		}
		// 2 casings of 'on' × shards 1-3; no other event contributes.
		expect(poolCells).toBe(6);
	});

	test('the unit matrix offers the router exactly its sanctioned domain', () => {
		const matrix = unit().strategy?.matrix;
		expect(unitMatrixViolations(matrix)).toEqual([]);
		// Negative controls: each mutant must be reported. None of them needs
		// the runs-on expression to change, which is why the router pin alone
		// cannot catch them.
		const record = (matrix ?? {}) as Record<string, unknown>;
		const violationsOf = (patch: Record<string, unknown>): string[] =>
			unitMatrixViolations({ ...record, ...patch });
		expect(violationsOf({ include: [{ os: POOL }] })).toEqual([
			'matrix keys are include,os,shard',
		]);
		expect(violationsOf({ exclude: [{ os: 'macos-latest' }] })).toEqual([
			'matrix keys are exclude,os,shard',
		]);
		expect(violationsOf({ shard: [...SHARDS, 11] })).toEqual([
			'shard values changed',
		]);
		const unapprovedFallback = UNIT_OS_AXIS.replace(
			'fromJSON(\'["ubuntu-latest"]\')',
			`fromJSON('["ubuntu-latest","${POOL}"]')`,
		);
		expect(unapprovedFallback).not.toBe(UNIT_OS_AXIS);
		expect(violationsOf({ os: `\${{ ${unapprovedFallback} }}` })).toEqual([
			'os axis differs from the reviewed expression',
		]);
		// A one-element sequence holding the very same scalar: its text is
		// identical, its shape is not.
		const scalar = String(record.os);
		expect(String([scalar])).toBe(scalar);
		expect(violationsOf({ os: [scalar] })).toEqual([
			'os axis is a sequence, not a scalar expression',
		]);
		expect(violationsOf({ os: { value: scalar } })).toEqual([
			'os axis is object, not a scalar expression',
		]);
	});

	test('the pool leg isolates its temp and install cache and provides Node', () => {
		const steps = unit().steps ?? [];
		const isolate = steps[0];
		expect(isolate?.name).toBe('Isolate temp dir on self-hosted runners');
		// Exact: a condition such as `… == 'self-hosted' || always()` contains
		// the same substring and would run this step on GitHub-hosted runners.
		expect(isolate?.if).toBe("runner.environment == 'self-hosted'");
		// TMPDIR isolates test scratch files. BUN_CACHE only names the
		// actions/cache archive; BUN_INSTALL_CACHE_DIR is the directory
		// `bun install` reads, so without it every shard on a Mac writes the
		// same live cache.
		for (const assignment of [
			'TMPDIR=$RUNNER_TEMP',
			'BUN_CACHE=$RUNNER_TEMP/bun-cache',
			'BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/bun-cache',
		]) {
			expect(String(isolate?.run)).toContain(assignment);
		}
		// Several unit files need `node` (some spawn it, three import the
		// fake-git harness), and the pool Mac has no preinstalled
		// image toolchain.
		const setupNode = steps.find((step) =>
			String(step.uses ?? '').startsWith('actions/setup-node@'),
		);
		expect(setupNode, 'unit has a setup-node step').toBeDefined();
		expect(setupNode?.if).toBe(
			"runner.environment == 'self-hosted' && needs.detect-release.outputs.is-release != 'true'",
		);
	});
});
