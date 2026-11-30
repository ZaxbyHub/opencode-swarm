import { describe, expect, test } from 'bun:test';
import {
	axisLabelOperands,
	evalMatrixRouter,
	expressionOf,
	namesPool,
	parseRouterExpression,
	type RouterContext,
	type RouterValue,
	routerInputs,
} from '../../../helpers/ci-router-expression';

/*
 * The router evaluator (tests/helpers/ci-router-expression.ts), on its own.
 * ci-unit-matrix-router.test.ts evaluates the repository's routers with it;
 * this file pins what the evaluator itself does: what it refuses, the GitHub
 * semantics the truth table relies on, and the three readers the matrix pins
 * are built on — routerInputs, axisLabelOperands and namesPool.
 */

const MAC_POOL_LABELS = ['self-hosted', 'macOS', 'ARM64'];

/** The evaluator refuses this expression outright. */
function refuses(
	expression: string,
	ctx: RouterContext = {},
	message = 'unsupported router term',
): void {
	expect(() => evalMatrixRouter(expression, ctx), expression).toThrow(message);
}

/** The evaluator reads this expression and returns exactly this. */
function yields(
	expression: string,
	ctx: RouterContext,
	expected: unknown,
): void {
	expect(() => evalMatrixRouter(expression, ctx), expression).not.toThrow();
	expect(evalMatrixRouter(expression, ctx), expression).toEqual(expected);
}

describe('the evaluator refuses what it cannot read', () => {
	test('unknown terms, contexts and functions throw instead of evaluating', () => {
		refuses("startsWith(matrix.os, 'x') || matrix.os");
		refuses('always() || fromJSON(\'["self-hosted"]\')');
		refuses("matrix.os ~= 'x' || matrix.os");
		// A `needs` reference is a job id, the literal `outputs`, and a name.
		refuses("needs.detect.outputs == 'true' || matrix.os");
		refuses("needs.detect.result.on == 'true' || matrix.os");
		// A bare `needs` output would itself become the runner label, and so
		// would a bare variable: nothing bounds what a job output or a
		// repository or organization variable holds.
		refuses('needs.detect.outputs.on || matrix.os');
		refuses("needs.detect.outputs.on == 'true' && needs.detect.outputs.label");
		refuses('vars.FALLBACK || matrix.os');
		refuses(
			"vars.POOL == 'on' && fromJSON('[\"self-hosted\"]') || vars.FALLBACK",
		);
		refuses('runner.os || matrix.os');
	});

	test('an unsupported term is rejected wherever it sits, even where evaluation would never reach it', () => {
		// Behind a conjunct that is false here: a lazy evaluator would skip it.
		refuses(
			"github.event_name == 'merge_group' && startsWith(matrix.os, 'x') || matrix.os",
			{ 'github.event_name': 'push', 'matrix.os': 'ubuntu-latest' },
		);
		// After an outcome that already wins.
		refuses("'ubuntu-latest' || always()");
		// Grouping parentheses are outside the grammar.
		refuses("(matrix.os == 'x') || matrix.os");
		// Operator-looking text inside a quoted literal breaks the split and
		// is rejected rather than silently re-interpreted.
		refuses("'a && b' || matrix.os");
	});

	test('a fromJSON argument that is not a label set is rejected before any branch is evaluated', () => {
		// Each sits behind an outcome that already wins, so a lazy evaluator
		// would never parse it.
		refuses(
			"'ubuntu-latest' || fromJSON('[not-json]')",
			{},
			"unsupported router term: fromJSON('[not-json]') is not valid JSON",
		);
		for (const argument of ['[]', '[0]', '["", "a"]', '["a", 1]']) {
			refuses(
				`'ubuntu-latest' || fromJSON('${argument}')`,
				{},
				'is not a label set',
			);
		}
		// Not even array-shaped: rejected by the term grammar itself.
		for (const argument of ['{}', '"x"']) {
			refuses(
				`'ubuntu-latest' || fromJSON('${argument}')`,
				{},
				'unsupported router term: fromJSON',
			);
		}
	});

	test('a router written across several lines is still read as an expression', () => {
		const multiLine =
			'${{\n\t\t\tgithub.event_name == \'merge_group\'\n\t\t\t\t&& fromJSON(\'["self-hosted","macOS","ARM64"]\')\n\t\t\t\t|| matrix.os\n\t\t}}';
		// It is read as an expression and parses to exactly what its
		// single-line spelling parses to.
		const singleLine =
			'github.event_name == \'merge_group\' && fromJSON(\'["self-hosted","macOS","ARM64"]\')';
		expect(
			() => parseRouterExpression(expressionOf(multiLine)),
			'the multi-line router is read and parsed',
		).not.toThrow();
		expect(parseRouterExpression(expressionOf(multiLine))).toEqual([
			parseRouterExpression(singleLine)[0],
			['matrix.os'],
		]);
		// With the switch off, the multi-line router falls through.
		yields(
			expressionOf(multiLine),
			{ 'github.event_name': 'pull_request', 'matrix.os': 'ubuntu-latest' },
			'ubuntu-latest',
		);
		expect(expressionOf('${{ matrix.os }}')).toBe('matrix.os');
		expect(expressionOf('ubuntu-latest')).toBe('');
	});
});

