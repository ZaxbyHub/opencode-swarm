import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
	axisLabelOperands,
	evalMatrixRouter,
	expressionOf,
	namesPool,
	parseRouterExpression,
	type RouterContext,
	routerInputs,
} from '../../../helpers/ci-router-expression';

/*
 * Truth table for the `runs-on` matrix routers (issue #3404 security floor).
 *
 * ci-self-hosted-routing.test.ts pins the sanctioned spellings, the evaluator
 * itself is pinned in ci-router-expression.test.ts, and the `unit` router on
 * its own in ci-unit-router.test.ts. This file evaluates the repository's
 * routers. COVERAGE, stated exactly:
 *
 *   - SELECTION is literal: every job of every workflow file whose `runs-on`
 *     is a scalar `${{ … }}` expression containing the text `self-hosted`
 *     (case-insensitively). It is not semantic discovery — a router that names
 *     the pool only through an escape sequence is not selected.
 *   - DOMAIN ONE (repository-wide): each selected router is evaluated over the
 *     UNTRUSTED events its own workflow declares (pull_request,
 *     pull_request_target, workflow_run) × each input it reads — a `needs`
 *     output or a `vars.NAME` variable, each compared, because a BARE output
 *     or variable (one whose value would become the runner label) is refused
 *     by the evaluator's grammar — at each text its router compares it with,
 *     at a default set, and at one value that matches none of them × every
 *     runner label its OWN job's matrix can supply × every unit shard × every
 *     state of the pool switch. The pool must be unreachable there.
 *   - DOMAIN TWO (ci.yml only): each ci.yml router is evaluated over the whole
 *     EVENTS table × the same space. The pool must be live only on
 *     `merge_group`.
 *
 * A router that falls back to `matrix.os` is only as GitHub-hosted as the axis
 * that feeds it, so `osAxisDomain` reads that axis from the workflow and fails
 * the file unless nothing is left of it once the reader removes its admitted
 * forms and every label those forms supply is one of the repository's
 * GitHub-hosted labels. The reader is NOT a syntax check of the axis
 * expression: it removes admitted forms and reports leftover text, so an axis
 * built only of admitted forms placed in an order GitHub would reject passes
 * this file. Jobs with a plain label or label list for `runs-on` are covered by
 * ci-self-hosted-routing.test.ts. A workflow file that does not parse fails
 * this file.
 */

const WORKFLOWS_DIR = join(import.meta.dir, '../../../../.github/workflows');
const POOL = 'self-hosted';
/** The repository's GitHub-hosted labels; also the domain for a router that reads no matrix axis. */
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
/** Repository-variable states: unset, the switch on (both casings), and two texts that are not `on`. */
const SWITCH_STATES = [undefined, '', 'on', 'ON', 'off', 'yes'] as const;
/** Events on which untrusted code or untrusted artifacts reach a workflow. */
const UNTRUSTED_EVENTS = [
	'pull_request',
	'pull_request_target',
	'workflow_run',
];

interface WorkflowJob {
	'runs-on'?: unknown;
	strategy?: { matrix?: unknown };
}

interface PoolRouter {
	file: string;
	name: string;
	expression: string;
	declared: string[];
	job: WorkflowJob;
}

function loadWorkflow(file: string): { jobs?: Record<string, WorkflowJob> } {
	const text = readFileSync(join(WORKFLOWS_DIR, file), 'utf8').replace(
		/\r\n/g,
		'\n',
	);
	return load(text) as { jobs?: Record<string, WorkflowJob> };
}

/** Every event a workflow declares, normalizing scalar/array/object forms. */
function declaredEvents(workflow: {
	on?: unknown;
	[true]?: unknown;
}): string[] {
	const on = workflow.on ?? workflow[true];
	if (!on) return [];
	if (typeof on === 'string') return [on];
	if (Array.isArray(on)) return on.map(String);
	if (typeof on === 'object') return Object.keys(on);
	return [];
}

/**
 * Every job of every workflow whose `runs-on` is a scalar expression naming
 * the pool. An unparseable workflow file throws: it is not skipped.
 */
function* poolRouters(): Generator<PoolRouter> {
	for (const file of readdirSync(WORKFLOWS_DIR)) {
		if (!/\.ya?ml$/.test(file)) continue;
		const workflow = loadWorkflow(file);
		const declared = declaredEvents(workflow);
		for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
			const expression =
				typeof job['runs-on'] === 'string' ? expressionOf(job['runs-on']) : '';
			if (!expression.toLowerCase().includes(POOL)) continue;
			yield { file, name, expression, declared, job };
		}
	}
}

