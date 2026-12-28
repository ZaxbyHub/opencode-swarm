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
 * over earlier, if it was not refreshed for that time.
 */
export const MIGRATION_LOCK_STALE_MS = 30_000;

/**
 * Refresh interval of the migration lock. The library default (half of the
 * stale window) is longer than the stale limits of the ordinary writers, so
 * even a migration that only waited could lose its lock to one of them. With
 * this value the lock stays fresh while the migration yields. The refresh is a
 * timer: a merge that does not yield can still lose the lock. `assertLockOwned`
 * finds that before the next rename.
 */
export const MIGRATION_LOCK_UPDATE_MS = 2_000;

/** Retry config for acquiring the migration lock. */
export const MIGRATION_LOCK_RETRIES = {
	retries: { retries: 10, minTimeout: 100, maxTimeout: 500 },
} as const;

/** Text for the user when a link or unlink fails with `error`. */
export function migrationFailureText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return (error as { code?: unknown } | null)?.code === 'ECOMPROMISED'
		? `${message}. The link state is unchanged. Run the command again.`
		: message;
}