describe('GitHub semantics the truth table relies on', () => {
	const expression =
		'github.event_name == \'merge_group\' && vars.UNIT_MAC_POOL == \'on\' && fromJSON(\'["self-hosted","macOS","ARM64"]\') || matrix.os';

	test('comparison is case-insensitive; an unset value is not the compared text', () => {
		yields(
			expression,
			{
				'github.event_name': 'MERGE_GROUP',
				'vars.UNIT_MAC_POOL': 'On',
				'matrix.os': 'ubuntu-latest',
			},
			MAC_POOL_LABELS,
		);
		yields(
			expression,
			{ 'github.event_name': 'merge_group', 'matrix.os': 'ubuntu-latest' },
			'ubuntu-latest',
		);
		// Case-insensitive for a `needs` output too, and unset is not 'true'.
		yields(
			"needs.detect.outputs.on == 'TRUE' || matrix.os",
			{
				'needs.detect.outputs.on': 'true',
				'matrix.os': 'ubuntu-latest',
			},
			true,
		);
		yields(
			"needs.detect.outputs.on == 'true' || matrix.os",
			{
				'matrix.os': 'ubuntu-latest',
			},
			'ubuntu-latest',
		);
	});

	test('a missing matrix value is 0 in a numeric comparison, and a bare reference keeps its type', () => {
		yields(
			'matrix.shard <= 3 || matrix.os',
			{ 'matrix.os': 'ubuntu-latest' },
			true,
		);
		// A numeric 0 is falsy, as on GitHub, not the truthy string "0".
		yields("matrix.os || 'fallback'", { 'matrix.os': 0 }, 'fallback');
		yields("matrix.os || 'fallback'", { 'matrix.os': 2 }, 2);
	});

	test('a chain that ends in a true comparison yields true, which is not a runner label', () => {
		yields(
			"github.event_name == 'push' && matrix.os == 'x'",
			{ 'github.event_name': 'push', 'matrix.os': 'x' },
			true,
		);
		yields("matrix.shard <= 3 || 'ubuntu-latest'", {}, true);
	});

	test('the pool is recognised in any label position, casing, or scalar form', () => {
		// namesPool mirrors GitHub's case-insensitive label matching.
		for (const value of [
			['self-hosted'],
			['Self-Hosted'],
			['linux', 'SELF-HOSTED', 'x64'],
			'self-hosted',
			'macos,self-hosted',
		]) {
			expect(namesPool(value as RouterValue)).toBe(true);
		}
		for (const value of [['ubuntu-latest'], 'macos-latest', true, false]) {
			expect(namesPool(value as RouterValue | false)).toBe(false);
		}
	});
});

