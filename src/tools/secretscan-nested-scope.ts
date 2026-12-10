/**
 * Nested-checkout scope disclosure shared by every consumer of a directory
 * secretscan result (clarify-preflight-readiness).
 *
 * Deliberately a LEAF module (type-only import of the scanner): several
 * suites replace `./secretscan` with `mock.module`, and a value export added
 * there would be missing from those replacements for any consumer that is
 * first loaded after the mock is registered.
 */
import type { SecretscanResult } from './secretscan';

/** Bound on how many nested-checkout paths a directory scan lists. */
export const MAX_NESTED_CHECKOUTS = 25;

/** Normalized nested-checkout scope disclosure of a directory scan. */
export interface NestedCheckoutDisclosure {
	/** Uncapped number of nested checkouts excluded from the scan. */
	count: number;
	/** Bounded list of their relative POSIX paths. */
	paths: string[];
	/** True when `paths` lists fewer entries than `count`. */
	truncated: boolean;
	/** Human-readable scope note; '' when nothing was excluded. */
	note: string;
}

/**
 * Escape control characters (C0, DEL, C1, U+2028/2029) in a path as visible
 * `\xNN` / `\uNNNN` sequences so a hostile directory name (for example one
 * containing a newline) cannot inject extra lines or fake fields into the
 * human-readable note or the persisted evidence array.
 */
export function escapeNestedCheckoutPath(p: string): string {
	let out = '';
	for (const ch of String(p)) {
		const code = ch.codePointAt(0) ?? 0;
		const control =
			code <= 0x1f ||
			(code >= 0x7f && code <= 0x9f) ||
			code === 0x2028 ||
			code === 0x2029;
		if (!control) out += ch;
		else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, '0')}`;
		else out += `\\u${code.toString(16).padStart(4, '0')}`;
	}
	return out;
}

/**
 * Normalize a directory scan's nested-checkout scope fields into one
 * disclosure shared by every consumer (preflight secrets row and the
 * pre_check_batch secretscan gate), so the count, the truncation flag, and
 * the wording cannot drift between them. A legacy result without
 * `nested_checkouts_count` falls back to the listed length; the count can
 * never be reported lower than the number of listed paths.
 */
export function describeNestedCheckouts(
	result: Pick<
		SecretscanResult,
		'nested_checkouts' | 'nested_checkouts_count' | 'nested_checkouts_truncated'
	>,
): NestedCheckoutDisclosure {
	// Sanitized once here so the note and the evidence array stay consistent.
	const paths = Array.isArray(result.nested_checkouts)
		? result.nested_checkouts.map(escapeNestedCheckoutPath)
		: [];
	const reported =
		typeof result.nested_checkouts_count === 'number' &&
		Number.isInteger(result.nested_checkouts_count) &&
		result.nested_checkouts_count >= 0
			? result.nested_checkouts_count
			: 0;
	const count = Math.max(reported, paths.length);
	const truncated =
		result.nested_checkouts_truncated === true || count > paths.length;
	if (count === 0) return { count, paths, truncated: false, note: '' };
	const more = truncated
		? ` (+${count - paths.length} more, list truncated)`
		: '';
	return {
		count,
		paths,
		truncated,
		note: `${count} nested checkout(s) excluded from selected scope: ${paths.join(', ')}${more}`,
	};
}
