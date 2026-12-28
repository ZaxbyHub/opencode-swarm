import * as fsSync from 'node:fs';
import type { GuardrailsConfig } from '../../../src/config/schema';

export function defaultConfig(
	overrides?: Partial<GuardrailsConfig>,
): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 200,
		max_duration_minutes: 30,
		idle_timeout_minutes: 60,
		max_repetitions: 10,
		max_consecutive_errors: 5,
		warning_threshold: 0.75,
		profiles: undefined,
		...overrides,
	};
}

/** Build the toolBefore input shape. */
export function makeInput(
	sessionID = 'test-session',
	tool = 'read',
	callID = 'call-1',
) {
	return { tool, sessionID, callID };
}

/**
 * Circuit-breaker-free config so gate limits don't interfere with individual
 * tool calls. Also explicitly enables shell_audit_log.
 * idle_timeout_minutes is set to 60 (not 0) to prevent the circuit breaker
 * from firing immediately on first call (0 >= 0 would trigger).
 */
export function nullConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 0,
		max_duration_minutes: 0,
		idle_timeout_minutes: 60,
		max_repetitions: 999,
		max_consecutive_errors: 999,
		warning_threshold: 1.0,
		shell_audit_log: true,
		profiles: undefined,
	};
}

/**
 * Read every JSON line from auditPath and parse into objects.
 * Returns an empty array if the file does not exist.
 */
export function readAuditLog(auditPath: string): Record<string, unknown>[] {
	if (!fsSync.existsSync(auditPath)) return [];
	return fsSync
		.readFileSync(auditPath, 'utf-8')
		.split('\n')
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line));
}

/** Count entries of a given type in the audit log. */
export function countEntriesByType(
	entries: Record<string, unknown>[],
	type: string,
): number {
	return entries.filter((e) => e.type === type).length;
}
