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
 * value of the contender. An ordinary writer of the same directory (5 s for
 * the knowledge store, 10 s for the JSONL memory provider) can take the lock
 * over earlier; see {@link MIGRATION_LOCK_UPDATE_MS}.
 */
export const MIGRATION_LOCK_STALE_MS = 30_000;

/**
 * Refresh interval of the migration lock. The library default (half of the
 * stale window) is longer than the stale limits of the ordinary writers, so a
 * migration could lose its lock to one of them and commit before any refresh.
 * With this value the lock stays fresh while the migration yields, and a
 * takeover is seen soon after the event loop runs again. The refresh is a
 * timer: a merge that does not yield can still lose the lock, and some files
 * can be written before the refresh reports it. A migration that has only a few
 * files left can finish before that.
 */
export const MIGRATION_LOCK_UPDATE_MS = 2_000;

/** Retry config for acquiring the migration lock. */
export const MIGRATION_LOCK_RETRIES = {
	retries: { retries: 10, minTimeout: 100, maxTimeout: 500 },
} as const;
