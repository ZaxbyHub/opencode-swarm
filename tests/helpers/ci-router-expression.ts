/**
 * Reader and evaluator for the `runs-on` matrix routers used by the CI
 * workflows.
 *
 * SCOPE — read this before relying on it. This is NOT a general GitHub Actions
 * expression evaluator. It was written for the repo's routers and accepts
 * exactly this much:
 *
 *   - an expression is `outcome || outcome …`, an outcome is `term && term …`;
 *     the split is on the operator text, so an operator-looking string inside a
 *     quoted literal is rejected rather than parsed;
 *   - a term is one of
 *       `github.event_name == '…'`, `matrix.os == '…'`, `vars.NAME == '…'`,
 *       `needs.JOB.outputs.NAME == '…'`, `matrix.shard <= <integer>`, a quoted
 *       literal `'…'`, `fromJSON('[…]')` whose argument is a JSON array with AT
 *       LEAST ONE label and every label a non-empty string (the term pattern
 *       stops at the first `]`, so a label that itself contains `]` is
 *       rejected), or a bare reference to `github.event_name` or `matrix.os`.
 *       A BARE `needs.JOB.outputs.NAME` or `vars.NAME` is refused: its value
 *       would become the runner label, and no enumeration covers the values a
 *       job output or a repository/organization variable can hold;
 *   - nothing else: no grouping parentheses, no function other than a constant
 *     `fromJSON`, no other context, no arithmetic.
 *
 * The WHOLE expression is parsed against that grammar before any of it is
 * evaluated, so an unsupported term is rejected wherever it sits, including
 * behind a conjunct that would short-circuit.
 *
 * Semantics, to the extent GitHub Actions defines them for that grammar:
 * `&&` and `||` return operand values; the first truthy `||` outcome wins; a
 * chain that ends in a true comparison yields `true`; `==` compares the
 * string forms of both sides case-insensitively (GitHub's general mixed-type
 * equality is NOT modelled); an unset value is the empty string for `==` and
 * is cast to 0 in the numeric comparison; the number 0 is falsy. A result of
 * `false` means no outcome was truthy. It does not model coercion beyond this.
 * A value the caller does not put in the context is unset, so a test that
 * wants every state of an input a router reads must enumerate it itself —
 * `routerInputs` lists the `needs` outputs and `vars` variables a router
 * compares, with the texts they are compared with.
 */

export type RouterValue = string | string[] | boolean | number;

export interface RouterContext {
	'github.event_name'?: string;
	'matrix.os'?: string;
	'matrix.shard'?: number | null;
	[key: string]: string | number | null | undefined;
}

/**
 * The expression inside a `${{ … }}` wrapper, or '' when absent. The `s` flag
 * matters: without it a router written across several lines does not match and
 * would read as "no expression at all".
 */
export function expressionOf(runsOn: string): string {
	const match = /^\$\{\{(.*)\}\}$/s.exec(runsOn.trim());
	return match ? match[1].trim() : '';
}

const COMPARED_REFERENCE =
	'(?:github\\.event_name|matrix\\.os|vars\\.[A-Za-z_][A-Za-z0-9_]*|needs\\.[A-Za-z0-9_-]+\\.outputs\\.[A-Za-z0-9_-]+)';
/**
 * A reference that may stand alone as a term's value: one whose every value
 * the sweep enumerates itself (an event name, or the job's own axis). A bare
 * variable or job output is not among them: nothing bounds what it holds.
 */
const BARE_REFERENCE = '(?:github\\.event_name|matrix\\.os)';
/** Every term form accepted, anchored to the whole term. */
const TERM = new RegExp(
	`^(?:${COMPARED_REFERENCE} == '[^']*'|matrix\\.shard <= \\d+|fromJSON\\('\\[[^'\\]]*\\]'\\)|'[^']*'|${BARE_REFERENCE})$`,
);
const EQUALS = new RegExp(`^(${COMPARED_REFERENCE}) == '([^']*)'$`);
const AT_MOST = /^matrix\.shard <= (\d+)$/;
const LABEL_SET = /^fromJSON\('(\[[^'\]]*\])'\)$/;
const LITERAL = /^'([^']*)'$/;
const REFERENCE = new RegExp(`^(${BARE_REFERENCE})$`);

/**
 * Parse a `runs-on` expression into its `||` outcomes, each a list of `&&`
 * terms. Throws unless every term of every outcome is inside the grammar —
 * including a `fromJSON` argument that is not well-formed JSON, not an array,
 * empty, or not composed solely of non-empty strings, wherever that term sits,
 * and a bare `needs` output or variable: its value would become the runner
 * label, a domain no enumeration of compared texts can cover.
 */
export function parseRouterExpression(expression: string): string[][] {
	// Whitespace around an operator is insignificant, including the line breaks
	// and indentation of a router written across several lines.
	return expression.split(/\s*\|\|\s*/).map((outcome) =>
		outcome.split(/\s*&&\s*/).map((term) => {
			if (!TERM.test(term)) {
				throw new Error(`unsupported router term: ${term}`);
			}
			const labelSet = LABEL_SET.exec(term);
			if (labelSet) parseLabelSet(labelSet[1]);
			return term;
		}),
	);
}

/** A `fromJSON('[…]')` argument must be a non-empty JSON array of non-empty strings. */
function parseLabelSet(argument: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(argument) as unknown;
	} catch {
		throw new Error(
			`unsupported router term: fromJSON('${argument}') is not valid JSON`,
		);
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length === 0 ||
		parsed.some((label) => typeof label !== 'string' || label.length === 0)
	) {
		throw new Error(
			`unsupported router term: fromJSON('${argument}') is not a label set`,
		);
	}
	return parsed as string[];
}

