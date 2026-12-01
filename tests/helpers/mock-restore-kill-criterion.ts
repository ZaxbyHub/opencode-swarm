/**
 * The kill criterion for the guidance-mutation battery, and the harness that
 * grades it.
 *
 * A mutation "kills" the pin when the pin FAILS. A failing test is not
 * enough, for two separate reasons:
 *
 *  - an UNRELATED failing test would satisfy a bare `(fail)` check, so the
 *    criterion must name the EXPECTED test;
 *  - an unexpected EXCEPTION inside the named test prints `(fail) <name>` too,
 *    without the pin's own assertion ever having rejected the mutation. The
 *    criterion therefore requires an ASSERTION failure.
 *
 * bun prints the error and its assertion signature ABOVE the `(fail)` line, so
 * the block of output that precedes a `(fail)` line is that test's own output.
 *
 * The harness lives here, beside the criterion, so the criterion can be graded
 * DIRECTLY - by a test that makes the named test throw, and by a test that
 * makes an EARLIER test print something diagnostic-looking - rather than only
 * through the mutations that happen to trip it.
 */

import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalMkdtemp } from './tmpdir';

/** The result of one run of the pin in a child process. */
export type PinRun = {
	status: number | null;
	output: string;
	/** The termination signal, if the child was KILLED (e.g. by the spawn timeout). */
	signal: NodeJS.Signals | null;
	/** A spawn/timeout error, if the child never ran or was cut short. */
	error: string | null;
};

/**
 * The prefix every CUSTOM assertion message in the pin carries. bun prints a
 * custom message INSTEAD of its default form, so a criterion that only knew
 * the default form would miss a pin assertion that carries a message. The pin
 * inlines this literal in its messages; the battery checks the pin source for
 * it, so neither side can drift from the other.
 */
export const PIN_ASSERTION_PREFIX = 'swarm-guidance-pin:';

/**
 * The two forms an assertion diagnostic can take, as bun prints them: bun's
 * DEFAULT form (`expect(x).toContain(y)` prints
 * `error: expect(received).toContain(expected)`) and the pin's own custom
 * messages, which bun prints instead of the default form.
 *
 * A diagnostic must be one of these AT THE START of a line. A line that merely
 * mentions the prefix somewhere is not a diagnostic.
 */
export const ASSERTION_SIGNATURES = [
	'error: expect(',
	`error: ${PIN_ASSERTION_PREFIX}`,
];

/** The files the pin reads, relative to the repository root. */
export const PIN_REL =
	'tests/unit/skills/writing-tests-mock-restore-pin.test.ts';
export const SKILL_REL = '.opencode/skills/writing-tests/SKILL.md';
export const AGENTS_REL = 'AGENTS.md';
export const FRAGMENT_REL =
	'docs/releases/pending/3958-writing-tests-mock-restore-shape.md';
/** The Markdown machinery the pin imports. */
export const MARKDOWN_HELPER_REL =
	'tests/helpers/markdown-guidance-paragraphs.ts';
/** The shared kill-criterion helper, which owns the fragment resolution. */
export const CRITERION_HELPER_REL =
	'tests/helpers/mock-restore-kill-criterion.ts';
/** The temp-dir helper the criterion helper imports. */
export const TMPDIR_HELPER_REL = 'tests/helpers/tmpdir.ts';

/**
 * Every file a mutation or a criterion probe needs in its scratch tree: the
 * pin, the two guidance surfaces, the release fragment, AND the helper the pin
 * imports - without it the pin cannot even load in the scratch tree.
 */
export const RELATIVES = [
	PIN_REL,
	SKILL_REL,
	AGENTS_REL,
	FRAGMENT_REL,
	MARKDOWN_HELPER_REL,
	// The pin imports the shared resolver, so the scratch tree has to carry
	// it — and the temp-dir helper it imports. Without these the pin could
	// not run in the tree at all.
	CRITERION_HELPER_REL,
	TMPDIR_HELPER_REL,
];

/**
 * The test name on a `(fail)` line, or `null` when the line is not a failure
 * result. bun prints `(fail) <describe> > <test name> [0.64ms]`.
 */