describe('the readers the matrix pins are built on', () => {
	test('routerInputs lists every needs output and variable a router compares, with its compared texts', () => {
		expect(
			routerInputs(
				parseRouterExpression(
					"needs.detect.outputs.on == 'true' && fromJSON('[\"self-hosted\"]') || matrix.os",
				),
			),
		).toEqual([{ reference: 'needs.detect.outputs.on', literals: ['true'] }]);
		expect(
			routerInputs(
				parseRouterExpression(
					"needs.b.outputs.y == 'go' || needs.a.outputs.x == '1' || needs.a.outputs.x == 'pool' || matrix.os",
				),
			),
		).toEqual([
			{ reference: 'needs.a.outputs.x', literals: ['1', 'pool'] },
			{ reference: 'needs.b.outputs.y', literals: ['go'] },
		]);
		// A variable counts when it is compared; a bare one is not a term.
		expect(
			routerInputs(
				parseRouterExpression(
					"vars.POOL == 'on' && fromJSON('[\"self-hosted\"]') || matrix.os",
				),
			),
		).toEqual([{ reference: 'vars.POOL', literals: ['on'] }]);
		expect(
			routerInputs(parseRouterExpression("'ubuntu-latest' || matrix.os")),
		).toEqual([]);
	});

	test('a router reading a needs output reaches the pool when the output is true', () => {
		// Why a sweep must enumerate the needs outputs a router reads: with the
		// output unset this router is hosted, and with it true it is not.
		const router =
			'needs.detect.outputs.pool == \'true\' && fromJSON(\'["self-hosted","Linux","X64"]\') || matrix.os';
		const ctx = {
			'github.event_name': 'pull_request',
			'matrix.os': 'ubuntu-latest',
		};
		expect(namesPool(evalMatrixRouter(router, ctx))).toBe(false);
		expect(
			namesPool(
				evalMatrixRouter(router, {
					...ctx,
					'needs.detect.outputs.pool': 'true',
				}),
			),
		).toBe(true);
	});

	test('axisLabelOperands over-approximates an axis and reports what it cannot read', () => {
		// The unit os axis, grouping parentheses included: comparisons select
		// between its two label sets, and a label counts once.
		const axis =
			'(github.event_name == \'merge_group\' || needs.detect-paths.outputs.touches-platform-paths == \'true\') && fromJSON(\'["ubuntu-latest","macos-latest","windows-latest"]\') || fromJSON(\'["ubuntu-latest"]\')';
		expect(axisLabelOperands(axis)).toEqual({
			labels: ['ubuntu-latest', 'macos-latest', 'windows-latest'],
		});
		expect(axisLabelOperands("matrix.shard <= 3 || 'ubuntu-latest'")).toEqual({
			labels: ['ubuntu-latest'],
		});
		// A bare reference, a function, or a broken label set is unreadable.
		expect(axisLabelOperands("needs.x.outputs.os || 'ubuntu-latest'")).toEqual({
			unreadable: 'needs.x.outputs.os',
		});
		expect(axisLabelOperands("vars.OS || 'ubuntu-latest'")).toEqual({
			unreadable: 'vars.OS',
		});
		expect(axisLabelOperands("format('{0}-latest', 'ubuntu') || 'x'")).toEqual({
			unreadable: 'format ,',
		});
		expect(axisLabelOperands("fromJSON('[1]') || 'x'")).toEqual({
			unreadable: "fromJSON('[1]')",
		});
		// A function wrapped around a collected label set leaves its call text
		// behind; the wrapper is not admitted even when its argument looks like
		// a label set.
		expect(
			axisLabelOperands(
				'fromJSON(format(\'["ARM64"]\', fromJSON(\'["ubuntu-latest"]\')))',
			),
		).toEqual({ unreadable: 'fromJSON format ,' });
		// A text compared against is a condition, not a label the axis can yield.
		expect(
			axisLabelOperands(
				"needs.x.outputs.on == 'ubuntu-latest' && fromJSON('[\"ubuntu-latest\"]')",
			),
		).toEqual({ labels: ['ubuntu-latest'] });
		// A label set already collected is not scanned again; any other bare
		// word is unreadable, whoever picks the name.
		expect(
			axisLabelOperands(
				'fromJSON(\'["ubuntu-latest"]\') || LABEL_SET_ALREADY_COLLECTED',
			),
		).toEqual({ unreadable: 'LABEL_SET_ALREADY_COLLECTED' });
	});

	test('axisLabelOperands is not a syntax check, and a NUL byte is unreadable', () => {
		// Admitted forms that GitHub would reject side by side leave nothing
		// behind; this reader reports labels, not validity.
		expect(axisLabelOperands("'ubuntu-latest' 'macos-latest'")).toEqual({
			labels: ['ubuntu-latest', 'macos-latest'],
		});
		expect(axisLabelOperands("('ubuntu-latest') && 'macos-latest' ||")).toEqual(
			{
				labels: ['ubuntu-latest', 'macos-latest'],
			},
		);
		// The stand-in for a collected label set cannot be supplied by the
		// input: a NUL byte is reported, not erased among the separators.
		for (const expression of [
			'\u0000',
			"'ubuntu-latest' || \u0000 || 'self-hosted'",
			'fromJSON(\'["ubuntu-latest"]\') && \u0000',
		]) {
			expect(axisLabelOperands(expression), JSON.stringify(expression)).toEqual(
				{ unreadable: 'a NUL byte' },
			);
		}
	});
});