/**
 * A pool router outside the evaluator's grammar is reported as a failed
 * assertion, never as an uncaught throw from whatever later reads it.
 */
function readable(expression: string, where: string): void {
	expect(
		() => parseRouterExpression(expression),
		`${where} router is inside the evaluator's grammar`,
	).not.toThrow();
}

/**
 * Every runner label the `os` axis of a pool router's job can supply, or the
 * reason it cannot be read. A router that falls back to `matrix.os` is only as
 * GitHub-hosted as the axis that feeds it, so that axis must be a label, a
 * list of labels, or an expression that leaves nothing behind once the reader
 * removes its admitted forms (label sets, quoted labels, comparisons,
 * `matrix.shard <= N`, parentheses and operators) — every label those forms
 * supply must be one of the repository's GitHub-hosted labels, and its matrix
 * may carry no `include` or `exclude`, which add or remove cells outside the
 * axes. The reader does not check that the expression is well formed. A router
 * with no `matrix.os` fallback reads no axis.
 */
function osAxisDomain(
	router: Pick<PoolRouter, 'expression' | 'job'>,
): { labels: string[] } | { violation: string } {
	if (
		!parseRouterExpression(router.expression).some((terms) =>
			terms.includes('matrix.os'),
		)
	) {
		return { labels: [] };
	}
	const matrix = router.job.strategy?.matrix;
	if (matrix === null || typeof matrix !== 'object' || Array.isArray(matrix)) {
		return { violation: 'the matrix is not a mapping this test can read' };
	}
	const { include, exclude, ...axes } = matrix as Record<string, unknown>;
	if (include !== undefined || exclude !== undefined) {
		return { violation: 'the matrix has include or exclude entries' };
	}
	const axis = axes.os;
	if (axis === undefined) {
		return {
			violation:
				'the router falls back to matrix.os but the matrix has no os axis',
		};
	}
	let labels: string[];
	if (Array.isArray(axis)) {
		if (!axis.every((item) => typeof item === 'string')) {
			return { violation: 'the os axis is a list with a non-string entry' };
		}
		labels = axis;
	} else if (typeof axis === 'string') {
		const body = expressionOf(axis);
		if (body === '') {
			labels = [axis];
		} else {
			const operands = axisLabelOperands(body);
			if ('unreadable' in operands) {
				return {
					violation: `the os axis operand ${operands.unreadable} is not a constant label`,
				};
			}
			labels = operands.labels;
		}
	} else {
		return {
			violation: `the os axis is ${typeof axis}, not a label or a list of labels`,
		};
	}
	// "Not the pool" is not "GitHub-hosted": the pool runners also carry plain
	// labels such as `macOS` and `ARM64`, so a fallback label counts only when
	// it is one of the repository's GitHub-hosted labels.
	const unhosted = labels.find((label) => !OS_DOMAIN.includes(label));
	return unhosted === undefined
		? { labels }
		: {
				violation: `the os axis can yield ${unhosted}, not a GitHub-hosted label`,
			};
}

/** The values a `needs` output can be sampled at beyond the texts it is compared with. */
const NEEDS_DEFAULTS = ['true', ''];
/** A value that cannot equal any quoted text or default, by construction. */
const UNMATCHED = '\u0001none-of-the-compared-texts';

/**
 * One context per combination of the inputs a router reads. A `needs` output
 * takes the texts it is compared with, a set value and an unset value; a
 * `vars` variable takes the texts it is compared with and every switch state.
 * Every input also takes one value that matches none of the others, so the
 * state in which each of its comparisons is false is always visited — even
 * when the compared texts are themselves 'true' and ''.
 */
function inputStates(expression: string): RouterContext[] {
	let states: RouterContext[] = [{}];
	for (const { reference, literals } of routerInputs(
		parseRouterExpression(expression),
	)) {
		const defaults = reference.startsWith('vars.')
			? SWITCH_STATES.filter((state) => state !== undefined)
			: NEEDS_DEFAULTS;
		const values = [...new Set([...literals, ...defaults, UNMATCHED])].map(
			(state) => (state === undefined ? '' : String(state)),
		);
		states = states.flatMap((state) =>
			values.map((value) => ({ ...state, [reference]: value })),
		);
	}
	return states;
}

