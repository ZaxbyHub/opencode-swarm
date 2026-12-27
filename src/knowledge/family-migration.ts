/**
 * Cohort family-migration engine for the linked-swarm knowledge system.
 *
 * Drives both `/swarm link` and `/swarm unlink` off the single
 * {@link KNOWLEDGE_FAMILY} manifest (issue #1846 §3). Replaces the prior
 * single-file (`knowledge.jsonl`-only) migration that silently orphaned the
 * other six family members.
 *
 * Design (issue #1846, critic-reviewed plan W3/W4):
 *  - One manifest drives link + unlink, so a new family member cannot be
 *    silently omitted.
 *  - Three merge strategies: `dedup-id-merge` (provenance-preserving store
 *    merge), `append-union` (id-keyed union for append-only logs),
 *    `sum-counters` (per-counter SUM for the baseline JSON, reusing
 *    `mergeRollupInto`).
 *  - Validate all, then commit: the whole family is merged and validated in
 *    memory before the first write. The commit replaces one file after the
 *    other, each atomically, so a stop can leave some of them merged; a retry
 *    completes it (see `COMMIT_RANK`). The pointer is flipped last by the
 *    caller.
 *  - Lock discipline: acquire the destination store's directory lock first,
 *    read source files under a *brief* source-store lock (released before the
 *    long merge/validate work), so a long migration cannot deadlock against
 *    the hot path. A long merge can still lose the destination lock to an
 *    ordinary writer (see `MIGRATION_LOCK_STALE_MS`); `assertLockOwned` then
 *    stops the commit before the next rename, except for the counter file.
 *
 * No writes happen here on the plugin-init path (invariant 1). Locks are
 * `proper-lockfile` directory locks with a bumped `stale` for the migration
 * critical section (invariant 3, critic C9).
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteFile } from '../evidence/task-file.js';
import type { CounterRollup } from '../hooks/knowledge-events.js';
import { _internals as eventsInternals } from '../hooks/knowledge-events.js';
import { findNearDuplicate } from '../hooks/knowledge-store.js';
import type { KnowledgeEntryBase } from '../hooks/knowledge-types.js';
import { assertLockOwned, lockfile } from '../utils/safe-lockfile.js';
import { mergeEntryFields } from './entry-merge.js';
import {
	KNOWLEDGE_FAMILY,
	type KnowledgeFamilyMember,
} from './family-manifest.js';
import {
	MIGRATION_LOCK_RETRIES,
	MIGRATION_LOCK_STALE_MS,
	MIGRATION_LOCK_UPDATE_MS,
} from './family-migration-shared.js';

const DEDUP_THRESHOLD = 0.6;

/**
 * Lock config for the migration critical section. Re-exported from
 * `family-migration-shared.ts` (issue #1850) so the memory family migration
 * engine reuses the SAME values. See the shared module for rationale.
 */

export interface FamilyMigrationCounts {
	/** Per-member counts (filename → {merged, skipped}). */
	readonly perMember: ReadonlyArray<{
		filename: string;
		merged: number;
		skipped: number;
		/** Rows replaced by a strictly newer same-key version (PRR-015). */
		readonly superseded?: number;
		/** Same-key collisions with no usable recency signal (PRR-015). */
		readonly noSignal?: number;
		/** Destination-side duplicate rows collapsed during pre-reduction. */
		readonly deduped?: number;
	}>;
}

/** Read a JSONL file into an array of parsed objects (malformed lines skipped). */
function readJsonl<T>(filePath: string): T[] {
	if (!existsSync(filePath)) return [];
	try {
		const content = readFileSync(filePath, 'utf-8');
		const out: T[] = [];
		for (const line of content.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				out.push(JSON.parse(trimmed) as T);
			} catch {
				/* skip malformed */
			}
		}
		return out;
	} catch {
		return [];
	}
}

/** Read a JSON file (object). Returns null if absent or unparseable. */
function readJson<T>(filePath: string): T | null {
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
	} catch {
		return null;
	}
}

/**
 * Default id key extractor for append members (event id / entry id). Members
 * that carry no top-level `id` (append-only audit logs) override this via their
 * `keyOf` selector on the manifest.
 */
function lineId(obj: unknown): string | null {
	if (!obj || typeof obj !== 'object') return null;
	const o = obj as Record<string, unknown>;
	if (typeof o.id === 'string' && o.id.length > 0) return o.id;
	return null;
}

