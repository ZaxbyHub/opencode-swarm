/**
 * The rejections the kill criterion must make, as DATA.
 *
 * Each row is a way a child run can fail that is NOT a scoped assertion
 * failure in the expected test, so the criterion must reject it: a timeout, a
 * per-test timeout, a termination signal, a spawn error, a null status, a
 * zero status, an import failure, a missing package, no matching test files,
 * a missing file, a broken program, an unexpected error and a syntax error.
 *
 * The rows live HERE, and not in the guards suite, because that suite is
 * already AT FR-006's 500-line cap. A helper is exempt from that cap, and
 * the rows are DATA: the suite keeps the guards themselves.
 *
 * The genuine assertion each row is paired with comes from
 * `tests/helpers/mock-kill-verdicts.ts`.
 */
import { GENUINE_OUTPUT } from './mock-kill-verdicts';
import type { PinRun } from './mock-restore-kill-criterion';

/** A rejection the criterion must make, with the child output it makes it on. */
export type Rejection = [string, Partial<PinRun>];

const GENUINE = GENUINE_OUTPUT;

/**
 * The rows the guards suite MUST exercise, named LITERALLY.
 *
 * The suite iterates the table, so a row DELETED from it would simply not be
 * exercised - and nothing else would say so. The names are pinned
 * independently of the table.
 */
export const EXPECTED_REJECTION_LABELS = [
	'a timeout',
	'a per-test timeout',
	'a termination signal',
	'a spawn error',
	'a null status',
	'a zero status',
	'an import failure',
	'a missing package',
	'no matching test files',
	'a missing file',
	'a broken program',
	'an unexpected error',
	'a syntax error',
];

/**
 * The FIELDS each row MUST carry, by label.
 *
 * A row that carried an EXTRA field - an added rejection - would still be
 * rejected by the criterion, for the wrong reason, so the field set is
 * pinned.
 */
export const EXPECTED_REJECTION_KEYS: Record<string, string[]> = {
	'a timeout': ['output'],
	'a per-test timeout': ['output'],
	'a termination signal': ['output', 'signal'],
	'a spawn error': ['error', 'output'],
	'a null status': ['output', 'status'],
	'a zero status': ['output', 'status'],
	'an import failure': ['output'],
	'a missing package': ['output'],
	'no matching test files': ['output'],
	'a missing file': ['output'],
	'a broken program': ['output'],
	'an unexpected error': ['output'],
	'a syntax error': ['output'],
};

/**
 * The STIMULUS each row MUST carry, by label.
 *
 * The field set alone does not bind a row to its guard: SIX of the rows
 * carry only `output`, so a row that carried another row's payload would
 * have the SAME field set and would still be rejected - by the SAME guard,
 * and for the wrong reason. Each row is therefore bound to the text that
 * distinguishes its own stimulus, and the check requires that it carries
 * NO other row's stimulus either.
 */
export const EXPECTED_REJECTION_STIMULI: Record<string, string> = {
	'a timeout': 'timed out after 120000ms',
	'a per-test timeout': 'timeout of 5000ms',
	'a termination signal': '"signal":"SIGTERM"',
	'a spawn error': '"error":"spawnSync ETIMEDOUT"',
	'a null status': '"status":null',
	'a zero status': '"status":0',
	'an import failure': 'Cannot find module',
	'a missing package': 'Cannot find package',
	'no matching test files': 'did not match any test files',
	'a missing file': 'ENOENT',
	'a broken program': 'Unhandled error between tests',
	'an unexpected error': 'error: Unexpected token',
	'a syntax error': 'SyntaxError',
};

export const REJECTIONS: Rejection[] = [
	['a timeout', { output: `timed out after 120000ms\n${GENUINE}` }],
	['a per-test timeout', { output: `timeout of 5000ms\n${GENUINE}` }],
	['a termination signal', { signal: 'SIGTERM', output: GENUINE }],
	['a spawn error', { error: 'spawnSync ETIMEDOUT', output: GENUINE }],
	['a null status', { status: null, output: GENUINE }],
	['a zero status', { status: 0, output: GENUINE }],
	[
		'an import failure',
		{ output: `Cannot find module '../../helpers/x'\n${GENUINE}` },
	],
	[
		'a missing package',
		{ output: `Cannot find package 'proper-lockfile'\n${GENUINE}` },
	],
	[
		'no matching test files',
		{ output: `did not match any test files\n${GENUINE}` },
	],
	['a missing file', { output: `ENOENT\n${GENUINE}` }],
	['a broken program', { output: `Unhandled error between tests\n${GENUINE}` }],
	[
		'an unexpected error',
		// The startup record is separated from the named failure by an earlier
		// RESULT line, so the failure's own block carries exactly one error
		// header: without the separator the block is ambiguous, and the
		// ambiguity guard - not the unexpected-error rule - would be what
		// rejected the run.
		{
			output: `error: Unexpected token\n(pass) an earlier test [0.10ms]\n${GENUINE}`,
		},
	],
	['a syntax error', { output: `SyntaxError\n${GENUINE}` }],
];
