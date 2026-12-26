/**
 * Per-project SQLite database for opencode-swarm.
 *
 * Owns `.swarm/swarm.db` in each project directory: the single durable
 * substrate of Workstream D (issue #2480). One cached instance per CANONICAL
 * project identity (`canonical-project.ts`): case-varied Windows spellings,
 * trailing separators, and symlinked roots of the same project share one
 * connection. Open failures are typed (`db-errors.ts`), failed migrations are
 * recorded for diagnosis and retried on the next open, and close runs a
 * best-effort WAL checkpoint. The durability-class policy for every table
 * lives in `durability.ts`.
 */

import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeDiagnosticText } from '../scope/path-identity.js';
import { atomicWriteSwarmFileSync } from '../utils/atomic-write.js';
import { collectGarbageBestEffort } from '../utils/bun-compat.js';
import {
	canonicalRootKeyFresh,
	lexicalRootAliasKey,
} from '../utils/canonical-root.js';
import { canonicalExistingFilesystemPath } from '../utils/filesystem-identity.js';
import { warn } from '../utils/logger.js';
import {
	isBlankDirectory,
	looksLikeWindowsDrivePath,
} from '../utils/path-security.js';
import { ProjectDbError } from './db-errors.js';
import { loadDatabaseCtor } from './sqlite-loader.js';

// The `import type { Database }` above is erased at build. The runtime driver is
// resolved by the shared, runtime-portable loader (`./sqlite-loader.ts`): native
// `bun:sqlite` under Bun, a `node:sqlite` adapter under Node (issue #1873 /
// invariant #2). Keeping the resolution lazy (via the loader) also preserves the
// issue #675 guarantee that the bundle has no top-level `bun:` import.

interface Migration {
	version: number;
	name: string;
	sql: string;
}

/** Cap on the recorded migration error text (bounded rows, bounded columns). */
const MIGRATION_FAILURE_ERROR_MAX_CHARS = 500;

/**
 * Name of the side-channel marker used when a migration fails before the
 * `migration_failures` table exists (i.e. a failure inside v14 itself) or when
 * the DB refuses the insert (disk full / read only). Removed on the next
 * successful migration run.
 */
const MIGRATION_FAILURE_MARKER = 'db-migration-failure.json';

/** Bounded retries for cross-process first-open migration contention. */
const MIGRATION_BUSY_RETRIES = 2;
const OPEN_CONTENTION_RETRIES = 4;