/** The runner labels a router is evaluated over: those its own matrix can supply. */
function osValuesOf(router: PoolRouter): string[] {
	const domain = osAxisDomain(router);
	return 'labels' in domain && domain.labels.length > 0
		? domain.labels
		: OS_DOMAIN;
}

/**
 * Every (event, input state, os, shard, switch) combination over the labels
 * the router's own matrix can supply, with its result. The input state is
 * applied after the switch, so a router that reads the switch itself is
 * sampled at the values `inputStates` gives it, not at the switch loop's.
 * A router whose matrix cannot be read is evaluated over OS_DOMAIN instead;
 * its caller has already recorded the violation, which fails the test by
 * assertion.
 */
function* outcomes(expression: string, router: PoolRouter, events = EVENTS) {
	for (const event of events) {
		for (const inputs of inputStates(expression)) {
			for (const os of osValuesOf(router)) {
				for (const shard of SHARDS) {
					for (const switchState of SWITCH_STATES) {
						const value = evalMatrixRouter(expression, {
							'github.event_name': event,
							'matrix.os': os,
							'matrix.shard': shard,
							'vars.UNIT_MAC_POOL': switchState,
							...inputs,
						});
						yield { event, os, shard, switchState, inputs, value };
					}
				}
			}
		}
	}
}

/** How many combinations `outcomes` visits for a router over the given events. */
function combinationCount(router: PoolRouter, events: string[]): number {
	return (
		events.length *
		inputStates(router.expression).length *
		osValuesOf(router).length *
		SHARDS.length *
		SWITCH_STATES.length
	);
}

describe('workflow routers — the pool is unreachable on untrusted events', () => {
	test('no router reaches the pool on an untrusted event its workflow declares', () => {
		const offenders: string[] = [];
		const unreadableMatrices: string[] = [];
		let evaluated = 0;
		let prRouters = 0;
		let fedByAMatrix = 0;
		for (const router of poolRouters()) {
			readable(router.expression, `${router.file}:${router.name}`);
			const domain = osAxisDomain(router);
			if ('violation' in domain) {
				unreadableMatrices.push(
					`${router.file}:${router.name}: ${domain.violation}`,
				);
			} else if (domain.labels.length > 0) {
				fedByAMatrix++;
			}
			const untrusted = router.declared.filter((event) =>
				UNTRUSTED_EVENTS.includes(event),
			);
			if (untrusted.includes('pull_request')) prRouters++;
			let visited = 0;
			for (const o of outcomes(router.expression, router, untrusted)) {
				visited++;
				if (namesPool(o.value)) {
					offenders.push(
						`${router.file}:${router.name} ${o.event}/${o.os}/${o.shard} switch=${o.switchState} inputs=${JSON.stringify(o.inputs)}`,
					);
				}
			}
			// The loop visited exactly the combinations it says it does.
			expect(visited, `${router.file}:${router.name} combinations`).toBe(
				combinationCount(router, untrusted),
			);
			evaluated += visited;
		}
		// A router that falls back to matrix.os was evaluated over the labels
		// its own matrix supplies, or the file fails here.
		expect(unreadableMatrices).toEqual([]);
		expect(offenders).toEqual([]);
		// Non-vacuity: PR-triggered workflows' pool routers were really evaluated
		// on their declared untrusted events, and two of them are fed by a
		// matrix axis.
		expect(prRouters).toBeGreaterThanOrEqual(4);
		expect(fedByAMatrix).toBe(2);
		expect(evaluated).toBeGreaterThan(0);
	});

	test('every ci.yml pool route is live only on merge_group', () => {
		// ci.yml declares workflow_dispatch, pull_request and merge_group. Of
		// those, only merge_group may ever resolve to the pool.
		const live = new Map<string, Set<string>>();
		for (const router of poolRouters()) {
			if (router.file !== 'ci.yml') continue;
			readable(router.expression, `${router.file}:${router.name}`);
			for (const o of outcomes(router.expression, router)) {
				if (!namesPool(o.value)) continue;
				if (!live.has(router.name)) live.set(router.name, new Set());
				live.get(router.name)?.add(o.event);
			}
		}
		expect(live.size).toBe(3);
		for (const [name, events] of live) {
			expect([...events], name).toEqual(['merge_group']);
		}
	});

	test('each input a router reads is enumerated at its compared texts, its defaults, and one unmatched value', () => {
		const compared =
			'needs.detect.outputs.use == \'pool\' && fromJSON(\'["self-hosted","Linux","X64"]\') || matrix.os';
		const at = (
			expression: string,
			reference: string,
		): Array<string | number | null | undefined> =>
			inputStates(expression).map((state) => state[reference]);
		// With that text the router would reach the pool, so a sweep that
		// visited only 'true' and '' would miss it.
		expect(at(compared, 'needs.detect.outputs.use')).toEqual([
			'pool',
			'true',
			'',
			UNMATCHED,
		]);
		// When the compared texts ARE the defaults, the unmatched value is what
		// keeps the all-comparisons-false state visited.
		const selfCovering =
			"needs.a.outputs.x == 'true' && needs.b.outputs.y == '' && fromJSON('[\"self-hosted\"]') || matrix.os";
		const states = inputStates(selfCovering);
		const pairs = states.map(
			(state) => `${state['needs.a.outputs.x']}|${state['needs.b.outputs.y']}`,
		);
		// Every combination of the two inputs' values, once each.
		expect(states).toHaveLength(9);
		expect(new Set(pairs).size).toBe(9);
		expect(pairs).toContain(`${UNMATCHED}|${UNMATCHED}`);
		// A variable other than the switch is an input too, at every switch state.
		expect(
			at(
				"vars.OTHER == 'on' && fromJSON('[\"self-hosted\"]') || matrix.os",
				'vars.OTHER',
			),
		).toEqual(['on', '', 'ON', 'off', 'yes', UNMATCHED]);
		expect(inputStates("'ubuntu-latest' || matrix.os")).toEqual([{}]);
	});
});