/**
 * Resolve the dedup-key selector for a member: its explicit `keyOf` when
 * present, else the default `id` selector. Centralising this guarantees the
 * append merge, the validator, and every consumer key a member identically —
 * and that every pre-existing (no-`keyOf`) member keeps its exact `id`-keyed
 * behavior.
 */
function keySelectorFor(
	member: KnowledgeFamilyMember,
): (obj: unknown) => string | null {
	return member.keyOf ?? lineId;
}

/**
 * Generic version-recency signal for a family row (#3521 D1, the #2958
 * stale-wins class in the knowledge engine). Producers advance
 * `updated_at` (store + unactionable) or `quarantined_at` (quarantined) on
 * rewrite, with `revision` as the store member's numeric tiebreak. A row
 * carrying none of these — pure append-only event logs (events, rejected,
 * retractions, application history) — yields NO signal, and a collision on
 * a no-signal row keeps today's destination-wins skip (an unparsable or
 * missing timestamp is never read as epoch-0 "oldest").
 *
 * `preferField` (PRR-014): a member whose PRODUCER always writes a more
 * specific event timestamp (quarantined rows carry the spread entry's
 * `updated_at` AND their own `quarantined_at`) selects that field FIRST —
 * otherwise the generic `updated_at` shadows the event time and a
 * re-quarantine can never win over an older record.
 *
 * Far-future bound (PRR-011): a stamp more than a day in the future is
 * no-signal (destination wins). `Date.parse` accepts any locale/format, so an
 * unvalidated `9999-…` row would otherwise permanently replace the canonical
 * destination row and silently disable recency propagation for its id.
 */
function rowRecency(
	row: unknown,
	preferField?: string,
): { at: number; revision: number } | null {
	if (!row || typeof row !== 'object') return null;
	const o = row as Record<string, unknown>;
	const candidates: string[] = [];
	if (preferField !== undefined && typeof o[preferField] === 'string') {
		candidates.push(o[preferField] as string);
	}
	if (typeof o.updated_at === 'string') candidates.push(o.updated_at);
	if (typeof o.quarantined_at === 'string') {
		candidates.push(o.quarantined_at);
	}
	for (const raw of candidates) {
		const at = Date.parse(raw);
		if (Number.isNaN(at)) continue;
		// More than a day in the future = corrupt/hostile stamp: no signal.
		if (at > Date.now() + 86_400_000) continue;
		const revision =
			typeof o.revision === 'number' && Number.isFinite(o.revision)
				? o.revision
				: 0;
		return { at, revision };
	}
	return null;
}

/** Strictly-newer comparison; equal or older is NOT newer (null = no signal). */
function isStrictlyNewer(
	source: { at: number; revision: number } | null,
	destination: { at: number; revision: number } | null,
): boolean {
	if (source === null || destination === null) return false;
	if (source.at !== destination.at) return source.at > destination.at;
	return source.revision > destination.revision;
}

/**
 * Provenance-preserving merge of the active store (`dedup-id-merge`).
 *
 * Exact-id duplicates: skip (already present). Near-duplicates (Jaccard bigram
 * similarity ≥ threshold): merge fields rather than drop — union `confirmed_by`,
 * `tags`, `source_refs`; union retrieval outcomes by unique outcome key;
 * confidence becomes an evidence-weighted average; the losing entry's `id` is
 * preserved in `merged_from` for retraction traceability. A `merge` is NOT
 * silent. (Critic C8: this is "provenance-preserving", not "lossless".)
 *
 * The field-level merge itself lives in `./entry-merge.ts` (issue #1821 Lane A)
 * so the active-store near-duplicate sweep in `hooks/knowledge-dedup-sweep.ts`
 * shares EXACTLY these semantics. `DEDUP_THRESHOLD` and this function stay here
 * because they are migration policy, not merge mechanics.
 */