const MIGRATIONS: Migration[] = [
	{
		version: 1,
		name: 'create_project_constraints',
		sql: `CREATE TABLE project_constraints (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			constraint_type TEXT NOT NULL,
			content TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
	},
	{
		version: 2,
		name: 'create_qa_gate_profile',
		sql: `CREATE TABLE qa_gate_profile (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			plan_id TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			project_type TEXT,
			gates TEXT NOT NULL DEFAULT '{}',
			locked_at TEXT,
			locked_by_snapshot_seq INTEGER
		)`,
	},
	{
		version: 3,
		name: 'create_qa_gate_profile_immutability_trigger',
		sql: `CREATE TRIGGER IF NOT EXISTS trg_qa_gate_profile_no_update_after_lock
			BEFORE UPDATE ON qa_gate_profile
			WHEN OLD.locked_at IS NOT NULL
			BEGIN
				SELECT RAISE(ABORT, 'qa_gate_profile row is locked and cannot be modified after critic approval');
			END`,
	},
	{
		version: 4,
		name: 'add_qa_gate_profile_raw_swarm',
		sql: 'ALTER TABLE qa_gate_profile ADD COLUMN raw_swarm TEXT',
	},
	{
		version: 5,
		name: 'add_qa_gate_profile_raw_title',
		sql: 'ALTER TABLE qa_gate_profile ADD COLUMN raw_title TEXT',
	},
	{
		version: 6,
		name: 'add_qa_gate_profile_identity_hash',
		sql: 'ALTER TABLE qa_gate_profile ADD COLUMN identity_hash TEXT',
	},
	{
		version: 7,
		name: 'create_qa_gate_profile_identity_hash_index',
		sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_qa_gate_profile_identity_hash
			ON qa_gate_profile(identity_hash)
			WHERE identity_hash IS NOT NULL`,
	},
	{
		version: 8,
		name: 'create_qa_gate_profile_identity',
		sql: `CREATE TABLE qa_gate_profile_identity (
			identity_hash TEXT PRIMARY KEY,
			profile_id INTEGER NOT NULL UNIQUE REFERENCES qa_gate_profile(id) ON DELETE CASCADE,
			raw_swarm TEXT NOT NULL,
			raw_title TEXT NOT NULL,
			readable_plan_id TEXT NOT NULL
		)`,
	},
	{
		version: 9,
		name: 'create_qa_gate_profile_identity_readable_plan_index',
		sql: `CREATE INDEX idx_qa_gate_profile_identity_readable_plan_id
			ON qa_gate_profile_identity(readable_plan_id)`,
	},
	{
		version: 10,
		name: 'backfill_qa_gate_profile_identity_from_legacy_columns',
		sql: `INSERT INTO qa_gate_profile_identity (
				identity_hash,
				profile_id,
				raw_swarm,
				raw_title,
				readable_plan_id
			)
			SELECT
				identity_hash,
				id,
				raw_swarm,
				raw_title,
				plan_id
			FROM qa_gate_profile
			WHERE identity_hash IS NOT NULL
				AND raw_swarm IS NOT NULL
				AND raw_title IS NOT NULL
				AND NOT EXISTS (
					SELECT 1
					FROM qa_gate_profile_identity AS qi
					WHERE qi.profile_id = qa_gate_profile.id
				)`,
	},
	{
		version: 11,
		name: 'create_task_checkpoint_receipt',
		sql: `CREATE TABLE task_checkpoint_receipt (
			plan_identity_hash TEXT NOT NULL,
			task_id TEXT NOT NULL,
			label TEXT NOT NULL,
			state TEXT NOT NULL CHECK(state IN ('pending', 'committed', 'logged')),
			sha TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY(plan_identity_hash, task_id)
		)`,
	},
	{
		version: 12,
		name: 'add_task_checkpoint_receipt_completion_generation',
		sql: `ALTER TABLE task_checkpoint_receipt
			ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
		ALTER TABLE task_checkpoint_receipt
			ADD COLUMN completion_active INTEGER NOT NULL DEFAULT 1
			CHECK(completion_active IN (0, 1))`,
	},
	{
		version: 13,
		name: 'bind_task_checkpoint_receipt_to_completion_ledger_seq',
		sql: `ALTER TABLE task_checkpoint_receipt
			ADD COLUMN completion_ledger_seq INTEGER
			CHECK(completion_ledger_seq IS NULL OR completion_ledger_seq >= 0)`,
	},
	// Issue #2480 (Workstream D1): the durable-state foundation tables. Each
	// migration is a SINGLE statement so a partial application can never hide
	// behind a multi-statement string split across drivers.
	{
		version: 14,
		name: 'create_migration_failures',
		sql: `CREATE TABLE IF NOT EXISTS migration_failures (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			version INTEGER NOT NULL,
			name TEXT NOT NULL,
			error TEXT NOT NULL,
			failed_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
	},
	// Append-only event-stream pattern (issue #2480 table pattern 1):
	// PK (stream_id, version) is the UNIQUE(stream_id, version) contract; the
	// version is assigned MAX(version)+1 inside the appending transaction.
	{
		version: 15,
		name: 'create_insight_candidate_stream',
		sql: `CREATE TABLE IF NOT EXISTS insight_candidate (
			stream_id TEXT NOT NULL,
			version INTEGER NOT NULL,
			payload TEXT NOT NULL,
			created_at TEXT NOT NULL,
			consumed_at TEXT,
			PRIMARY KEY(stream_id, version)
		)`,
	},
	// Partial index over the pending (unconsumed) half of the stream: the
	// consume transaction's SELECT stays O(pending) instead of O(history).
	{
		version: 16,
		name: 'create_insight_candidate_pending_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_insight_candidate_pending
			ON insight_candidate(stream_id, version)
			WHERE consumed_at IS NULL`,
	},
	// Entity/KV pattern (issue #2480 table pattern 3): one row per
	// (kind, phase) with last-write-wins semantics.
	{
		version: 17,
		name: 'create_phase_report',
		sql: `CREATE TABLE IF NOT EXISTS phase_report (
			kind TEXT NOT NULL CHECK(kind IN ('curator_drift', 'design_doc_drift')),
			phase INTEGER NOT NULL,
			payload TEXT NOT NULL,
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY(kind, phase)
		)`,
	},
	// Issue #2481 (Workstream D2): transactional coordination authority.
	{
		version: 18,
		name: 'create_coordination_event',
		sql: `CREATE TABLE IF NOT EXISTS coordination_event (
			stream_id TEXT NOT NULL,
			version INTEGER NOT NULL CHECK(version >= 1),
			idempotency_key TEXT NOT NULL,
			event_type TEXT NOT NULL,
			generation INTEGER NOT NULL CHECK(generation >= 0),
			payload TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY(stream_id, version),
			UNIQUE(stream_id, idempotency_key)
		)`,
	},
	{
		version: 19,
		name: 'create_coordination_event_type_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_event_type
			ON coordination_event(event_type, created_at)`,
	},
	{
		version: 20,
		name: 'create_coordination_state',
		sql: `CREATE TABLE IF NOT EXISTS coordination_state (
			namespace TEXT NOT NULL,
			entity_key TEXT NOT NULL,
			revision INTEGER NOT NULL CHECK(revision >= 1),
			generation INTEGER NOT NULL CHECK(generation >= 0),
			status TEXT NOT NULL,
			payload TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY(namespace, entity_key)
		)`,
	},
	{
		version: 21,
		name: 'create_coordination_state_status_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_state_status
			ON coordination_state(namespace, status, updated_at)`,
	},
	{
		version: 22,
		name: 'create_coordination_lease',
		sql: `CREATE TABLE IF NOT EXISTS coordination_lease (
			namespace TEXT NOT NULL,
			entity_key TEXT NOT NULL,
			generation INTEGER NOT NULL CHECK(generation >= 0),
			owner_token TEXT NOT NULL,
			lease_expires_at TEXT NOT NULL,
			payload TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY(namespace, entity_key)
		)`,
	},
	{
		version: 23,
		name: 'create_coordination_lease_expiry_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_lease_expiry
			ON coordination_lease(namespace, lease_expires_at)`,
	},
	{
		version: 24,
		name: 'create_coordination_import',
		sql: `CREATE TABLE IF NOT EXISTS coordination_import (
			source TEXT PRIMARY KEY,
			imported_at TEXT NOT NULL,
			source_digest TEXT NOT NULL,
			row_count INTEGER NOT NULL CHECK(row_count >= 0)
		)`,
	},
	{
		version: 25,
		name: 'create_coordination_event_created_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_event_created
			ON coordination_event(created_at, stream_id, version)`,
	},
	// Durable idempotency fence (issue #2481): retain the key fingerprint even
	// when the append-only event history prunes old rows.
	{
		version: 26,
		name: 'create_coordination_event_idempotency_fence',
		sql: `CREATE TABLE IF NOT EXISTS coordination_event_fence (
			stream_id TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			event_type TEXT NOT NULL,
			generation INTEGER NOT NULL CHECK(generation >= 0),
			payload_digest TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY(stream_id, idempotency_key)
		)`,
	},
	{
		version: 27,
		name: 'create_coordination_event_fence_stream_age_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_event_fence_stream_age
			ON coordination_event_fence(stream_id, created_at)`,
	},
	{
		version: 28,
		name: 'create_coordination_event_fence_global_age_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_coordination_event_fence_global_age
			ON coordination_event_fence(created_at, stream_id)`,
	},
	// D3 observability sink (issue #2482): the canonical event envelope's
	// durable local query authority. Telemetry-pattern table — durability
	// class `normal`, DELETE-based retention, rebuildable from the bounded
	// `.swarm/telemetry.jsonl` legacy stream (see observability-event-store).
	{
		version: 29,
		name: 'create_observability_event',
		sql: `CREATE TABLE IF NOT EXISTS observability_event (
			event_id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			category TEXT,
			severity TEXT,
			occurred_at TEXT NOT NULL,
			writer_sequence INTEGER,
			trace_id TEXT,
			span_id TEXT,
			host_session_id TEXT,
			task_id TEXT,
			lane_id TEXT,
			batch_id TEXT,
			phase_id TEXT,
			council_round_id TEXT,
			project_ref TEXT,
			outcome_status TEXT,
			retry_index INTEGER,
			privacy_class TEXT,
			sampled INTEGER,
			payload_json TEXT NOT NULL,
			relationship_violations TEXT,
			quarantined INTEGER NOT NULL DEFAULT 0,
			quarantine_reason TEXT,
			ingested_via TEXT NOT NULL
		)`,
	},
	{
		version: 30,
		name: 'create_observability_event_indexes',
		sql: `CREATE INDEX IF NOT EXISTS idx_obs_event_occurred
			ON observability_event(occurred_at);
			CREATE INDEX IF NOT EXISTS idx_obs_event_kind
			ON observability_event(kind, occurred_at);
			CREATE INDEX IF NOT EXISTS idx_obs_event_session
			ON observability_event(host_session_id, occurred_at);
			CREATE INDEX IF NOT EXISTS idx_obs_event_task
			ON observability_event(task_id, occurred_at);
			CREATE INDEX IF NOT EXISTS idx_obs_event_trace
			ON observability_event(trace_id);
			CREATE INDEX IF NOT EXISTS idx_obs_event_batch
			ON observability_event(batch_id)`,
	},
	{
		version: 31,
		name: 'create_observability_sink_health',
		sql: `CREATE TABLE IF NOT EXISTS observability_sink_health (
			id INTEGER PRIMARY KEY CHECK(id = 1),
			accepted INTEGER NOT NULL DEFAULT 0,
			quarantined INTEGER NOT NULL DEFAULT 0,
			dropped INTEGER NOT NULL DEFAULT 0,
			last_error_category TEXT,
			last_error_at TEXT,
			last_flush_at TEXT,
			updated_at TEXT NOT NULL
		)`,
	},
	{
		version: 32,
		name: 'create_observability_import',
		sql: `CREATE TABLE IF NOT EXISTS observability_import (
			source TEXT PRIMARY KEY,
			fingerprint_size INTEGER NOT NULL,
			fingerprint_mtime_ms INTEGER NOT NULL,
			lines_seen INTEGER NOT NULL CHECK(lines_seen >= 0),
			imported_at TEXT NOT NULL
		)`,
	},
	// Issue #2484 (Workstream D5): exact-byte plan-ledger authority. Keep the
	// canonical event bytes in a BLOB and duplicate the stable LedgerEvent
	// metadata into typed columns so the store can validate/replay without
	// importing the file-ledger module (which would create a dependency cycle).
	{
		version: 33,
		name: 'create_plan_ledger_event',
		sql: `CREATE TABLE IF NOT EXISTS plan_ledger_event (
			seq INTEGER PRIMARY KEY CHECK(seq >= 1),
			canonical_event BLOB NOT NULL CHECK(length(canonical_event) > 0),
			event_hash TEXT NOT NULL UNIQUE,
			root_event_hash TEXT,
			plan_epoch TEXT,
			timestamp TEXT NOT NULL,
			plan_id TEXT NOT NULL,
			event_type TEXT NOT NULL,
			task_id TEXT,
			phase_id INTEGER,
			from_status TEXT,
			to_status TEXT,
			source TEXT NOT NULL,
			plan_hash_before TEXT NOT NULL,
			plan_hash_after TEXT NOT NULL,
			schema_version TEXT NOT NULL,
			payload_hash TEXT,
			payload_json TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
	},
	{
		version: 34,
		name: 'create_plan_ledger_state',
		sql: `CREATE TABLE IF NOT EXISTS plan_ledger_state (
			id INTEGER PRIMARY KEY CHECK(id = 1),
			authority_mode TEXT NOT NULL CHECK(authority_mode IN ('file_shadow', 'sqlite')),
			shadow_started_version TEXT,
			parity_status TEXT NOT NULL CHECK(parity_status IN ('pending', 'clean', 'diverged', 'failed')),
			file_replay_hash TEXT,
			sqlite_replay_hash TEXT,
			terminal_projection_hash TEXT NOT NULL DEFAULT '',
			last_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_seq >= 0),
			last_event_hash TEXT,
			root_event_hash TEXT,
			plan_id TEXT,
			plan_epoch TEXT,
			terminal_plan_hash TEXT,
			terminal_projection BLOB,
			terminal_projection_json TEXT,
			terminal_metadata TEXT,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
	},
	{
		version: 35,
		name: 'create_plan_ledger_import',
		sql: `CREATE TABLE IF NOT EXISTS plan_ledger_import (
			source TEXT PRIMARY KEY,
			source_hash TEXT NOT NULL,
			archive_path TEXT,
			archive_hash TEXT,
			archive_size INTEGER,
			archive_created_at TEXT,
			mode TEXT NOT NULL,
			version TEXT,
			row_count INTEGER NOT NULL DEFAULT 0 CHECK(row_count >= 0),
			imported_at TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
	},
	{
		version: 36,
		name: 'create_plan_ledger_event_indexes',
		sql: `CREATE INDEX IF NOT EXISTS idx_plan_ledger_event_plan
			ON plan_ledger_event(plan_id, seq)`,
	},
	{
		version: 37,
		name: 'create_plan_ledger_import_hash_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_plan_ledger_import_hash
			ON plan_ledger_import(source_hash)`,
	},
	{
		version: 38,
		name: 'add_observability_event_line_hash',
		sql: 'ALTER TABLE observability_event ADD COLUMN line_hash TEXT',
	},
	{
		version: 39,
		name: 'create_observability_event_line_hash_index',
		sql: `CREATE INDEX IF NOT EXISTS idx_obs_event_line_hash
			ON observability_event(line_hash)`,
	},
	{
		// #2668: session-scoped ratchet-tighter QA gate overrides are durable
		// runtime policy (they must survive restart), unlike the ephemeral
		// execution authority that expires at the rehydrate boundary. One row
		// per session; deleted in lockstep with the session at
		// endAgentSession/sweepStaleSessions.
		version: 40,
		name: 'create_qa_gate_session_override',
		sql: `CREATE TABLE IF NOT EXISTS qa_gate_session_override (
			session_id TEXT PRIMARY KEY,
			gates TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
	},
];

interface ProjectDbRecord {
	db: Database;
	primaryAlias: string;
	aliases: Set<string>;
}

const _projectDbs: Map<string, ProjectDbRecord> = new Map();
const _projectDbAliases: Map<string, string> = new Map();
const MAX_ALIASES_PER_PROJECT_DB = 128;

function lexicalAliasKey(directory: string): string {
	return lexicalRootAliasKey(directory);
}

function unbindAlias(alias: string, physicalKey: string): void {
	if (_projectDbAliases.get(alias) === physicalKey) {
		_projectDbAliases.delete(alias);
	}
	_projectDbs.get(physicalKey)?.aliases.delete(alias);
}

function bindAlias(
	record: ProjectDbRecord,
	physicalKey: string,
	alias: string,
): void {
	const previousKey = _projectDbAliases.get(alias);
	if (previousKey !== undefined && previousKey !== physicalKey) {
		unbindAlias(alias, previousKey);
	}
	record.aliases.delete(alias);
	record.aliases.add(alias);
	_projectDbAliases.set(alias, physicalKey);
	while (record.aliases.size > MAX_ALIASES_PER_PROJECT_DB) {
		const evicted = [...record.aliases].find(
			(candidate) => candidate !== record.primaryAlias && candidate !== alias,
		);
		if (evicted === undefined) break;
		unbindAlias(evicted, physicalKey);
	}
}

/**
 * Release the underlying SQLite connection eagerly.
 *
 * Returns `true` only when a best-effort GC pass ran during recovery AND the
 * strict retry then closed the connection, so no further GC is needed. When
 * both strict attempts fail and the final `db.close(false)` fallback leaves a
 * `sqlite3_close_v2` zombie, it returns `false` so the caller still runs its
 * post-drop GC pass after the zombie exists.
 * In Bun, `db.close()` defaults to `sqlite3_close_v2`, which leaves the
 * database and WAL/SHM OS handles open as a zombie whenever unfinalized
 * `db.prepare()` statements or statements evicted from `db.query()`'s cache
 * await garbage collection — causing immediate close-then-remove lane teardown
 * to fail with EBUSY on Windows (issue #3932 F-a). Trying strict `db.close(true)`
 * first releases handles immediately on Bun releases that eagerly finalize and
 * detects unfinalized statements (`SQLITE_BUSY`) so we can run one bounded GC
 * pass and retry without throwing.
 */
function closeDatabaseHandle(db: Database): boolean {
	try {
		db.close(true);
		return false;
	} catch {
		_internals.collectGarbageBestEffort();
		try {
			db.close(true);
			return true;
		} catch {
			try {
				db.close(false);
			} catch {
				// Best-effort: close must never throw during teardown.
			}
			return false;
		}
	}
}

function closeRecord(
	physicalKey: string,
	record: ProjectDbRecord,
	opts?: { skipCheckpoint?: boolean },
): void {
	_projectDbs.delete(physicalKey);
	for (const alias of [...record.aliases]) unbindAlias(alias, physicalKey);
	// Stale-handle eviction (#4249): the main file is already gone, so a
	// checkpoint would only wait on a peer transaction for frames bound to
	// the deleted inode. Skip it there; the connection close still runs.
	if (!opts?.skipCheckpoint) _internals.checkpointWalBestEffort(record.db);
	const collected = closeDatabaseHandle(record.db);
	// On Windows, Bun releases whose close path still defers evicted Statement
	// wrapper finalization until GC leave `swarm.db` locked on an immediate
	// close-then-remove (lane teardown, #3932 F-a). Run one bounded GC pass
	// after cache references are dropped unless strict-close recovery already
	// ran one and then closed the connection cleanly.
	if (!collected && _internals.platform() === 'win32') {
		_internals.collectGarbageBestEffort();
	}
}

/** Number of currently cached project DB handles (tests / observability). */
export function getOpenProjectDbCount(): number {
	return _projectDbs.size;
}

/**
 * Record a failed migration attempt for diagnosis. The failed migration's own
 * transaction has already rolled back, so this insert runs (and commits) on
 * its own. If the `migration_failures` table does not exist yet (a failure
 * inside v14 itself) or the DB refuses the write, fall back to a bounded
 * atomic marker file next to the DB; the marker is removed on the next
 * successful migration run.
 */
function recordMigrationFailure(
	db: Database,
	migration: Migration,
	err: unknown,
	markerDir: string | undefined,
): void {
	const errorText = String(err instanceof Error ? err.message : err).slice(
		0,
		MIGRATION_FAILURE_ERROR_MAX_CHARS,
	);
	try {
		db.run(
			'INSERT INTO migration_failures (version, name, error) VALUES (?, ?, ?)',
			[migration.version, migration.name, errorText],
		);
		return;
	} catch {
		// Table absent (v14 itself failed) or DB unwritable — marker fallback.
	}
	if (!markerDir) return;
	try {
		atomicWriteSwarmFileSync(
			join(markerDir, MIGRATION_FAILURE_MARKER),
			JSON.stringify(
				{
					schema_version: 1,
					version: migration.version,
					name: migration.name,
					error: errorText,
					failed_at: new Date().toISOString(),
				},
				null,
				2,
			),
		);
	} catch {
		// Best-effort: the typed `migration_failed` error rethrown by the
		// runner still carries the version and name for diagnosis.
	}
}

function removeMigrationFailureMarker(markerDir: string): void {
	const marker = join(markerDir, MIGRATION_FAILURE_MARKER);
	if (!existsSync(marker)) return;
	try {
		unlinkSync(marker);
	} catch {
		// Best-effort cleanup; a stale marker only re-surfaces in diagnose.
	}
}

/**
 * Detect "another process applied this migration concurrently" failures:
 * a UNIQUE constraint violation on schema_migrations.version, or an
 * "already exists" DDL error (table/index/trigger created by the winner).
 */
export function isConcurrentMigrationApply(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	if (msg.includes('unique constraint failed: schema_migrations')) return true;
	return (
		msg.includes('already exists') &&
		(msg.includes('table') || msg.includes('index') || msg.includes('trigger'))
	);
}

function isDuplicateColumn(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	return msg.includes('duplicate column name');
}

/**
 * True when EVERY `ALTER TABLE <t> ADD COLUMN <c>` statement in this
 * migration's static SQL targets a column that verifiably exists already
 * (PRAGMA table_info). The table and column names come from our own static
 * migration SQL — never from the error text — so there is no injection
 * surface. ALL matched columns must exist: v12 carries two ALTER statements,
 * so tolerating on the first match alone would stamp the version while its
 * second column was never added (issue #2487 review PRR-002).
 */
function alterColumnAlreadyApplied(
	db: Database,
	migration: Migration,
): boolean {
	const matches = [
		...migration.sql
			.trim()
			.matchAll(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/gi),
	];
	if (matches.length === 0) return false;
	try {
		for (const match of matches) {
			const columns = db
				.query<{ name: string }, []>(`PRAGMA table_info(${match[1]})`)
				.all();
			if (!columns.some((c) => c.name === match[2])) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function isSqliteBusy(err: unknown): boolean {
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	return (
		msg.includes('sqlite_busy') ||
		msg.includes('database is locked') ||
		msg.includes('database is busy')
	);
}

function isConcurrentOpenContention(err: unknown, dbPath: string): boolean {
	if (isSqliteBusy(err)) return true;
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	// Bun/Windows can surface the first WAL-header race as SQLITE_IOERR rather
	// than SQLITE_BUSY. Only retry this broad category when another process has
	// already materialized the exact DB path, and retain the hard attempt cap.
	return msg.includes('disk i/o error') && existsSync(dbPath);
}

function sleepSync(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		const startedAt = Date.now();
		while (Date.now() - startedAt < ms) {
			// Bounded portability fallback for runtimes that forbid Atomics.wait.
		}
	}
}

/** True when the recorded schema version has reached `version`. */
function currentVersionNowCovers(db: Database, version: number): boolean {
	const row = db
		.query<{ version: number | null }, []>(
			'SELECT MAX(version) as version FROM schema_migrations',
		)
		.get();
	return (row?.version ?? 0) >= version;
}

/** Best-effort variant for contention/error paths where the probe can itself be busy. */
function currentVersionNowCoversSafely(db: Database, version: number): boolean {
	try {
		return currentVersionNowCovers(db, version);
	} catch {
		return false;
	}
}

/**
 * Run all pending migrations on the provided database.
 * Idempotent: existing migrations are not re-applied. Each migration applies
 * in its own transaction; a failure rolls back, is recorded for diagnosis
 * (table row, or the marker fallback), and leaves the version un-bumped so
 * the next open retries it.
 */
export function runProjectMigrations(db: Database, markerDir?: string): void {
	db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);

	const row = db
		.query<{ version: number | null }, []>(
			'SELECT MAX(version) as version FROM schema_migrations',
		)
		.get();
	const currentVersion = row?.version ?? 0;

	// #3773: a database recorded by a NEWER client (one migration above the
	// highest this build knows) must never be opened writable — an older
	// writer mutating a schema it does not understand risks downgrade
	// corruption. Refuse before any migration write, naming both versions;
	// rows and schema are preserved untouched. The read-only open
	// (withProjectDbReadOnly) never migrates and stays available for
	// diagnostics.
	const highestSupported = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
	if (currentVersion > highestSupported) {
		throw new ProjectDbError(
			'schema_newer_than_supported',
			`swarm.db schema version ${currentVersion} is newer than this client supports (${highestSupported}); writable open refused to preserve schema and rows — upgrade opencode-swarm before writing`,
		);
	}

	for (const migration of MIGRATIONS) {
		if (migration.version <= currentVersion) continue;
		const apply = db.transaction(() => {
			db.run(migration.sql);
			db.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [
				migration.version,
				migration.name,
			]);
		});
		let lastError: unknown;
		for (let attempt = 0; attempt <= MIGRATION_BUSY_RETRIES; attempt += 1) {
			try {
				apply();
				lastError = undefined;
				break;
			} catch (err) {
				lastError = err;
				if (currentVersionNowCoversSafely(db, migration.version)) {
					lastError = undefined;
					break;
				}
				if (!isSqliteBusy(err) || attempt === MIGRATION_BUSY_RETRIES) break;
				sleepSync(10 * (attempt + 1));
			}
		}
		if (lastError !== undefined) {
			const err = lastError;
			// #2480 review F-03: another process may have applied this same
			// migration concurrently (both read the same MAX(version); the
			// loser hits the schema_migrations PK or an "already exists" on
			// the DDL). That is not a failure of THIS database — the
			// migration IS applied; continue the loop instead of recording a
			// spurious failure (which previously also skipped marker cleanup).
			if (
				isConcurrentMigrationApply(err) &&
				currentVersionNowCoversSafely(db, migration.version)
			) {
				continue;
			}
			// ALTER TABLE ADD COLUMN cannot be written idempotently in SQLite
			// (no IF NOT EXISTS), so a retry after a marker rollback (repair
			// path, restore-from-backup, or crash-recovery) hits "duplicate
			// column name" even though the DDL is exactly the desired state.
			// When the column verifiably exists, the migration IS applied —
			// stamp the version and continue rather than failing the open.
			if (isDuplicateColumn(err) && alterColumnAlreadyApplied(db, migration)) {
				db.run('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [
					migration.version,
					migration.name,
				]);
				continue;
			}
			recordMigrationFailure(db, migration, err, markerDir);
			throw new ProjectDbError(
				'migration_failed',
				`swarm.db migration v${migration.version} (${migration.name}) failed: ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
		}
	}

	if (markerDir) removeMigrationFailureMarker(markerDir);
}