describe('a router that falls back to matrix.os is fed only by readable, hosted labels', () => {
	test('a sibling matrix that offers the pool is a violation, and would route to it', () => {
		const router = [...poolRouters()].find(
			(candidate) => candidate.name === 'memory-recall-regression',
		);
		expect(
			router,
			'ci.yml memory-recall-regression is a pool router',
		).toBeDefined();
		if (!router) return;
		expect(osAxisDomain(router)).toEqual({ labels: OS_DOMAIN });
		// The premise: this router falls through to matrix.os, so a matrix that
		// offered a label of the pool runners — `self-hosted`, or the plain
		// `macOS` / `ARM64` they also carry — would route a pull_request cell
		// onto it, with the router text unchanged.
		for (const label of [POOL, 'macOS', 'ARM64']) {
			expect(
				evalMatrixRouter(router.expression, {
					'github.event_name': 'pull_request',
					'matrix.os': label,
				}),
				label,
			).toBe(label);
		}
		// The guard: each such matrix is reported. The router is untouched in
		// every case; only the matrix changes.
		const reports = (matrix: unknown, violation: string): void =>
			expect(
				osAxisDomain({ ...router, job: { strategy: { matrix } } }),
				JSON.stringify(matrix),
			).toEqual({ violation });
		const notHosted = (label: string): string =>
			`the os axis can yield ${label}, not a GitHub-hosted label`;
		reports({ os: ['macos-latest', POOL] }, notHosted(POOL));
		// A label of the pool runners that does not spell the pool.
		reports({ os: ['macos-latest', 'ARM64'] }, notHosted('ARM64'));
		reports({ os: ['macOS', 'ubuntu-latest'] }, notHosted('macOS'));
		reports(
			{ os: ['macos-latest'], include: [{ os: POOL }] },
			'the matrix has include or exclude entries',
		);
		reports(
			{ os: `\${{ needs.x.outputs.os || 'ubuntu-latest' }}` },
			'the os axis operand needs.x.outputs.os is not a constant label',
		);
		reports(
			{ shard: [1] },
			'the router falls back to matrix.os but the matrix has no os axis',
		);
		reports(
			{ os: { value: 'ubuntu-latest' } },
			'the os axis is object, not a label or a list of labels',
		);
		reports(
			['ubuntu-latest'],
			'the matrix is not a mapping this test can read',
		);
		reports(
			`\${{ fromJSON(needs.x.outputs.matrix) }}`,
			'the matrix is not a mapping this test can read',
		);
		// A router with a static fallback reads no axis, however hostile the matrix.
		expect(
			osAxisDomain({
				...router,
				expression: "'ubuntu-latest'",
				job: { strategy: { matrix: { os: [POOL] } } },
			}),
		).toEqual({ labels: [] });
	});
});