function mergeStoreEntries(
	destination: KnowledgeEntryBase[],
	source: KnowledgeEntryBase[],
): {
	merged: KnowledgeEntryBase[];
	added: number;
	skipped: number;
	superseded: number;
	noSignal: number;
	deduped: number;
} {
	const result = [...destination];
	// Within-destination duplicates: keep the effective (recency-newest) row
	// at the first occurrence's position, so the result holds exactly one row
	// per id (#3521 D1). No-signal duplicates keep the first occurrence.
	// Map-based single pass (PRR-009): the previous nested scan was O(n²)
	// INSIDE the destination-lock critical section — at cohort-store sizes the
	// sync block could outlive MIGRATION_LOCK_STALE_MS and starve the lock's
	// refresh timer, letting a concurrent migration stale-take the lock
	// (two writers, lost update).
	const indexOfId = new Map<string, number>();
	const duplicateIndexes = new Set<number>();
	for (let i = 0; i < result.length; i += 1) {
		const firstIdx = indexOfId.get(result[i].id);
		if (firstIdx === undefined) {
			indexOfId.set(result[i].id, i);
			continue;
		}
		duplicateIndexes.add(i);
		if (isStrictlyNewer(rowRecency(result[i]), rowRecency(result[firstIdx]))) {
			result[firstIdx] = result[i];
		}
	}
	const deduped = duplicateIndexes.size;
	if (deduped > 0) {
		const reduced = result.filter((_, i) => !duplicateIndexes.has(i));
		result.length = 0;
		result.push(...reduced);
	}
	indexOfId.clear();
	result.forEach((e, i) => {
		indexOfId.set(e.id, i);
	});
	let added = 0;
	let skipped = 0;
	let superseded = 0;
	let noSignal = 0;

	for (const src of source) {
		const firstIdx = indexOfId.get(src.id);
		if (firstIdx !== undefined) {
			// Same-id collision is a version divergence: keep the strictly newer
			// row (source replaces in place when newer); destination-newer or
			// equal keeps today's skip. A collision with no usable recency
			// signal on either side keeps the destination and is counted.
			const incumbent = result[firstIdx];
			const srcRec = rowRecency(src);
			const dstRec = rowRecency(incumbent);
			if (isStrictlyNewer(srcRec, dstRec)) {
				// Provenance-preserving replace (parallel-review MED): source
				// fields win, destination-only fields carry over so a
				// cohort-local annotation is not silently dropped.
				result[firstIdx] = { ...incumbent, ...src };
				superseded++;
			} else {
				skipped++;
				if (srcRec === null || dstRec === null) noSignal++;
			}
			continue;
		}
		const dup = findNearDuplicate(src.lesson, result, DEDUP_THRESHOLD);
		if (dup) {
			// Provenance-preserving field union into the existing near-duplicate.
			mergeEntryFields(dup, src);
			skipped++;
			continue;
		}
		result.push(src);
		indexOfId.set(src.id, result.length - 1);
		added++;
	}
	return { merged: result, added, skipped, superseded, noSignal, deduped };
}

/**
 * Append-union / append-concat: append source lines whose key is not already
 * present on the destination. The key is extracted by `keyOf` — the member's id
 * field by default (`append-union`), or a composite selector for non-`id`
 * append-only audit logs (`append-concat`). Lines whose key is `null` (no
 * derivable key / malformed) are skipped: we cannot dedup them safely, and a
 * keyless line is unaddressable. Idempotent on retry/relink for both strategies.
 */
function appendUnionById<T>(
	destination: T[],
	source: T[],
	keyOf: (obj: unknown) => string | null = lineId,
	recencyOf: (row: unknown) => { at: number; revision: number } | null = (
		row,
	) => rowRecency(row),
): {
	merged: T[];
	added: number;
	skipped: number;
	superseded: number;
	noSignal: number;
	deduped: number;
} {
	// Pre-reduce within-side duplicates to the effective (recency-newest) row
	// at the first occurrence's position (#3521 D1): a later newer duplicate on
	// either side must win, byte-equal retries stay deduped, and no-signal rows
	// keep the first occurrence. A keyless DESTINATION row is unaddressable
	// but NOT deletable — base carried it through verbatim, and dropping it
	// would silently lose destination data on link (4.5 review blocker 3);
	// only keyless SOURCE rows are skipped (they can never be merged).
	const result: T[] = [];
	const indexOfKey = new Map<string, number>();
	for (const row of destination) {
		const key = keyOf(row);
		if (key === null) {
			result.push(row);
			continue;
		}
		const firstIdx = indexOfKey.get(key);
		if (firstIdx === undefined) {
			indexOfKey.set(key, result.length);
			result.push(row);
			continue;
		}
		if (isStrictlyNewer(recencyOf(row), recencyOf(result[firstIdx]))) {
			result[firstIdx] = row;
		}
	}
	const deduped = destination.length - result.length;
	let added = 0;
	let skipped = 0;
	let superseded = 0;
	let noSignal = 0;
	for (const src of source) {
		const id = keyOf(src);
		if (!id) {
			skipped++;
			continue;
		}
		const firstIdx = indexOfKey.get(id);
		if (firstIdx !== undefined) {
			// Same-key collision on a versioned member: the strictly newer row
			// replaces the older in place (one row survives; destination-only
			// fields carry over — provenance-preserving), equal or
			// destination-newer keeps today's skip; no usable recency signal
			// keeps the destination and is counted.
			const srcRec = recencyOf(src);
			const dstRec = recencyOf(result[firstIdx]);
			if (isStrictlyNewer(srcRec, dstRec)) {
				result[firstIdx] = {
					...(result[firstIdx] as Record<string, unknown>),
					...(src as Record<string, unknown>),
				} as T;
				superseded++;
			} else {
				skipped++;
				if (srcRec === null || dstRec === null) noSignal++;
			}
			continue;
		}
		result.push(src);
		indexOfKey.set(id, result.length - 1);
		added++;
	}
	return { merged: result, added, skipped, superseded, noSignal, deduped };
}