/**
 * Refuse a blank or whitespace project root with a typed `invalid_root`
 * error. `resolve('')` is process.cwd(), so without this a blank root opened
 * (and created) `<cwd>/.swarm/swarm.db` in whatever directory the process ran
 * in (AGENTS.md invariant 4; #3165 section B). A RELATIVE root is still
 * resolved: `save_plan` and `declare_scope` pass a caller-supplied relative
 * `working_directory` through unresolved today, and refusing it here would
 * turn their current behavior into a failure.
 *
 * Exported so the swarm.db stores that canonicalize the root BEFORE calling
 * getProjectDb (`canonicalProjectKey('')` is the absolute cwd, so this guard
 * would never see the blank) refuse it with the same typed error.
 */
export function assertProjectDbRoot(directory: string): void {
	if (isBlankDirectory(directory)) {
		throw new ProjectDbError(
			'invalid_root',
			`Project root must be a non-blank path (got ${sanitizeDiagnosticText(JSON.stringify(directory), 120)})`,
		);
	}
	// r17 (§9.2): a WINDOWS drive-absolute path on a non-Windows host is not
	// a project directory — the POSIX resolver treats it as a RELATIVE path
	// and the create-on-first-open contract below would materialize
	// `.swarm/swarm.db` under `<cwd>/C:\...` (observed in a repository root
	// after a combined services test run). Refuse it with the same typed
	// error before any filesystem access.
	if (process.platform !== 'win32' && looksLikeWindowsDrivePath(directory)) {
		throw new ProjectDbError(
			'invalid_root',
			`Project root is a Windows drive path on a ${process.platform} host — refusing to resolve it relative to the process cwd (got ${sanitizeDiagnosticText(JSON.stringify(directory), 120)})`,
		);
	}
}