function evalTerm(term: string, ctx: RouterContext): RouterValue {
	const equals = EQUALS.exec(term);
	if (equals) {
		// An unset repository variable is the empty string.
		return (
			String(ctx[equals[1]] ?? '').toLowerCase() === equals[2].toLowerCase()
		);
	}
	const atMost = AT_MOST.exec(term);
	// GitHub casts a missing value to 0 in a numeric comparison.
	if (atMost) return Number(ctx['matrix.shard'] ?? 0) <= Number(atMost[1]);
	const labelSet = LABEL_SET.exec(term);
	if (labelSet) return parseLabelSet(labelSet[1]);
	const literal = LITERAL.exec(term);
	if (literal) return literal[1];
	const reference = REFERENCE.exec(term);
	// The raw value, so that the number 0 stays falsy as it is on GitHub.
	if (reference) return (ctx[reference[1]] ?? '') as RouterValue;
	throw new Error(`unsupported router term: ${term}`);
}

function evalOutcome(
	terms: readonly string[],
	ctx: RouterContext,
): RouterValue | false {
	let last: RouterValue = true;
	for (const term of terms) {
		const value = evalTerm(term, ctx);
		if (!value) return false;
		last = value;
	}
	return last;
}

/**
 * Evaluate one `runs-on` expression. Throws on any term outside the grammar,
 * wherever it sits.
 */
export function evalMatrixRouter(
	expression: string,
	ctx: RouterContext,
): RouterValue | false {
	const outcomes = parseRouterExpression(expression);
	for (const terms of outcomes) {
		const value = evalOutcome(terms, ctx);
		if (value !== false) return value;
	}
	return false;
}

const INPUT_REFERENCE =
	/^(?:needs\.[A-Za-z0-9_-]+\.outputs\.[A-Za-z0-9_-]+|vars\.[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * Every `needs.JOB.outputs.NAME` and `vars.NAME` a router compares — named
 * once and sorted, each with the quoted texts it is compared with. A test
 * that must not let a router reach the pool for ANY value of those inputs
 * enumerates, per input, its compared texts, a default set, and one value
 * that matches none of them; a bare `needs` output or variable is refused by
 * the grammar, so this is every input a router can read.
 */
export function routerInputs(
	outcomes: readonly (readonly string[])[],
): Array<{ reference: string; literals: string[] }> {
	const literals = new Map<string, Set<string>>();
	for (const terms of outcomes) {
		for (const term of terms) {
			const equals = EQUALS.exec(term);
			const reference = equals?.[1] ?? '';
			if (!INPUT_REFERENCE.test(reference)) continue;
			if (!literals.has(reference)) literals.set(reference, new Set());
			if (equals) literals.get(reference)?.add(equals[2]);
		}
	}
	return [...literals]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([reference, texts]) => ({ reference, literals: [...texts] }));
}

/** True when a router result names the pool. GitHub matches labels without regard to case. */
export function namesPool(value: RouterValue | false): boolean {
	const labels = Array.isArray(value)
		? value
		: typeof value === 'string'
			? value.split(',')
			: [];
	return labels.some((label) => label.trim().toLowerCase() === 'self-hosted');
}

/**
 * Every label a matrix-axis expression can yield, each named once, or the
 * first text that is not one of the forms this reader admits. An axis
 * expression may use grouping parentheses, which the router grammar refuses,
 * so this does not parse structure: it REMOVES every admitted form and
 * reports whatever is left as unreadable. Admitted, and nothing else: a
 * `fromJSON('[…]')` label set (collected), a comparison `REF == '…'`,
 * `matrix.shard <= N`, a quoted label `'…'` (collected), grouping parentheses
 * and the `&&`/`||` operators. A function wrapped around a collected label
 * set, a bare reference, a comma or any other call leaves text behind, as does
 * a NUL byte, which would otherwise vanish among the separators. It is not a
 * syntax check: admitted forms in an order GitHub would reject leave nothing
 * behind. The labels are an over-approximation: one counts whichever branch
 * it sits in.
 */
const LABEL_SET_GLOBAL = /fromJSON\('(\[[^'\]]*\])'\)/g;
const ANY_EQUALS = new RegExp(`(${COMPARED_REFERENCE})\\s*==\\s*'[^']*'`, 'g');
const ANY_AT_MOST = /matrix\.shard\s*<=\s*\d+/g;
const ANY_LITERAL = /'([^']*)'/g;
/** Stands in for a label set already collected: a byte no expression can contain. */
const COLLECTED = '\u0000';
const SEPARATORS = new RegExp(`${COLLECTED}|[()\\s]|&&|\\|\\|`, 'g');

export function axisLabelOperands(
	expression: string,
): { labels: string[] } | { unreadable: string } {
	// The stand-in must not be forgeable from the input.
	if (expression.includes(COLLECTED)) return { unreadable: 'a NUL byte' };
	const labels = new Set<string>();
	let unreadable: string | undefined;
	const rest = expression.replace(
		LABEL_SET_GLOBAL,
		(whole, argument: string) => {
			try {
				for (const label of parseLabelSet(argument)) labels.add(label);
			} catch {
				unreadable = whole;
			}
			return ` ${COLLECTED} `;
		},
	);
	if (unreadable !== undefined) return { unreadable };
	const leftover = rest
		.replace(ANY_EQUALS, ' ')
		.replace(ANY_AT_MOST, ' ')
		.replace(ANY_LITERAL, (_whole, label: string) => {
			labels.add(label);
			return ' ';
		})
		.replace(SEPARATORS, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return leftover === ''
		? { labels: [...labels] }
		: { unreadable: leftover.slice(0, 120) };
}
