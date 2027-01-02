import { getProjectDb } from '../../src/db/project-db.js';

/**
 * Issue #4293: legacy shadow import on a fresh DB requires a deny ledger.
 * Tests that exercise surviving import mechanics seed an explicit empty ledger.
 */
export function seedEmptyDenyLedger(directory: string): void {
	getProjectDb(directory).run(
		`INSERT OR REPLACE INTO coordination_state
		 (namespace, entity_key, revision, generation, status, payload, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		[
			'scope-binding-deny',
			'deny-ledger',
			1,
			1,
			'ok',
			JSON.stringify({ version: 1, entries: {} }),
			'2026-01-01T00:00:00.000Z',
		],
	);
}