/**
 * Return the absolute path to `.swarm/swarm.db` for the given directory.
 * Does not create the file or any parent directory.
 */
export function projectDbPath(directory: string): string {
	assertProjectDbRoot(directory);
	return join(canonicalRootKeyFresh(directory), '.swarm', 'swarm.db');
}

/**
 * Return true iff the project DB file already exists on disk. Does not
 * open the DB, create `.swarm/`, or run migrations. Intended for
 * read-only callers (e.g. `getProfile`) that must avoid mutating the
 * workspace just to check for a missing record.
 */
export function projectDbExists(directory: string): boolean {
	if (isBlankDirectory(directory)) return false;
	// r17 (§9.2): a foreign-platform drive path can never host the DB; say
	// "no" instead of resolving it relative to the cwd (and never throw from
	// this boolean predicate — a leaked existsSync mock in a shared test
	// runner previously made this return true for such paths, and the
	// create-on-first-open DB then materialized under the repo root).
	if (process.platform !== 'win32' && looksLikeWindowsDrivePath(directory)) {
		return false;
	}
	return existsSync(projectDbPath(directory));
}

/**
 * Open the existing project database for one observational callback.
 *
 * Unlike `getProjectDb`, this never creates directories, negotiates WAL, runs
 * migrations, or enters the shared connection cache. It is the only suitable
 * path for lifecycle previews such as `/swarm close --dry-run`.
 */
