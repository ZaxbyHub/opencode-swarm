/**
 * Stage B round-2 pins for stripBashRedirects (#4082 follow-up): the named
 * handle grammar, the `>(`/`<(` target body, and ANSI-C quoting inside it.
 * Exact stripped text, so a handle or body read too wide or too narrow shows.
 *
 * What each group fails under (a mutant of shell-redirect-strip.ts):
 * - handle names: a name pattern with a digit first (`{1}`), without the
 *   underscore first, without digits after the first character;
 * - body quotes: dcProcessSubstitutionEnd ignoring `"`, a backslash, `$'`,
 *   or an unclosed body ending anywhere but the text's end;
 * - targets: only `>(` or only `<(` read as a redirection target;
 * - ANSI-C target: dcWordEnd without the `$'` arm.
 */
import { describe, expect, test } from 'bun:test';
import { stripBashRedirects } from '../../../../src/hooks/guardrails/shell-redirect-strip';

const words = (text: string) => text.trim().split(/\s+/);

const CASES: [string, string[]][] = [
	// a name is a letter or `_`, then letters, digits and `_`
	['a {1}>f b', ['a', '{1}', 'b']],
	['a {1x}>f b', ['a', '{1x}', 'b']],
	['a {}>f b', ['a', '{}', 'b']],
	['a {x-y}>f b', ['a', '{x-y}', 'b']],
	['a {_fd}>f b', ['a', 'b']],
	['a {x1}>f b', ['a', 'b']],
	['a {x_1}<&- b', ['a', 'b']],
	['a {A9z}>>log b', ['a', 'b']],
	// quotes, escapes and ANSI-C spans inside a `>(` body hide its `)`
	['a > >(echo ")"; x) b', ['a', 'b']],
	['a > >(echo \\); x) b', ['a', 'b']],
	["a > >(echo $'\\')'; x) b", ['a', 'b']],
	["a > >(echo $'\\\\'; x) b", ['a', 'b']],
	['a > >(echo "\\")"; x) b', ['a', 'b']],
	// the body nests
	['a > >(f (g (h)) i) b', ['a', 'b']],
	// an unclosed body runs to the end of the text, nothing after it stays
	['a b > >(cat c d', ['a', 'b']],
	// the `<(` form is a target too
	['a < <(cat) b', ['a', 'b']],
	['a <> >(cat x) b', ['a', 'b']],
	['a 2> >(cat) b', ['a', 'b']],
	// an ANSI-C quoted target word with a blank and an escaped quote
	["a >$'x\\' y' b", ['a', 'b']],
	["a > $'p q' b", ['a', 'b']],
	// a plain process substitution argument stays
	['a >(cat x) b', ['a', '>(cat', 'x)', 'b']],
];

describe('stripBashRedirects exact reads (round 2)', () => {
	for (const [input, expected] of CASES) {
		test(JSON.stringify(input), () => {
			expect(words(stripBashRedirects(input))).toEqual(expected);
		});
	}
});
