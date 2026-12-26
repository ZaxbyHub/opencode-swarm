/**
 * #1850: shared lock config for family-migration engines.
 *
 * Both the knowledge family (`src/knowledge/family-migration.ts`) and the
 * memory family (`src/memory/memory-family-migration.ts`) use the SAME lock
 * discipline. Centralizing it here ensures one source of truth — a change to
 * the stale window or retry policy applies to both subsystems.
 */

/**
 * Lock stale window for the migration critical section. It protects a long
 * merge only from another migration: proper-lockfile judges staleness with the
 * value of the contender, and the holder refreshes after half of this value.
 * An ordinary writer of the same directory (5 s for the knowledge store, 10 s
 * for the JSONL memory provider) can take the lock over earlier.
 */
export const MIGRATION_LOCK_STALE_MS = 30_000;

/** Retry config for acquiring the migration lock. */
export const MIGRATION_LOCK_RETRIES = {
	retries: { retries: 10, minTimeout: 100, maxTimeout: 500 },
} as const;