export function withProjectDbReadOnly<T>(
	directory: string,
	read: (db: Database) => T,
): T | null {
	// A blank root names no project; never consult a cwd-keyed handle (#3165 B).
	if (isBlankDirectory(directory)) return null;
	// A cached writer may have authoritative commits that exist only in its live
	// WAL. An immutable second connection deliberately ignores that WAL, so read
	// through the already-open handle when one exists. This is observational: no
	// migrations, PRAGMAs, cache mutations, or new handles are introduced here.
	const cached = _projectDbs.get(canonicalRootKeyFresh(directory));
	// A cached writer whose backing file was deleted (#4249) must not serve
	// reads through a stale handle: stay read-only and report absence.
	if (cached && !_internals.dbFileExists(projectDbPath(directory))) return null;
	if (cached) return read(cached.db);
	const dbFile = projectDbPath(directory);
	if (!existsSync(dbFile)) return null;
	const Db = loadDatabaseCtor();
	const walPresent = existsSync(`${dbFile}-wal`);
	// An immutable connection is safe for a self-contained main database, but it
	// deliberately ignores a surviving WAL. A crashed writer can leave the
	// authoritative plan only in that WAL, so use the driver's read-only mode
	// whenever a sidecar exists; otherwise a fresh process would observe stale
	// state during a lifecycle preview. The read-only option forbids SQL writes
	// while still allowing SQLite to replay the existing WAL.
	const db = walPresent
		? new Db(dbFile, { readonly: true })
		: (() => {
				const immutableUrl = pathToFileURL(dbFile);
				immutableUrl.searchParams.set('immutable', '1');
				// SQLITE_OPEN_READONLY | SQLITE_OPEN_URI. The immutable URI prevents
				// both supported drivers from materializing WAL/SHM sidecars when no
				// WAL needs to be observed.
				return new Db(immutableUrl.href, 0x01 | 0x40);
			})();
	try {
		return read(db);
	} finally {
		closeDatabaseHandle(db);
	}
}