export function failingTestName(line: string): string | null {
	const m = /^\(fail\)\s+(.*?)\s*(?:\[[^\]]*\])?$/.exec(line.trim());
	return m ? (m[1] as string) : null;
}

/**
 * Whether a failing test IS the expected test.
 *
 * The name must match EXACTLY, or be the tail of a `describe > test` name.
 * A substring test would accept a decoy whose name merely CONTAINS the
 * expected one — "not AGENTS.md invariant 7 keeps every load-bearing fragment"
 * is a different test that would otherwise be counted as the kill.
 */
export function namesExpectedTest(
	name: string | null,
	testName: string,
): boolean {
	if (name === null) return false;
	return name === testName || name.endsWith(` > ${testName}`);
}

/**
 * The RESULT line (bun's `(pass)` / `(fail)` line) that names `testName`, or
 * null when no such line exists.
 *
 * The name must match EXACTLY, or be the tail of a `describe > test` name —
 * the same rule the kill criterion uses. A fixture that merely checks the
 * output for a `(pass)` or a `(fail)` is satisfied by ANY result line,
 * including a DIFFERENT test's, so binding the check to the name is what makes
 * the precondition real.
 */
export function resultLineFor(
	output: string,
	marker: '(pass)' | '(fail)',
	testName: string,
): string | null {
	for (const line of output.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed.startsWith(marker)) continue;
		const m = /^\((?:pass|fail)\)\s+(.*?)\s*(?:\[[^\]]*\])?$/.exec(trimmed);
		if (m && namesExpectedTest(m[1] as string, testName)) return trimmed;
	}
	return null;
}

/**
 * The output bun printed for the failing test named `testName`: the block of
 * lines that PRECEDES its `(fail)` line, where bun prints the error and its
 * assertion diagnostic. `null` when that test did not fail.
 *
 * The block is cleared at EVERY test-result line, not only at `(fail)` lines.
 * bun prints a failing test's diagnostic BEFORE its `(fail)` line, so the
 * block between the previous result line and this one is this test's own
 * output — and nothing an earlier test printed can leak into it. Clearing at
 * `(pass)` lines only is what makes the attribution exact: a preceding
 * passing test that printed something resembling an assertion diagnostic
 * would otherwise be counted as this test's evidence.
 */
export function failureBlock(output: string, testName: string): string | null {
	let block: string[] = [];
	for (const line of output.split('\n')) {
		const trimmed = line.trim();
		if (trimmed.startsWith('(pass)') || trimmed.startsWith('(fail)')) {
			if (
				trimmed.startsWith('(fail)') &&
				namesExpectedTest(failingTestName(trimmed), testName)
			) {
				return block.join('\n');
			}
			block = [];
			continue;
		}
		block.push(line);
	}
	return null;
}

/**
 * The ASSERTION DIAGNOSTIC lines bun prints after an assertion's `error:`
 * header. An assertion prints a PAIR - `Expected:` and `Received:` (or, for a
 * `not.toThrow`, `Error name:` and `Error message:`). A thrown error prints
 * its header and then its stack, and its MESSAGE may contain anything - so a
 * single `Expected:` line is not enough: the PAIR is required.
 */
const EXPECTED_LINE = /^Expected\b/;
const RECEIVED_LINE = /^Received\b/;
const ERROR_NAME_LINE = /^Error name\b/;
const ERROR_MESSAGE_LINE = /^Error message\b/;

/**
 * The child's output with every ASSERTION DIAGNOSTIC TEXT removed.
 *
 * A process-failure phrase - "timed out", "Unhandled error between tests" -
 * means something different depending on WHERE it appears. In the child's own
 * RECORDS it reports that the child timed out or broke; inside an assertion's
 * diagnostic it is merely the text of an expected value, and an assertion
 * whose expected value says "timed out" is a genuine kill.
 *
 * Only the assertion's OWN text is removed: its `error:` header, and the
 * diagnostic PAIR lines that follow it (`Expected:`/`Received:` or `Error
 * name:`/`Error message:`). Every other line in the block is the child's own
 * record and is KEPT - including a record that follows the header but precedes
 * the result line, and including one that happens to begin with a character
 * bun also uses in its own output.
 *
 * Two earlier versions of this rule were both wrong. The first dropped
 * everything from the header to the end of the block, which erased a child's
 * record along with the diagnostic - so the phrase was never seen and a child
 * that broke was credited with a kill. The second classified lines by their
 * PREFIX, so a child record beginning "- " or "+ " was discarded as though it
 * were part of bun's diff output - the same failure, reached from the other
 * side.
 *
 * The rule is therefore POSITIONAL: the assertion's text is the header plus
 * the run of PAIR lines that follows it. The limit is stated rather than
 * hidden: a child's record that is itself a PAIR line, and sits where the
 * pair run is, would be removed with the diagnostic. That is the same limit
 * the criterion already states for a deliberately crafted exception message.
 */
