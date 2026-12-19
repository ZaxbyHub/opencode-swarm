/**
 * PR #2782 review PRR-001 / #4229 review F-002: strip control characters
 * before interpolating host/config/error-sourced strings into denial Error
 * text or architect advisories. Newlines would forge multi-line
 * plugin-looking output and ESC sequences drive the terminal; control runs
 * collapse to a single space (same policy as model-preflight's
 * sanitizePreflightText).
 */
export function sanitizeDenialText(value: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally matching control chars to strip them
	return value.replace(/[\x00-\x1f\x7f]+/g, ' ');
}
