import { isDeepStrictEqual } from 'node:util';
import { withImmediateTransaction } from './durability.js';
import { getProjectDb } from './project-db.js';
import { loadDatabaseCtor } from './sqlite-loader.js';

/** State of one plan or its sessions, by primary key; children come first. */
const CLOSED_STATE_TABLES: Record<string, string[]> = {
	qa_gate_profile_identity: ['identity_hash'],
	qa_gate_profile: ['id'],
	qa_gate_session_override: ['session_id'],
	task_checkpoint_receipt: ['plan_identity_hash', 'task_id'],
	phase_report: ['kind', 'phase'],
	coordination_state: ['namespace', 'entity_key'],
};
/** Rows that never go: background work, and a profile that a newer row uses. */
const KEPT_ROWS: Record<string, string> = {
	qa_gate_profile: 'id IN (SELECT profile_id FROM qa_gate_profile_identity)',
	coordination_state: "namespace LIKE 'background.%'",
};
/** Compared with the row: a changed profile keeps the identity that finds it. */
const LINKED_ROW: Record<string, string> = {
	qa_gate_profile_identity:
		'SELECT * FROM qa_gate_profile WHERE id = (SELECT profile_id FROM qa_gate_profile_identity WHERE identity_hash = ?)',
};

/**
 * Delete each session-state row that the archived copy also has, with the same
 * content. The comparison and the delete are one immediate transaction, so a
 * row that another session wrote after the archive stays. Returns their number.
 */
export function clearArchivedSessionState(
	directory: string,
	archiveFile: string,
): number {
	const db = getProjectDb(directory);
	const archived = new (loadDatabaseCtor())(archiveFile, { readonly: true });
	let changed = 0;
	try {
		withImmediateTransaction(db, 'full', () => {
			for (const [table, key] of Object.entries(CLOSED_STATE_TABLES)) {
				const where = key.map((column) => `${column} = ?`).join(' AND ');
				const row = `SELECT * FROM ${table} WHERE ${where}`;
				const keys = db
					.query<Record<string, string | number>, []>(
						`SELECT ${key.join(', ')} FROM ${table} WHERE NOT (${KEPT_ROWS[table] ?? '0'})`,
					)
					.all();
				for (const entry of keys) {
					const id = key.map((column) => entry[column]);
					const content = (source: typeof db) =>
						[row, LINKED_ROW[table]].map((sql) =>
							sql ? source.query(sql).get(...id) : null,
						);
					if (isDeepStrictEqual(content(db), content(archived))) {
						db.run(`DELETE FROM ${table} WHERE ${where}`, id);
					} else changed += 1;
				}
			}
		});
	} finally {
		archived.close();
	}
	return changed;
}