export function outputWithoutBlock(output: string): string {
	const lines = output.split('\n');
	const kept: string[] = [];
	let block: string[] = [];
	const flush = (): void => {
		kept.push(...withoutDiagnosticText(block));
		block = [];
	};
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.startsWith('(pass)') || trimmed.startsWith('(fail)')) {
			flush();
			continue;
		}
		block.push(line);
	}
	flush();
	return kept.join('\n');
}

/**
 * Whether a line is one of the assertion's diagnostic PAIR lines - the lines
 * that carry the compared VALUES, and therefore the only lines an assertion's
 * own text can appear on.
 */
function isPairLine(trimmed: string): boolean {
	if (EXPECTED_LINE.test(trimmed)) return true;
	if (RECEIVED_LINE.test(trimmed)) return true;
	if (ERROR_NAME_LINE.test(trimmed)) return true;
	if (ERROR_MESSAGE_LINE.test(trimmed)) return true;
	return false;
}

/**
 * The block with the assertion's own text removed and every other line kept.
 * The assertion's text is its header plus the run of PAIR lines that follows
 * it; the run is bounded by the first line that is not a pair line, and that
 * line is the child's own record, so it is kept.
 */
function withoutDiagnosticText(block: string[]): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < block.length) {
		const line = block[i] as string;
		const trimmed = line.trim();
		if (!ASSERTION_SIGNATURES.some((sig) => trimmed.startsWith(sig))) {
			out.push(line);
			i++;
			continue;
		}
		// The header is the assertion's own.
		i++;
		// bun separates the header from its diagnostic with a BLANK line.
		while (i < block.length && block[i]?.trim() === '') i++;
		// The diagnostic is the run of PAIR lines - and nothing after it.
		while (i < block.length && isPairLine(block[i]?.trim() ?? '')) i++;
	}
	return out;
}

/**
 * The child's own STARTUP records: the lines it printed BEFORE any test
 * result and before any assertion header.
 *
 * A startup failure - a module that cannot be resolved, a package that is
 * missing, a test file that does not exist - is reported there, before a
 * single test has run. An ASSERTION's diagnostic, by contrast, is printed
 * under an assertion header, and may legitimately quote the same words: an
 * assertion whose expected value is "ENOENT" says so. So the startup markers
 * are read from the startup records alone, and the rest of the output is not
 * searched for them.
 */
export function startupFailureRecords(output: string): string[] {
	const lines = output.split('\n');
	const boundary = lines.findIndex((line) => {
		const trimmed = line.trim();
		if (trimmed.startsWith('(pass)') || trimmed.startsWith('(fail)')) {
			return true;
		}
		return ASSERTION_SIGNATURES.some((sig) => trimmed.startsWith(sig));
	});
	return boundary === -1 ? lines : lines.slice(0, boundary);
}

/**
 * A kill must be a scoped ASSERTION failure IN THE EXPECTED TEST. A bare
 * "(fail)" is not enough: an unrelated failing test would satisfy it, and so
 * would an unexpected exception inside the named test. A timeout, an import
 * error, a startup failure or a broken program is never a kill.
 */