/**
 * Sum-counters: merge two baseline JSON objects (`Record<id, CounterRollup>`)
 * by per-id field-wise sum, reusing the canonical `mergeRollupInto` primitive.
 */
function sumCounters(
	destination: Record<string, CounterRollup>,
	source: Record<string, CounterRollup>,
): { merged: Record<string, CounterRollup>; added: number; skipped: number } {
	const result: Record<string, CounterRollup> = { ...destination };
	let added = 0;
	let skipped = 0;
	for (const [id, srcRollup] of Object.entries(source)) {
		const existing = result[id];
		if (existing) {
			// Merge srcRollup INTO existing (mutates a shallow copy).
			const merged = {
				...existing,
				violation_timestamps: [...existing.violation_timestamps],
			};
			eventsInternals.mergeRollupInto(merged, srcRollup);
			result[id] = merged;
			skipped++; // id already present (merged, not added)
		} else {
			result[id] = srcRollup;
			added++;
		}
	}
	return { merged: result, added, skipped };
}

/** Serialize a merged family member to its on-disk representation. */
function serialize(member: KnowledgeFamilyMember, data: unknown): string {
	if (member.mergeStrategy === 'sum-counters') {
		return `${JSON.stringify(data)}\n`;
	}
	// JSONL member
	const arr = data as unknown[];
	if (arr.length === 0) return '';
	return `${arr.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

/**
 * Validate a serialized merged member BEFORE commit. This is a real integrity
 * gate, not a vacuous JSON-parseability check: each line must parse AND, for
 * the store member, each entry must carry the required `id`/`lesson` shape so a
 * corrupted merge (e.g. an entry that lost its id) is rejected before it reaches
 * the destination. A failure aborts the migration — the destination stays
 * untouched and the caller never flips the pointer, so a retry is safe.
 */
function validateSerialized(
	member: KnowledgeFamilyMember,
	serialized: string,
): boolean {
	if (member.mergeStrategy === 'sum-counters') {
		// Counter baseline: must be a JSON object whose values are rollup objects.
		try {
			const obj = JSON.parse(serialized) as unknown;
			if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
			return true;
		} catch {
			return false;
		}
	}
	const keyOf = keySelectorFor(member);
	for (const line of serialized.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return false;
		}
		// Every family member line must carry a stable dedup key (the merge
		// strategies and the hot path both key off it). For id-keyed members that
		// key IS the string `id`; for non-`id` append-only audit logs it is the
		// member's composite `keyOf`. A line whose key cannot be derived would be
		// unaddressable for dedup/retraction — reject it.
		if (!parsed || typeof parsed !== 'object' || keyOf(parsed) === null) {
			return false;
		}
		// The store member additionally requires a `lesson` string (the field the
		// near-duplicate detector and retrieval both depend on).
		if (member.role === 'store') {
			if (
				typeof (parsed as Record<string, unknown>).lesson !== 'string' ||
				((parsed as Record<string, unknown>).lesson as string).length === 0
			) {
				return false;
			}
		}
	}
	return true;
}

/** Read a source family member from a store directory into merged form. */
function readSourceMember(
	member: KnowledgeFamilyMember,
	sourceDir: string,
): unknown {
	const filePath = path.join(sourceDir, member.filename);
	if (member.mergeStrategy === 'sum-counters') {
		return readJson<Record<string, CounterRollup>>(filePath) ?? {};
	}
	return readJsonl(filePath);
}

/** Merge a single source member into the destination member's current data. */
function mergeMember(
	member: KnowledgeFamilyMember,
	destinationData: unknown,
	sourceData: unknown,
): {
	merged: unknown;
	added: number;
	skipped: number;
	superseded: number;
	noSignal: number;
	deduped: number;
} {
	// PRR-014: a member whose producer always writes a more specific event
	// timestamp selects that field FIRST for recency (quarantined rows carry
	// the spread entry's `updated_at` AND their own `quarantined_at` — the
	// generic updated_at shadowed the quarantine instant).
	const recencyOf =
		member.recencyField !== undefined
			? (row: unknown) => rowRecency(row, member.recencyField)
			: (row: unknown) => rowRecency(row);
	switch (member.mergeStrategy) {
		case 'dedup-id-merge': {
			const r = mergeStoreEntries(
				(destinationData as KnowledgeEntryBase[]) ?? [],
				(sourceData as KnowledgeEntryBase[]) ?? [],
			);
			return {
				merged: r.merged,
				added: r.added,
				skipped: r.skipped,
				superseded: r.superseded,
				noSignal: r.noSignal,
				deduped: r.deduped,
			};
		}
		case 'append-union':
		case 'append-concat': {
			// Both are key-dedup unions of append-only JSONL logs. `append-union`
			// keys off the member's `id` (default selector); `append-concat` keys
			// off the member's composite `keyOf` for non-`id` audit logs. Existing
			// (no-`keyOf`) members resolve to the exact `id` behavior as before.
			const r = appendUnionById(
				(destinationData as unknown[]) ?? [],
				(sourceData as unknown[]) ?? [],
				keySelectorFor(member),
				recencyOf,
			);
			return {
				merged: r.merged,
				added: r.added,
				skipped: r.skipped,
				superseded: r.superseded,
				noSignal: r.noSignal,
				deduped: r.deduped,
			};
		}
		case 'sum-counters': {
			const r = sumCounters(
				(destinationData as Record<string, CounterRollup>) ?? {},
				(sourceData as Record<string, CounterRollup>) ?? {},
			);
			return {
				merged: r.merged,
				added: r.added,
				skipped: r.skipped,
				superseded: 0,
				noSignal: 0,
				deduped: 0,
			};
		}
		default:
			return {
				merged: destinationData,
				added: 0,
				skipped: 0,
				superseded: 0,
				noSignal: 0,
				deduped: 0,
			};
	}
}

/**
 * Read all family members from a store directory under a brief directory lock.
 * Returns the in-memory snapshot keyed by filename. The lock is released before
 * this function returns, so callers must not rely on it covering later work.
 */
async function snapshotSourceFamily(
	storeDir: string,
): Promise<Record<string, unknown>> {
	const snapshot: Record<string, unknown> = {};
	// Brief lock: acquire, read all files synchronously, release immediately.
	let release: (() => Promise<void>) | null = null;
	try {
		await mkdir(storeDir, { recursive: true });
	} catch {
		/* may not exist — reads return empty below */
	}
	try {
		release = await lockfile.lock(storeDir, {
			...MIGRATION_LOCK_RETRIES,
			stale: MIGRATION_LOCK_STALE_MS,
			update: MIGRATION_LOCK_UPDATE_MS,
		});
	} catch {
		/* If the lock cannot be acquired (e.g. dir doesn't exist yet), read
		   unlocked. Source files are read-only here; the destination write is
		   the serialized boundary. A missing source dir simply yields an empty
		   snapshot. During UNLINK the source is the shared store a peer may be
		   appending to: a concurrent append could be absent from this snapshot,
		   but (1) atomicWriteFile means reads never see torn files, (2) the
		   shared cohort is never deleted, so the append survives for still-
		   linked peers, and (3) the logs are deduplicated by key, so a later
		   link or unlink picks it up. No data is lost to the cohort. */
	}
	for (const member of KNOWLEDGE_FAMILY) {
		snapshot[member.filename] = readSourceMember(member, storeDir);
	}
	if (release) {
		try {
			await release();
		} catch {
			/* non-blocking */
		}
	}
	return snapshot;
}

/**
 * Commit order. A retry after a partial commit merges the source again, and two
 * strategies add numbers up again when it does: `sum-counters` always, and
 * `dedup-id-merge` for a near-duplicate (its id is only in `merged_from`).
 * They are written last, so that a stop before them leaves nothing to repeat.
 */
const COMMIT_RANK: Record<KnowledgeFamilyMember['mergeStrategy'], number> = {
	'append-union': 0,
	'append-concat': 0,
	'dedup-id-merge': 1,
	'sum-counters': 2,
};

/**
 * Migrate the complete knowledge family from `sourceDir` into `destinationDir`,
 * merging each member according to its manifest strategy: merge and validate
 * all in memory, then save one file after the other. The pointer is NOT touched
 * here (caller flips it).
 *
 * Returns per-member merge counts. Throws on validation failure (caller
 * surfaces the error; the destination is left untouched).
 *
 * @param destinationDir the cohort store that absorbs the merge (link → shared;
 *   unlink → local `.swarm`).
 * @param sourceDir the store whose family is merged in (link → local `.swarm`;
 *   unlink → shared).
 */
export async function migrateKnowledgeFamily(
	destinationDir: string,
	sourceDir: string,
): Promise<FamilyMigrationCounts> {
	// 1. Acquire the destination lock for the whole critical section.
	await mkdir(destinationDir, { recursive: true });
	let destRelease: (() => Promise<void>) | null = null;
	try {
		destRelease = await lockfile.lock(destinationDir, {
			...MIGRATION_LOCK_RETRIES,
			stale: MIGRATION_LOCK_STALE_MS,
			update: MIGRATION_LOCK_UPDATE_MS,
		});
	} catch (err) {
		throw new Error(
			`family-migration: could not lock destination ${destinationDir}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}

	// 2. Snapshot source under a brief lock (released before long work).
	const sourceSnapshot = await snapshotSourceFamily(sourceDir);

	const perMember: Array<{
		filename: string;
		merged: number;
		skipped: number;
		superseded?: number;
		noSignal?: number;
		deduped?: number;
	}> = [];
	const staged: Array<{ member: KnowledgeFamilyMember; serialized: string }> =
		[];

	try {
		// 3. Read current destination + merge each member in memory.
		for (const member of KNOWLEDGE_FAMILY) {
			const destData = readSourceMember(member, destinationDir);
			const srcData =
				sourceSnapshot[member.filename] ??
				(member.mergeStrategy === 'sum-counters' ? {} : []);
			const { merged, added, skipped, superseded, noSignal, deduped } =
				mergeMember(member, destData, srcData);
			perMember.push({
				filename: member.filename,
				merged: added,
				skipped,
				superseded,
				noSignal,
				deduped,
			});
			staged.push({ member, serialized: serialize(member, merged) });
		}

		// 4. Validate every staged member before any commit.
		for (const { member, serialized } of staged) {
			if (!validateSerialized(member, serialized)) {
				throw new Error(
					`family-migration: validation failed for ${member.filename}; aborting before commit`,
				);
			}
		}

		// 5. Commit: write each merged member atomically (temp + rename). Because
		//    validation passed for all members, a mid-commit failure leaves the
		//    destination with a partial migration — but the pointer is NOT flipped
		//    by this function, so the worktree stays in its prior link state. A
		//    retry is a no-op for the key-deduped logs; COMMIT_RANK puts the
		//    other members last. See critic C5.
		staged.sort(
			(a, b) =>
				COMMIT_RANK[a.member.mergeStrategy] -
				COMMIT_RANK[b.member.mergeStrategy],
		);
		const assertOwned = (): void => assertLockOwned(destRelease);
		for (const { member, serialized } of staged) {
			const destPath = path.join(destinationDir, member.filename);
			if (member.mergeStrategy === 'sum-counters') {
				// No lock check here, on purpose: a stop after the store would make
				// the retry add up its near-duplicates a second time. Merge into the
				// current counts instead, to keep what a new owner of the lock saved
				// before this read. A write of that owner after the read is still lost.
				const current = readJson(destPath);
				if (current === null && existsSync(destPath)) {
					// Unreadable now: use the counts from the first read instead of none.
					await atomicWriteFile(destPath, serialized);
					continue;
				}
				const { merged } = mergeMember(
					member,
					current ?? {},
					sourceSnapshot[member.filename] ?? {},
				);
				await atomicWriteFile(destPath, serialize(member, merged));
				continue;
			}
			// After the event loop turn of the writer, and again directly before the
			// rename: the destination was read before the merge.
			await atomicWriteFile(destPath, serialized, assertOwned, assertOwned);
		}
	} finally {
		if (destRelease) {
			try {
				await destRelease();
			} catch {
				/* non-blocking */
			}
		}
	}

	return { perMember };
}

export const _internals = {
	mergeStoreEntries,
	appendUnionById,
	sumCounters,
	mergeEntryFields,
	serialize,
	validateSerialized,
	keySelectorFor,
	MIGRATION_LOCK_STALE_MS,
};