/**
 * Best-effort WAL checkpoint before close (issue #2480 checkpoint policy).
 *
 * `wal_checkpoint(TRUNCATE)` reports contention through its result row
 * (`busy = 1`) rather than blocking, so a contended checkpoint degrades to
 * PASSIVE and then gives up — close must never hang or throw. The WAL
 * sidecars surviving a contended checkpoint is safe: SQLite recovers them
 * on the next open.
 */
function checkpointWalBestEffort(db: Database): void {
	try {
		const row = db
			.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)')
			.get();
		if (row && row.busy === 1) {
			db.run('PRAGMA wal_checkpoint(PASSIVE);');
		}
	} catch {
		try {
			db.run('PRAGMA wal_checkpoint(PASSIVE);');
		} catch {
			// Best-effort by contract.
		}
	}
}

/**
 * Remove orphan `-wal`/`-shm` sidecars when the main database file is missing
 * (#4294). SQLite pairs a surviving WAL with a freshly recreated main file
 * without verifying WAL ownership, replaying stale frames into the new
 * database. Best-effort: absent sidecars and a Windows-held sidecar (EBUSY)
 * are ignored, and any other failure is logged without blocking the open.
 */
function removeOrphanWalSidecars(dbFile: string): void {
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = `${dbFile}${suffix}`;
		try {
			_internals.unlinkFileSync(sidecar);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EBUSY') {
				continue;
			}
			warn(
				`Failed to remove orphan SQLite sidecar ${sidecar}: ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
		}
	}
}

/**
 * Return the cached project database for the given directory, opening it
 * if needed. Creates `.swarm/` if absent and enables WAL + foreign keys.
 * The cache is keyed by canonical project identity, so case-varied Windows
 * spellings, trailing separators, and symlinked roots share ONE handle.
 * Open failures throw a typed `ProjectDbError` and never leave a
 * half-open handle cached.
 */
export function getProjectDb(directory: string): Database {
	assertProjectDbRoot(directory);
	// Preserve the existing create-on-first-open contract, but materialize the
	// root before choosing its resource identity. A missing child beneath a
	// symlink/junction parent otherwise changes from a lexical key to a physical
	// key after `.swarm/` creation and can strand a duplicate connection.
	// Normalize first: on Windows, recursive mkdir of a relative path containing
	// `..` can throw EEXIST even when the resolved directory already exists.
	// Keep this failure typed so callers never see a raw filesystem exception.
	const materializedDirectory = resolve(directory);
	try {
		mkdirSync(materializedDirectory, { recursive: true });
	} catch (err) {
		throw new ProjectDbError(
			'mkdir_failed',
			`Failed to create project root ${materializedDirectory}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	const key = canonicalRootKeyFresh(materializedDirectory);
	const alias = lexicalAliasKey(directory);
	const existing = _projectDbs.get(key);
	if (existing) {
		// The cache is process-lifetime, but the backing file is not: if
		// `.swarm/swarm.db` was deleted, evict the stale record and fall
		// through to the materialize/open path instead of returning a
		// handle whose next use fails with SQLITE_IOERR_VNODE (#4249).
		if (!_internals.dbFileExists(join(key, '.swarm', 'swarm.db'))) {
			// Never evict a handle inside an open transaction: the outer
			// COMMIT would target the closed handle while later writes land
			// on a fresh DB. Fail typed and let the transaction roll back;
			// a later call reopens after it settles.
			if (existing.db.inTransaction) {
				throw new ProjectDbError(
					'open_failed',
					`Backing file for cached project DB ${key} is missing inside an open transaction; refusing to evict the transaction handle.`,
				);
			}
			warn(
				`Stale project DB handle evicted for ${key}: .swarm/swarm.db is missing; reopening.`,
			);
			closeRecord(key, existing, { skipCheckpoint: true });
		} else {
			bindAlias(existing, key, alias);
			return existing.db;
		}
	}

	const swarmDir = join(key, '.swarm');
	try {
		mkdirSync(swarmDir, { recursive: true });
	} catch (err) {
		throw new ProjectDbError(
			'mkdir_failed',
			`Failed to create .swarm/ for project ${key}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}

	let db: Database | undefined;
	try {
		let Db: ReturnType<typeof loadDatabaseCtor>;
		try {
			Db = loadDatabaseCtor();
		} catch (err) {
			throw new ProjectDbError(
				'driver_unavailable',
				`Failed to resolve a SQLite driver for project ${key}: ${
					err instanceof Error ? err.message : String(err)
				}`,
			);
		}
		const dbFile = join(swarmDir, 'swarm.db');
		// A missing main file leaves `-wal`/`-shm` sidecars orphaned; unlink
		// them before SQLite opens (and recreates) the database (#4294).
		if (!_internals.dbFileExists(dbFile)) removeOrphanWalSidecars(dbFile);
		for (let attempt = 0; attempt <= OPEN_CONTENTION_RETRIES; attempt += 1) {
			db = new Db(dbFile);
			try {
				// Install the busy handler before journal-mode negotiation: two fresh
				// processes can otherwise race on the first WAL pragma (#2481).
				db.run('PRAGMA busy_timeout = 5000;');
				db.run('PRAGMA journal_mode = WAL;');
				db.run('PRAGMA synchronous = NORMAL;');
				db.run('PRAGMA foreign_keys = ON;');
				runProjectMigrations(db, swarmDir);
				break;
			} catch (err) {
				try {
					db.close();
				} catch {
					// Best-effort between bounded attempts.
				}
				db = undefined;
				if (
					!isConcurrentOpenContention(err, dbFile) ||
					attempt === OPEN_CONTENTION_RETRIES
				)
					throw err;
				sleepSync(25 * (attempt + 1));
			}
		}
		if (!db)
			throw new Error('SQLite initialization exhausted its busy retry budget');
	} catch (err) {
		// Close the half-opened handle so a failed open never leaks a WAL
		// lock (the sqlite-provider open-failure precedent).
		if (db) {
			try {
				db.close();
			} catch {
				// already closed or unwritable — nothing further to do
			}
		}
		if (err instanceof ProjectDbError) throw err;
		throw new ProjectDbError(
			'open_failed',
			`Failed to open .swarm/swarm.db for project ${key}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}

	const record: ProjectDbRecord = {
		db,
		primaryAlias: alias,
		aliases: new Set(),
	};
	_projectDbs.set(key, record);
	bindAlias(record, key, alias);
	return db;
}

/**
 * Close and remove the cached project database for the given directory.
 * Runs a best-effort WAL checkpoint (TRUNCATE, PASSIVE fallback) first so the
 * close leaves a self-contained DB file where possible. Called by the
 * `/swarm close` clean stage before unlinking `swarm.db` (so a long-lived
 * WAL-mode connection releases its file lock and Windows `unlink` does not
 * fail with EBUSY), by the plugin dispose/exit close paths, and from tests.
 *
 * Callers that passed a different spelling of the same root (case variant on
 * Windows, symlink) share the canonical handle: closing it invalidates every
 * alias — which is the point (those aliases were previously silent duplicate
 * writers on one file). Reopening via `getProjectDb` always works.
 */
export function closeProjectDb(directory: string): void {
	// A blank root can name no open handle: getProjectDb refuses it (#3165 B).
	// Without this, lexicalAliasKey('') resolves the cwd and could close the
	// cwd project's live connection.
	if (isBlankDirectory(directory)) return;
	const alias = lexicalAliasKey(directory);
	// Resolve the path again before consulting the alias table. The alias may
	// have been retargeted since it was opened; an older alias binding must not
	// close a different project's live connection when the new target is
	// cached. Keep the binding as a fallback for broken/deleted aliases, where
	// the physical target can no longer be resolved but the old connection
	// still needs to be released.
	const currentPath = canonicalExistingFilesystemPath(directory);
	if (currentPath !== null) {
		// Use the canonical-root formatter for the cache lookup so the key has
		// the same separator contract as getProjectDb. The existing-path proof
		// above still prevents a stale lexical alias from selecting an old DB.
		const currentKey = canonicalRootKeyFresh(directory);
		const currentRecord = _projectDbs.get(currentKey);
		if (currentRecord) closeRecord(currentKey, currentRecord);
		// The current physical target resolved successfully. If it is not
		// cached, do not fall back to a stale alias binding from an older target.
		return;
	}

	const previousKey = _projectDbAliases.get(alias);
	const previousRecord =
		previousKey === undefined ? undefined : _projectDbs.get(previousKey);
	if (previousKey !== undefined && previousRecord) {
		closeRecord(previousKey, previousRecord);
	}
}

/**
 * Close and remove all cached project databases.
 * Test-only.
 */
export function closeAllProjectDbs(): void {
	const records = [..._projectDbs.values()];
	_projectDbs.clear();
	_projectDbAliases.clear();
	let needsWinGc = false;
	for (const record of records) {
		try {
			checkpointWalBestEffort(record.db);
			const collected = closeDatabaseHandle(record.db);
			if (!collected) needsWinGc = true;
		} catch {
			// ignore close errors during cleanup
		}
	}
	if (needsWinGc && _internals.platform() === 'win32') {
		_internals.collectGarbageBestEffort();
	}
}

export const _internals = {
	checkpointWalBestEffort,
	collectGarbageBestEffort,
	platform: (): string => process.platform,
	projectDbCount: () => _projectDbs.size,
	projectDbAliasCount: () => _projectDbAliases.size,
	// Backing-file existence probe for the cache-hit paths (#4249). A seam
	// so tests can drive the missing-file state on Windows, where deleting
	// an open DB file fails with EBUSY. Only ENOENT/ENOTDIR count as
	// missing: any other stat error (EACCES, EPERM, ...) treats the file
	// as present so a transient probe failure never evicts a live handle.
	statFile: (p: string): void => {
		statSync(p);
	},
	dbFileExists: (p: string): boolean => {
		try {
			_internals.statFile(p);
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			return code !== 'ENOENT' && code !== 'ENOTDIR';
		}
	},
	// Sidecar unlink seam for the orphan-WAL/SHM cleanup (#4294).
	unlinkFileSync: (p: string): void => {
		unlinkSync(p);
	},
};