export function isScopedKill(run: PinRun, expectedTest: string): boolean {
	// The failure marker and the expected test name must appear on the SAME
	// line, and the name must MATCH the expected one - not merely contain it.
	// Checking them independently would count a kill whenever the expected
	// test passed and some OTHER test failed.
	//
	// The match must also be UNIQUE. Two result lines naming the same test
	// are ambiguous - which of them the diagnostic belongs to is not
	// decidable - so an ambiguous output is not credited.
	const failedLines = run.output
		.split('\n')
		.filter((line) => line.trim().startsWith('(fail)'));
	const matching = failedLines.filter((line) =>
		namesExpectedTest(failingTestName(line.trim()), expectedTest),
	);
	const namesTheExpectedTest = matching.length === 1;
	// The child must have TERMINATED NORMALLY, and it must have FAILED. A
	// child that printed the expected failure and then hung until the spawn
	// timeout killed it is NOT a kill: `spawnSync` reports that as a signal
	// (and/or an error), not as a normal exit. Rejecting timeout TEXT alone
	// is not enough. A ZERO status is not a kill either - the run succeeded.
	const terminatedNormally =
		run.signal === null &&
		run.error === null &&
		run.status !== null &&
		run.status !== 0;
	// The process-failure markers are read from the child's own RECORDS - its
	// output with the expected test's own failure block taken out. A real one
	// is the child's, and never the expected value of an assertion, whose
	// words are the assertion's own text.
	const childRecords = outputWithoutBlock(run.output);
	const notATimeout = !/timed out|timeout of/i.test(childRecords);
	// A STARTUP failure is diagnosed from the child's own STARTUP records,
	// not from a search of the whole output: an assertion's own diagnostic
	// may legitimately contain the words "Cannot find module" or "ENOENT", and
	// a search of the whole output would reject a genuine kill over it.
	const startupRecords = startupFailureRecords(run.output);
	const notAStartupFailure = !startupRecords.some((rec) =>
		/Cannot find module|Cannot find package|did not match any test files|ENOENT/.test(
			rec,
		),
	);
	// The program must not have broken: a parse error or an unhandled error
	// between tests is not a kill either. A parse error is a STARTUP failure,
	// but an unhandled error BETWEEN TESTS happens after the first result, so
	// it is read from the child's records.
	const notABrokenProgram =
		!/Unhandled error between tests/i.test(childRecords) &&
		!startupRecords.some((rec) => /error: Unexpected|SyntaxError/.test(rec));
	// The failure must be an ASSERTION failure in the named test. An
	// unexpected exception inside that test prints `(fail) <name>` as well, so
	// the checks above would pass without the pin's assertion ever having
	// rejected the mutation.
	//
	// The assertion evidence must be TIED TO THE REPORTED ERROR. bun prints
	// the `error:` header and THEN the diagnostic, so a diagnostic line that
	// appears BEFORE the header belongs to something else — and a named
	// exception preceded by a diagnostic-shaped line would otherwise be
	// credited as a killed mutant.
	const block = failureBlock(run.output, expectedTest);
	const lines = block?.split('\n') ?? [];
	const headerIndex = lines.findIndex((line) =>
		ASSERTION_SIGNATURES.some((sig) => line.trim().startsWith(sig)),
	);
	const isAssertionFailure = headerIndex >= 0;
	// The diagnostic must be ATTRIBUTABLE to the named test. bun prints a
	// failing test's diagnostic between the previous RESULT line and its own,
	// so the per-test boundary says whose output it is. bun stopped printing
	// the result line of a PASSING test in 1.3.14, and the repository's
	// engines allow that version: without the boundary, an earlier test's
	// diagnostic and the named test's own error end up in the SAME block, and
	// the earlier one's assertion-shaped PAIR would be credited to the named
	// test — a FALSE KILL. So when the block carries MORE THAN ONE error
	// header, the output cannot say which test produced which diagnostic, and
	// NO kill is credited: an ambiguous attribution is not evidence.
	const errorHeaders = lines.filter((line) =>
		line.trim().startsWith('error: '),
	);
	const attributionIsUnambiguous = errorHeaders.length <= 1;
	// bun separates an ASSERTION's diagnostic from its `error:` header with a
	// BLANK LINE, and then prints a PAIR of diagnostic lines. An exception's
	// message is printed under the same header, so a message line that happens
	// to begin with `Expected:` is message text, not a diagnostic - and the
	// PAIR is what an ordinary message will not carry.
	//
	// The scan stops at the end of the diagnostic block: the lines after it
	// are the STACK TRACE, and a stack frame that happens to quote a
	// diagnostic-shaped line is not this test's diagnostic.
	//
	// The limit is stated, not hidden: this criterion is TEXTUAL, so a
	// deliberately crafted exception message reproducing both diagnostic lines
	// would still be read as an assertion.
	let sawBlank = false;
	let hasExpected = false;
	let hasReceived = false;
	let hasErrorName = false;
	let hasErrorMessage = false;
	for (const line of lines.slice(headerIndex + 1)) {
		const t = line.trim();
		if (t === '') {
			sawBlank = true;
			continue;
		}
		if (!sawBlank) break;
		if (EXPECTED_LINE.test(t)) hasExpected = true;
		else if (RECEIVED_LINE.test(t)) hasReceived = true;
		else if (ERROR_NAME_LINE.test(t)) hasErrorName = true;
		else if (ERROR_MESSAGE_LINE.test(t)) hasErrorMessage = true;
		else break;
	}
	const hasDiagnostic =
		(hasExpected && hasReceived) || (hasErrorName && hasErrorMessage);
	return (
		failedLines.length > 0 &&
		namesTheExpectedTest &&
		isAssertionFailure &&
		attributionIsUnambiguous &&
		hasDiagnostic &&
		terminatedNormally &&
		notATimeout &&
		notAStartupFailure &&
		notABrokenProgram
	);
}

/**
 * The pin's test names. A mutation is expected to break ONE of these, so both
 * mutation batteries name them the same way.
 */
export const AGENTS_TEST =
	'AGENTS.md invariant 7 keeps every load-bearing fragment';
export const SKILL_TEST =
	'the canonical skill keeps every load-bearing fragment';
export const RULE1_TEST = 'Rule 1 keeps the spread-versus-capture distinction';
export const FRAGMENT_TEST =
	'the release fragment does not misstate the change';

/**
 * A release fragment's text, whichever of its two homes currently holds it.
 *
 * A test must not depend on a pending fragment staying pending (issue #3745):
 * once a release consumes the fragment, the pull request that materializes
 * the release deletes it from `docs/releases/pending/`, and the manifest of
 * that release claims it by path and names the archived release body that
 * carries the same text. So: the pending file while it exists; otherwise the
 * custom-release-notes block of the archived body named by the manifest that
 * claims it (the block between the two marker comments, which holds the
 * consumed fragments' text as it was pending, without the release tool's own
 * comment markers and changelog section). If neither is there, this throws
 * rather than letting a pin pass on nothing.
 *
 * The PENDING file is the sole authority while it exists: a manifest that
 * claims the same slug does not take precedence over it. When several
 * releases claim the fragment, the NEWEST tag wins.
 *
 * Issue #3855 charters a repository-wide consumption-aware resolver; this is
 * the narrow instance the release flow needs today, and it is the seam that
 * resolver should absorb.
 */
export function fragmentTextOrArchive(repo: string, rel: string): string {
	const pending = join(repo, rel);
	if (existsSync(pending)) return readFileSync(pending, 'utf-8');
	const manifests = join(repo, 'docs/releases', 'manifests');
	if (existsSync(manifests)) {
		// The manifests are walked in DESCENDING TAG order and the scan
		// STOPS at the first claim, so the common case — the newest release
		// claims the fragment — costs one file read. The order is computed
		// NUMERICALLY, so `v1.10.0` is newer than `v1.9.0`. This is the rule
		// the repository's own consumption-aware resolver uses
		// (tests/unit/docs/ci-2552-fragments-closed-state.test.ts): a
		// fragment consumed more than once is carried by the latest release,
		// and a name-blind scan of the release bodies would let unrelated
		// history satisfy a pin.
		const entries = readdirSync(manifests)
			.filter((entry) => entry.endsWith('.json'))
			.map((entry) => ({ entry, order: tagOrder(entry) }))
			.sort((a, b) => b.order - a.order);
		for (const { entry } of entries) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(join(manifests, entry), 'utf-8'));
			} catch {
				continue;
			}
			const manifest = parsed as {
				tag?: unknown;
				fragments?: Array<{ path?: unknown }>;
			};
			if (typeof manifest.tag !== 'string') continue;
			const claimed = (manifest.fragments ?? []).some(
				(fragment) => fragment.path === rel,
			);
			if (!claimed) continue;
			// This is the NEWEST claiming release, and it is the only one
			// consulted: if its materialized body is missing the resolution
			// FAILS CLOSED rather than falling back to an older release,
			// whose body may no longer carry the fragment's text.
			const archived = join(repo, 'docs/releases', `${manifest.tag}.md`);
			if (!existsSync(archived)) break;
			return customReleaseNotes(readFileSync(archived, 'utf-8'));
		}
	}
	throw new Error(
		`${rel} is neither pending nor claimed by a release manifest`,
	);
}

/**
 * Parse `v?X.Y.Z` into a comparable number; an unparseable tag sorts lowest.
 *
 * The manifest FILE is named for its tag (`v7.205.19.json`), so the same
 * order works for a file name and for a tag.
 */
function tagOrder(tag: string): number {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\.json)?$/.exec(tag);
	if (!match) return -1;
	return (
		Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3])
	);
}

const NOTES_START = '<!-- custom-release-notes:start -->';
const NOTES_END = '<!-- custom-release-notes:end -->';

/** The custom-release-notes block of a release body, or the body if unmarked. */
function customReleaseNotes(body: string): string {
	const start = body.indexOf(NOTES_START);
	if (start === -1) return body;
	const end = body.indexOf(NOTES_END, start + NOTES_START.length);
	if (end === -1) return body;
	return body
		.slice(start + NOTES_START.length, end)
		.replace(/^\n+/, '')
		.replace(/\n+$/, '');
}

/** The current content of every file a mutation needs. */
export function readSurfaces(repo: string): Map<string, string> {
	const files = new Map<string, string>();
	for (const rel of RELATIVES) {
		files.set(
			rel,
			rel === FRAGMENT_REL
				? fragmentTextOrArchive(repo, rel)
				: readFileSync(join(repo, rel), 'utf-8'),
		);
	}
	return files;
}

/**
 * The files whose content a mutation ACTUALLY changed.
 *
 * A battery leg declares the files it edits. The comparison is made against
 * the leg's own before-image, so a leg that edits nothing is not credited with
 * a catch, and an edit to a file the leg does not claim is caught rather than
 * slipping by unremarked.
 *
 * The comparison runs over the UNION of the two key sets, so a DELETED entry
 * is reported too: a leg that removed a file from the map would otherwise
 * leave no trace in the after-image, and `buildScratch` would write the
 * missing entry as an empty file.
 */
export function changedFiles(
	before: Map<string, string>,
	after: Map<string, string>,
): string[] {
	const keys = new Set([...before.keys(), ...after.keys()]);
	return [...keys].filter((rel) => after.get(rel) !== before.get(rel));
}

/**
 * The outcome of running ONE mutation leg.
 */
export interface LegRun {
	/** The files the leg actually changed. */
	changed: string[];
	/**
	 * Why the leg was REJECTED, or null when it was accepted. A leg that does
	 * not edit exactly the files it declares is rejected.
	 */
	rejected: string | null;
	/**
	 * The child's run. It is ABSENT when the leg was rejected, because the
	 * pin is never invoked for a leg that does not edit what it claims.
	 */
	run?: PinRun;
	/** The scratch tree, when one was built. */
	scratch: string;
}

/**
 * Run ONE mutation leg: apply it, check that it edited EXACTLY the files it
 * declares, and only then run the pin.
 *
 * The file-binding check lives HERE rather than in each battery's loop, so
 * that a single control can exercise the RUNNER and pin the check itself. A
 * check that only the batteries call can be deleted from them and nothing
 * notices; a check the runner performs — and that a control exercises by
 * calling the runner — cannot.
 */
export function runMutationLeg(
	leg: {
		expectChangedFiles?: string[];
		apply: (files: Map<string, string>) => void;
		/**
		 * An OPTIONAL assertion about what the edit DID, beyond the pin
		 * failing. It runs HERE, where the mutated files are in hand, so it
		 * reads the ACTUAL content rather than a value the leg captured:
		 * a leg that reconstructed the expected value satisfied its own
		 * check.
		 */
		expectApplied?: (files: Map<string, string>) => void;
	},
	repo: string,
): LegRun {
	const files = readSurfaces(repo);
	const before = new Map(files);
	leg.apply(files);
	// The leg's own check about what its edit DID runs here, where the
	// mutated files are in hand. A driver that never called it would leave
	// every leg passing, so a shipped test proves the call happens.
	leg.expectApplied?.(files);
	const changed = changedFiles(before, files);
	const expected = leg.expectChangedFiles ?? [];
	// The ORDER is incidental on BOTH sides. The contract is that the leg's
	// DECLARED set equals the set it actually changed, and the control in
	// tests/helpers/mock-restore-file-binding.ts states exactly that.
	// Comparing POSITIONS would reject a leg that declares the same files in
	// a different order; comparing only the LENGTHS would accept a leg that
	// declares different files of the same count. The SETS are compared.
	const changedSet = [...changed].sort();
	const expectedSet = [...expected].sort();
	if (
		changedSet.length !== expectedSet.length ||
		changedSet.some((rel, index) => rel !== expectedSet[index])
	) {
		return {
			changed,
			rejected: `the leg changed ${JSON.stringify(changed)}, not ${JSON.stringify(expected)}`,
			scratch: '',
		};
	}
	const scratch = buildScratch(files);
	return { changed, rejected: null, scratch, run: runPin(scratch) };
}

/**
 * A scratch tree mirroring the repository's relative layout, holding the given
 * content for each file. The pin resolves the surfaces relative to
 * `process.cwd()`, so the child runs with this tree as its working directory.
 */
export function buildScratch(files: Map<string, string>): string {
	const root = canonicalMkdtemp('pin-mutation-');
	for (const rel of RELATIVES) {
		const dest = join(root, rel);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, files.get(rel) ?? '', 'utf-8');
	}
	return root;
}

/**
 * The seam through which the child pin is launched.
 *
 * It exists so that a control can COUNT the launches. The returned object
 * alone cannot distinguish a runner that refused a leg from one that launched
 * the pin and then discarded the result — a mutant that does exactly that
 * passes every assertion on the returned value.
 */
export const _internals = {
	/**
	 * The ACTUAL subprocess boundary, BELOW the launch seam.
	 *
	 * It exists so a control can observe a child start independently of the
	 * launch seam. Counting only through the seam cannot see a runner that
	 * launches the child by another route, and such a runner goes unnoticed
	 * by a control that watches the seam alone — the twelfth test engineer
	 * found exactly that: a runner that launched the pin for a REJECTED leg
	 * and discarded the result, with the launch routed around the seam, left
	 * every shipped suite green.
	 */
	spawn(
		command: string,
		args: readonly string[],
		options: {
			cwd: string;
			encoding: 'utf-8';
			stdio: ['ignore', 'pipe', 'pipe'];
			timeout: number;
		},
	): {
		status: number | null;
		signal: NodeJS.Signals | null;
		error?: Error;
		stdout: string | null;
		stderr: string | null;
	} {
		return spawnSync(command, args as string[], options);
	},
	launch(root: string): PinRun {
		const child = _internals.spawn(
			'bun',
			['test', './tests/unit/skills/writing-tests-mock-restore-pin.test.ts'],
			{
				cwd: root,
				encoding: 'utf-8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 120000,
			},
		);
		return {
			status: child.status,
			output: `${child.stdout ?? ''}\n${child.stderr ?? ''}`,
			signal: child.signal,
			error: child.error ? String(child.error.message ?? child.error) : null,
		};
	},
};

/**
 * Record that a leg RAN, and only if its body completed.
 *
 * The body REPORTS whether it completed, so a body that returned early - not
 * only one that threw - leaves the set untouched. The ordering is the point,
 * so it lives here, where all three batteries can reach it and a control can
 * exercise it.
 */
export function markLegRan(
	executed: Set<string>,
	label: string,
	body: () => boolean,
): void {
	if (body() === true) executed.add(label);
}

/**
 * Every declared leg RAN, and no other leg did.
 *
 * A body that was skipped, or a leg that was replaced by a duplicate of
 * another one, leaves the set short or wrong, and the comparison says so.
 */
export function assertEveryLegRan(
	executed: Set<string>,
	labels: string[],
): void {
	expect([...executed].sort()).toEqual([...labels].sort());
}

/** Run the pin in a child process against the given scratch tree. */
export function runPin(root: string): PinRun {
	return _internals.launch(root);
}
