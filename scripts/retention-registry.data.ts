/**
 * The complete retention and read-amplification registry (issue #2036).
 *
 * This is DATA, deliberately not prose: the CI check
 * (`scripts/check-retention-registry.ts`), the unit tests, and
 * `docs/observability-retention-registry.md` all assert against this single
 * artifact, mirroring the `EVENT_CATALOG` / `LEGACY_ADAPTER_RULES` precedent
 * from issue #2029. It lives under `scripts/` — NOT `src/` — so it can never
 * drift into the plugin bundle or the initialization path (AGENTS.md
 * invariants 1 and 2 are not touched by construction).
 *
 * Every row names a durable stream family on `main` @ `79fbf3ae` (the
 * fresh-main tree the 8+1-lane localization sweep verified; see the issue
 * trace). Line citations were verified against that tree and are
 * ungated — treat them as "verified as of" pointers, not standing
 * guarantees (the same caveat `docs/observability-event-contract.md` §6
 * carries). The mechanical guarantees are the writer-module coverage
 * ratchet and the disposition rules in the check script.
 *
 * Disposition rules (issue #2036): every row must end in exactly one of
 *   - fix-in-issue  — a linked implementation issue in the #2029–#2051
 *                     sequence, or sequence-amendment issue #2309;
 *   - retain-by-design — citing the authoritative durability/lifecycle
 *                     requirement plus bounded reader/close proof;
 *   - not-a-defect    — citing the source proof (bounded queue, batch-scoped
 *                     artifact, or hard byte bound).
 * `defer` / `unknown` / `TBD` / "future issue" are not completed rows and
 * fail the check.
 */

export type StateClass =
	| 'authoritative'
	| 'operational'
	| 'derived-rebuildable'
	| 'governed-content';

export type PrivacyClass = 'metadata' | 'content' | 'mixed';

export type LimitScope = 'global' | 'per-trigger' | 'per-key' | 'session-scoped' | 'none';

export type CanonicalRoot =
	| 'project-swarm'
	| 'platform-config'
	| 'xdg-cache'
	| 'worktree'
	| 'outside-swarm'
	| 'planned';

/**
 * Membership of a single flat `.swarm/` artifact in the two `/swarm close`
 * artifact arrays (`ARCHIVE_ARTIFACTS`, `ACTIVE_STATE_TO_CLEAN` in
 * `src/commands/close.ts`) — issue #1534 recurrence guardrail.
 *
 * These values describe ARRAY MEMBERSHIP ONLY, deliberately, because that is
 * what is mechanically checkable. They are NOT a summary of everything close
 * does to the file: `context.md` is `archive-only` here AND separately
 * rewritten to a stub, and `close-summary.md` is `archive-only` here because
 * it is written after the clean stage. The prose `closePolicy` field remains
 * the place for that narrative; this field is the machine-checked half.
 */
export type CloseArrayMembership =
	| 'archive+clean'
	| 'archive-only'
	| 'clean-only'
	| 'neither';

export type Disposition =
	| { kind: 'fix-in-issue'; issue: number; note: string }
	| { kind: 'retain-by-design'; citation: string }
	| { kind: 'not-a-defect'; proof: string };

export interface RetentionRow {
	/** Stable slug; must appear verbatim in the registry doc. */
	id: string;
	/** Issue #2036 category (1–9). */
	category: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
	/** Path grammar under the canonical root. */
	pathGrammar: string;
	canonicalRoot: CanonicalRoot;
	/**
	 * Source modules that own this stream's writes. The coverage ratchet in
	 * `check-retention-registry.ts` requires every writing module under
	 * `src/` to appear in exactly one row (or in EXEMPT_WRITER_MODULES).
	 */
	writerModules: readonly string[];
	/** Writer symbols with file:line citations. */
	writerCitations: readonly string[];
	/** Reader symbols with file:line + read-pattern citations. */
	readerCitations: readonly string[];
	schemaVersion: string;
	stateClass: StateClass;
	privacyClass: PrivacyClass;
	/**
	 * Issue #2483 ratchet rung 1 — a REVIEWED exemption for a row with
	 * `stateClass: 'authoritative'` whose `pathGrammar` is a direct-file
	 * store (does not route through `swarm.db`). The `reason` must restate
	 * the row's own durability justification — why the authority lives in a
	 * direct file and cannot migrate to the swarm.db surface — and
	 * `reviewedIssue` names the issue under which that durability decision
	 * was reviewed or the migration is owned (e.g. plan-ledger names #2484).
	 * Optional on the type; REQUIRED at check time by
	 * `collectRowShapeErrors` (scripts/check-retention-registry.ts) for
	 * every authoritative direct-file row.
	 */
	directFileExemption?: { reason: string; reviewedIssue: number };
	writeLimits: {
		/** Human-readable bound statement (constants + values). */
		bound: string;
		scope: LimitScope;
		/**
		 * What makes the KEYSPACE finite, with a path:line citation.
		 *
		 * Issue #2038 recurrence guardrail. A `scope: 'per-key'` cap bounds each
		 * KEY's history, not the STORE: steady-state size is
		 * O(distinct-keys x per-key-cap), so the row is bounded only if the set
		 * of keys is itself finite. In #2038 the key was `skillPath` and a
		 * 500-entry-per-skill prune was mistaken for a global bound while the
		 * set of skill paths was unbounded.
		 *
		 * A keyspace is finite iff EITHER the key domain is a closed set (an
		 * enum/union, or an index bounded by a max-concurrency constant) OR
		 * something deletes keys on a GLOBAL trigger. A per-key cap is never an
		 * answer to this field — it is the thing this field exists to qualify.
		 *
		 * Optional on the type because it is meaningless for
		 * global/per-trigger/session-scoped/none rows; `check-retention-registry.ts`
		 * REQUIRES it for per-key rows whose disposition is not fix-in-issue, and
		 * rejects a value that declares the keyspace unbounded (such a row is the
		 * #2038 defect class and must be fix-in-issue, not bounded-by-design).
		 */
		keyspaceBound?: string;
		citation: string;
	};
	readBound: {
		/** full-file | tail | line-bounded | indexed | directory-scan | write-only */
		pattern: string;
		// NOTE: `sync` satisfies the issue-required "sync/async behavior" column
		// as documentation-as-data for the doc/human rendering; the gate does not
		// (and need not) mechanically consume it.
		bound: string;
		sync: boolean;
		citation: string;
	};
	lockModel: string;
	crashBehavior: string;
	/** What `/swarm close` (finalize) does: archived+cleaned / archived-only / cleaned-only / untouched / rewritten-stub / n-a. */
	closePolicy: string;
	/**
	 * Issue #1534 recurrence guardrail — the machine-checked half of
	 * `closePolicy`. Maps each flat file this row owns DIRECTLY under `.swarm/`
	 * to its membership in close.ts's `ARCHIVE_ARTIFACTS` /
	 * `ACTIVE_STATE_TO_CLEAN` arrays, which
	 * `collectCloseLifecycleCoherenceErrors` (scripts/check-retention-registry.ts)
	 * verifies against the real arrays parsed out of close.ts.
	 *
	 * Optional on the TYPE because most rows own directories, templated paths,
	 * or state outside `.swarm/` and have nothing to declare. The gate REQUIRES
	 * it at check time for every `project-swarm` row whose `pathGrammar` names a
	 * literal flat `.swarm/<file>`, and requires every close.ts array entry to
	 * be declared by exactly one row — so an artifact cannot be wired into close
	 * without a registry row, nor registered without stating what close does
	 * with it. Keys are bare filenames (no `.swarm/` prefix).
	 */
	closeArrayMembership?: Readonly<Record<string, CloseArrayMembership>>;
	/** What `/swarm reset-session` and `/swarm reset` do. */
	resetPolicy: string;
	legacyCompatibility: string;
	/**
	 * A legacy surface enrolled in a bounded, cross-driver compatibility
	 * program.  The program data lives with the authoritative retention row so
	 * a migration/retirement path cannot be maintained in a second checklist.
	 */
	issue2487Legacy?: {
		path: string;
		sourceFile: string;
		tokens: readonly string[];
		readers: readonly string[];
		writers: readonly string[];
	};
	healthSignal: string;
	/** Owning issue ("#NNNN") or "this-gate" for rows this PR ratifies. */
	owner: string;
	disposition: Disposition;
}

export const RETENTION_REGISTRY: readonly RetentionRow[] = [
	// ─────────────────────────────────────────────────────────────────────────
	// Category 1 — core telemetry and event streams
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'telemetry-jsonl',
		category: 1,
		pathGrammar: '.swarm/telemetry.jsonl (+ single rotated .1)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/telemetry.ts'],
		writerCitations: [
			'src/telemetry.ts:295 emit() — stream.write at :320',
			'src/telemetry.ts:250 initTelemetry() — createWriteStream append at :264',
			'src/telemetry.ts:380 rotateTelemetryIfNeeded() — renameSync at :394',
		],
		readerCitations: [
			'src/services/cost-accounting.ts:133 readTelemetryEvents — FULL-FILE both generations via temp-snapshot copy (:150,:164), sync',
			'src/evaluation/gate-stats.ts:65 telemetryStats — FULL-FILE readFileSync both generations (:75,:78), sync',
			'in-process addTelemetryListener heartbeat src/telemetry.ts:146-163 — no disk read',
		],
		schemaVersion: 'none (event discriminator only; lossy projection documented in docs/observability-event-contract.md §4)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'ROTATION_CHECK_INTERVAL=50 emits; rotate at 10 MiB (rotateTelemetryIfNeeded maxBytes, src/telemetry.ts:225,:367); exactly one .1 generation (renameSync overwrites)',
			scope: 'global',
			citation: 'src/telemetry.ts:225,367,394',
		},
		readBound: {
			pattern: 'full-file',
			bound: '≤ 2×10 MiB — both readers full-read but the rotation is a hard source-proven byte ceiling',
			sync: true,
			citation: 'src/telemetry.ts:356 (10 MiB) + cost-accounting.ts:137-140 (reads .1 then active)',
		},
		lockModel: 'none — single module-scoped write stream; rotation only from the throttled emit path',
		crashBehavior: 'append stream; torn trailing line tolerated (both readers JSON.parse try/catch); flushAndDrainTelemetry replaces stream handle before end() (src/telemetry.ts:998-1041)',
		closePolicy: 'archived+cleaned — flush (src/commands/close/archive-stage.ts:161-204), ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:50-51), ACTIVE_STATE_TO_CLEAN (src/commands/close/constants.ts:169-174)',
		closeArrayMembership: {
			'telemetry.jsonl': 'archive+clean',
			'telemetry.jsonl.1': 'archive+clean',
		},
		resetPolicy: 'reset-session does not touch it; /swarm close is the lifecycle boundary',
		legacyCompatibility: 'LEGACY_TELEMETRY_SOURCE_STORE (src/observability/legacy.ts:22); toLegacyTelemetryLine byte-identical projection (src/observability/observe.ts:334)',
		issue2487Legacy: { path: '.swarm/telemetry.jsonl(.1)', sourceFile: 'src/observability/legacy.ts', tokens: ['telemetry.jsonl', 'LEGACY_TELEMETRY_SOURCE_STORE'], readers: ['src/db/observability-event-store.ts:syncObservabilityImport', 'src/observability/legacy.ts:LEGACY_TELEMETRY_SOURCE_STORE'], writers: ['src/telemetry.ts:emit'] },
		healthSignal: 'rotation events observable via file presence; consumers degrade on malformed lines',
		owner: '#2051 (legacy-path retirement/migration owner); this gate (ratification)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Hard 10 MiB rotation + single-archive continuity (src/telemetry.ts:356,927) bounds every full-file reader at ≤20 MiB — the issue-directed reading ("document single-archive continuity and later migration owner rather than calling it unbounded"). Legacy retirement is owned by #2051.',
		},
	},
	{
		id: 'events-jsonl',
		category: 1,
		pathGrammar: '.swarm/events.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/events/core-events.ts'],
		writerCitations: [
			'ONE canonical append seam — appendCoreEventSync (src/events/core-events.ts) — since issue #2039; every former direct writer (29 sites across 24 modules: curator, delegation-gate x3, pr-workflow-gate x5, pr-workflow-response-gate, full-auto intercept/delegation/input-probe, oversight, auto-review, adversarial-detector, delegation-sanitizer, knowledge gates x2, knowledge-curator, skill-propagation-gate, file-authority, role-filter, phase-complete, scope-persistence, rollback x2, lane-permissions, coder-settlement x2, stage-a-repair x2, checkpoint, spec-drift-recovery, prepare-pr-workflow-checkout x2, plan-manager spec_stale_detected, steering-consumed record) now calls the seam; scripts/check-core-events-usage.ts ratchets against new direct mentions',
			'src/events/core-events.ts appendCoreEventSync — per-write exclusive .swarm/events.lock (wx owner-payload, fenced dead-owner recovery), torn-tail re-framing, closed-set authority indexing',
		],
		readerCitations: [
			'src/events/core-events.ts readCoreEvents — tail-bounded (readMaxBytes 3 MiB), manifest-stripped, coverage complete/truncated/empty',
			'src/events/core-events.ts getCoreEventLifetimeCount — manifest folded.totalEvents + window count (context-budget turn proxy)',
			'src/events/core-events.ts getCoderRetryEscalationActions / hasSpecDriftAuditEvent / hasTaskRepairAuditEvent — authoritative index + bounded window fallback',
			'src/hooks/curator.ts runCuratorPhase — bounded window + filterPhaseEvents; truncated coverage disclosed via curator audit line',
			'src/tools/curator-analyze.ts — bounded window + filterPhaseEvents',
			'src/hooks/steering-consumed.ts createSteeringConsumedHook — bounded window set-diff',
			'src/services/diagnose-service.ts checkEventStreamIntegrity + checkSteeringDirectives — bounded window validation + coverage wording',
			'src/services/session-reflection.ts gatherLedgerRejections — live read via readCoreEvents; archived-copy fallback unchanged',
		],
		schemaVersion: 'v1 swarm-events-manifest header + retained window (issue #2039); event:/type: producer discriminators preserved unmodified',
		stateClass: 'operational',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'CORE_EVENT_LIMITS: activeMaxBytes 2 MiB (manifest+window), activeMaxEntries 20k, ageMaxMs 7d (operational entries; the closed authority set is exempt — it is INDEXED instead), compactMaxBytes 512 KiB/pass, checkInterval 25, maxLineBytes 256 KiB',
			scope: 'global',
			citation: 'src/events/core-events.ts CORE_EVENT_LIMITS (issue #2039)',
		},
		readBound: {
			pattern: 'manifest+retained-window (tail-bounded)',
			bound: 'readMaxBytes 3 MiB independent of total history; lifetime counts from the manifest header',
			sync: true,
			citation: 'src/events/core-events.ts readCoreEvents / getCoreEventLifetimeCount',
		},
		lockModel: 'exclusive .swarm/events.lock (wx owner-payload create, fenced ESRCH-only dead-owner break, bounded brief retry) held by EVERY write — appends, compaction, authority-index updates, finalize; the former per-site tryAcquireLock/proper-lockfile sentinels on this file are all removed (single-lock discipline, no nesting)',
		crashBehavior: 'atomic single-file rewrites (PID-scoped tmp + byte-verified rename; in-memory manifest/framing validation pre-rename); torn trailing line skipped + counted corrupt, re-framed on next append; legacy header-less files migrate in bounded fold passes',
		closePolicy: 'finalizeCoreEventsForClose under the store lock (legacy drain to convergence + compaction + validated cut) BEFORE the plain archive copy, then archived (ARCHIVE_ARTIFACTS) and cleaned (ACTIVE_STATE_TO_CLEAN) together with events-authority-index.json',
		closeArrayMembership: {
			'events.jsonl': 'archive+clean',
		},
		resetPolicy: 'reset-session unlinks events.jsonl + events-authority-index.json',
		legacyCompatibility: 'header-less files read bounded (newest window); authority lookups fall back to the retained-window scan so pre-store authority events stay answerable until folded; the fold pass indexes authority lines BEFORE removing them',
		issue2487Legacy: { path: '.swarm/events.jsonl', sourceFile: 'src/events/core-events.ts', tokens: ['events.jsonl', 'appendCoreEventSync'], readers: ['src/events/core-events.ts:readCoreEvents'], writers: ['src/events/core-events.ts:appendCoreEventSync'] },
		healthSignal: 'core_events_health (counts-only: accepted/compacted/retained/dropped/corrupt/authority_index_count/authority_evicted_count + timestamps + bytes)',
		owner: '#2051 (legacy-path retirement/migration owner); #2039 shipped the bounded store',
		disposition: {
			kind: 'retain-by-design',
			issue: 2039,
			citation:
				'PR 11 shipped the bounded single-file store (src/events/core-events.ts manifest header + retained window under CORE_EVENT_LIMITS) with manifest-stripped bounded reads, the authoritative events-authority-index partition for the 4 correctness event types, per-write exclusive locking, a validated close cut, the core_events_health signal, and the check:core-events usage ratchet; verified by tests/unit/events/*.',
			note: 'PR 11 converted the formerly unbounded shared bus into the bounded store; the four correctness-relevant event types are answered from the authoritative index, never from the compactable window alone.',
		},
	},
	{
		id: 'events-authority-index',
		category: 1,
		pathGrammar: '.swarm/events-authority-index.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/events/core-events.ts'],
		writerCitations: [
			'src/events/core-events.ts mergeAuthorityKeys — atomic rewrite (tmp+rename) under the store lock; maintained at append time, fold time (BEFORE an authority line leaves the window), and read time (self-heal, lock-free)',
		],
		readerCitations: [
			'src/events/core-events.ts getCoderRetryEscalationActions — delegation-gate retry escalation verdicts',
			'src/events/core-events.ts hasSpecDriftAuditEvent — spec-drift WAL COMMITTED idempotency',
			'src/events/core-events.ts hasTaskRepairAuditEvent — task-repair audit idempotency',
		],
		schemaVersion: 'v1 {version, entries: Record<authorityKey, lastSeenTs>, evicted}',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'The authoritative index is maintained in lock-step with events.jsonl itself — mergeAuthorityKeys runs under the same store lock at append, fold, and read time; moving it into swarm.db would split one store\'s append/fold/index atomicity across two lock domains (issue #2039 requirement 2/5).',
			reviewedIssue: 2039,
		},
		writeLimits: {
			bound: 'authorityIndexMaxEntries 20k FIFO (~2 MiB worst case); eviction counted in the persisted evicted counter and disclosed via core_events_health',
			scope: 'global',
			citation: 'src/events/core-events.ts CORE_EVENT_LIMITS.authorityIndexMaxEntries (issue #2039)',
		},
		readBound: {
			pattern: 'indexed',
			bound: 'whole-file JSON read of the capped index (~2 MiB worst case); misses fall back to the bounded retained-window scan',
			sync: true,
			citation: 'src/events/core-events.ts loadAuthorityIndex + the three authority queries',
		},
		lockModel: 'writes under the exclusive .swarm/events.lock store lock (append/fold paths); read-time self-heal uses a lock-free atomic rewrite (idempotent last-write-wins)',
		crashBehavior: 'atomic tmp+rename rewrite; corrupt index => authority consumers fail CLOSED with a typed error (the malformed-JSONL throw contract they replace); append-then-index crash window self-heals at fold/read time (at most one benign duplicate audit line)',
		closePolicy: 'archived (ARCHIVE_ARTIFACTS) and cleaned (ACTIVE_STATE_TO_CLEAN) together with events.jsonl — the WAL dirs it dedupes for are cleaned at the same boundary; known narrow residual: an asymmetric archive failure (index copy fails while the events copy succeeds) preserves the index while events.jsonl is cleaned, so a future session reusing an exact taskId/retryEpoch could inherit a prior escalation verdict — the index is rebuildable and this requires that exact one-file I/O failure',
		closeArrayMembership: {
			'events-authority-index.json': 'archive+clean',
		},
		resetPolicy: 'reset-session unlinks it with events.jsonl',
		legacyCompatibility: 'absent file => empty index; the retained-window scan keeps legacy in-window authority events answerable, and the fold pass indexes them before compaction removes the lines',
		healthSignal: 'core_events_health authority_index_count / authority_evicted_count',
		owner: '#2039',
		disposition: {
			kind: 'retain-by-design',
			issue: 2039,
			citation:
				'The authoritative partition issue #2039 requirement 2/5 requires: correctness lookups never depend on the compactable operational window; the index is maintained at append, fold, and read time so compaction cannot change a gate verdict (FIFO eviction past 20k is the only reachable absence — disclosed, and its consequence is one benign duplicate audit line).',
			note: 'Growth mirrors the never-deleted-within-session WAL population (one tiny entry per repair/escalation/drift transition) and resets at close with the WAL dirs.',
		},
	},
	{
		id: 'context-telemetry',
		category: 1,
		pathGrammar: '.swarm/context-telemetry.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/context-map/telemetry.ts'],
		writerCitations: ['src/context-map/telemetry.ts recordTelemetry — appended into bounded single-file store; compaction/finalize atomic rewrite (issue #2037)'],
		readerCitations: [
			'src/context-map/telemetry.ts getTelemetrySummary/readTelemetry — bounded read (manifest header + retained window), capped at CONTEXT_TELEMETRY_LIMITS.readMaxBytes (issue #2037)',
			'src/commands/context-map-stats.ts:11 — sole non-test consumer of getTelemetrySummary',
		],
		schemaVersion: '2 (manifest header, issue #2037)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'ACTIVE_MAX_BYTES=256KiB / ACTIVE_MAX_ENTRIES=10k / AGE_MAX_MS=30d (retained raw window); lifetime folded aggregate in manifest header', scope: 'global', citation: 'src/context-map/telemetry.ts CONTEXT_TELEMETRY_LIMITS (issue #2037)' },
		readBound: { pattern: 'manifest+retained-window', bound: 'READ_MAX_BYTES=280KiB (independent of total history)', sync: true, citation: 'src/context-map/telemetry.ts readBoundedChunk (issue #2037)' },
		lockModel: 'single-synchronous-writer; exclusive .swarm/context-telemetry.lock (wx, stale-broken) guards compaction/cutover vs a second plugin instance (issue #2037)',
		crashBehavior: 'atomic single-file rewrite (tmp+rename) — no partial-apply state; torn final tail tolerated (JSON.parse try/catch); legacy migrates incrementally on write path (issue #2037)',
		closePolicy: 'archived via ARCHIVE_ARTIFACTS as a validated cut (finalizeContextTelemetry folds tail before copy); NOT in ACTIVE_STATE_TO_CLEAN — persists across sessions; compaction is the retention mechanism',
		closeArrayMembership: {
			'context-telemetry.jsonl': 'archive-only',
		},
		resetPolicy: 'not reset; persists',
		legacyCompatibility: 'pre-#2037 header-less JSONL migrated in bounded passes on the write/close path; retained raw window + lifetime aggregate are backward-compatible with existing field surface',
		issue2487Legacy: { path: '.swarm/context-telemetry.jsonl', sourceFile: 'src/context-map/telemetry.ts', tokens: ['context-telemetry.jsonl', 'recordTelemetry'], readers: ['src/context-map/telemetry.ts:readTelemetry'], writers: ['src/context-map/telemetry.ts:recordTelemetry'] },
		healthSignal: 'context_telemetry_health (counts-only; accepted/compacted/retained/dropped/corrupt/oldest/newest/bytes), emitted on compaction & close (issue #2037)',
		owner: '#2037',
		disposition: {
			kind: 'retain-by-design',
			issue: 2037,
			citation:
				'PR 09 shipped the bounded single-file segmented store (src/context-map/telemetry.ts CONTEXT_TELEMETRY_LIMITS manifest header + retained window) with bounded reads (readBoundedChunk, READ_MAX_BYTES), atomic-rewrite compaction, a close finalize cut (close.ts ARCHIVE_ARTIFACTS), and the context_telemetry_health signal; verified by tests/unit/context-map/telemetry-bounded.test.ts.',
			note: 'PR 09 shipped the bounded single-file segmented store (manifest header + bounded retained window) with bounded reads, an atomic-rewrite compaction, a close finalize cut, and the context_telemetry_health signal.',
		},
	},
	{
		id: 'skill-usage',
		category: 1,
		pathGrammar:
			'.swarm/skill-usage.jsonl (+ .swarm/verdict-feedback-last-processed.json cursor)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/hooks/skill-usage-log.ts',
			'src/tools/phase-complete.ts',
		],
		writerCitations: [
			'src/hooks/skill-usage-log.ts:535 appendSkillUsageEntry — appendFileSync :624-628; enqueues into the sidecar FIRST (:614-621) before the JSONL append',
			'src/hooks/skill-usage-log.ts:1581 pruneSkillUsageLog — atomic temp+rename rewrite :1676-1681, applies applyRetention (:1022) and the marker-drop rewrite',
			'src/hooks/skill-usage-log.ts:326 appendFeedbackAppliedMarker — appendFileSync :341 (legacy pre-migration acknowledgment writer, retained for round-trip)',
		],
		readerCitations: [
			'src/hooks/skill-usage-log.ts:770 readSkillUsageEntries — bounded via readLogSlice :651-691, readMaxBytes=1,677,722 B, sync',
			'src/hooks/skill-usage-log.ts:745 readSkillUsageEntriesWithCoverage — same bound, additionally reports SkillUsageReadCoverage (truncatedRead + sidecar manifest coverage), sync',
			"src/hooks/skill-usage-log.ts:302 parseFeedbackMarker — parses feedback_applied markers during the migration's streaming acknowledgment pass (migrateLegacyLog pass 2, :1352-1371); legacy pre-migration reader only, sync",
			'src/hooks/skill-usage-log.ts:2109 applySkillUsageFeedback — reads the AUTHORITATIVE sidecar queue only (never the JSONL), async',
			'src/hooks/skill-usage-log.ts:808 readSkillUsageEntriesTail — TAIL 64 KiB (TAIL_BYTES_DEFAULT :782), sync',
			'src/services/session-reflection.ts:530 gatherSkillViolations — via tail reader',
		],
		schemaVersion: 'none on records (skillVersion versions the skill, not the record)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'HARD GLOBAL ceiling across all skills and marker types (issue #2038): maxEntries=5,000 / maxBytes=1.5 MiB / maxAgeMs=90d, with a per-skill floorPerSkill=20 guaranteed retained window; enforced by applyRetention (skill-usage-log.ts:1022-1123) on every compaction pass',
			scope: 'global',
			citation: 'src/hooks/skill-usage-pending.ts:86-101 SKILL_USAGE_LIMITS',
		},
		readBound: {
			pattern: 'mixed full-file + tail',
			bound: 'bounded — full readers capped at readMaxBytes=1,677,722 B (~1.6 MiB) via readLogSlice, which reports truncatedRead when a legacy oversized file is only partially read; tail reader 64 KiB (TAIL_BYTES_DEFAULT)',
			sync: true,
			citation: 'src/hooks/skill-usage-log.ts:651-691 readLogSlice; :782 TAIL_BYTES_DEFAULT',
		},
		lockModel: 'single shared .swarm/skill-usage.lock (openSync wx-create, stale-broken after SKILL_USAGE_LOCK_STALE_MS=5min); guards the sidecar and every migration/compaction touch of the JSONL; the enqueue path is exempt from skip-not-force and retries up to 5x/10ms, throwing (and aborting the append) on failure',
		crashBehavior: 'malformed JSONL lines skipped by JSON.parse try/catch (parseEntriesFromText :693-706); an overlong unassemblable line in the streaming reader is dropped and counted, not buffered without bound (streamLogLines :359-393); prune/compaction rewrite is atomic temp+rename (pruneSkillUsageLog :1581, rewrite :1676-1681); sidecar save is atomic temp+rename (savePendingDocument :796 -> savePendingDocumentAt, skill-usage-pending.ts:804-853, writeFileSync :821 + renameSync :822)',
		closePolicy: 'untouched — persists across sessions',
		closeArrayMembership: {
			'skill-usage.jsonl': 'neither',
			'verdict-feedback-last-processed.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'normalizeComplianceVerdict maps legacy violation→violated (skill-usage-log.ts:151-153); legacySkillUsageId mints a deterministic content-hash id for pre-id entries (:270-281); one-time migrateLegacyLog (:1291-1421) folds legacy actionable entries minus any feedback_applied-acknowledged ids into the sidecar; the whole migration runs on a staged copy that is published to the in-memory document only after savePendingDocument returns (stagePendingDocument :1209-1221 / adoptStagedDocument :1224-1233), so a failed sidecar write leaves the JSONL marker lines intact instead of dropping them ahead of a queue that was never written',
		healthSignal: 'skill_usage_health — counts-only (accepted/compacted/dropped/skills_dropped/corrupt/pending_retained/uncertain_retained/uncertain_expired/pending_evicted/no_source_knowledge/no_matching_knowledge/bump_retry/bump_unrecoverable/bump_applied_zero/pressure/curator_skipped/bytes/limit_bytes/oldest_timestamp/newest_timestamp/coverage), emitted on compaction/migration/consumption/pressure',
		owner: '#2038 (implemented)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Issue #2038 landed a hard global byte/age/count bound (SKILL_USAGE_LIMITS: maxEntries=5,000/maxBytes=1.5MiB/maxAgeMs=90d/floorPerSkill=20, src/hooks/skill-usage-pending.ts:85-101) enforced by applyRetention (src/hooks/skill-usage-log.ts:1022-1123), a bounded deterministic full reader (readLogSlice, :651-691, readMaxBytes=1,677,722 B) that reports truncatedRead rather than silently degrading, a shared stale-breakable lock (.swarm/skill-usage.lock, stale window SKILL_USAGE_LOCK_STALE_MS skill-usage-pending.ts:110), atomic temp+rename writes on both the JSONL compaction path (:1718-1723) and the new authoritative sidecar (skill-usage-pending.ts:803-853), and the skill_usage_health counts-only observability signal (skill-usage-pending.ts:1351-1385). The correctness gap the bound creates — an evicted-from-JSONL actionable verdict losing its feedback signal — is closed by enqueueSkillUsageFeedback (skill-usage-pending.ts:1171-1195), called BEFORE the JSONL append (skill-usage-log.ts:614-621) so eviction from the operational stream can never lose an un-consumed compliant/violated verdict; see the new skill-usage-pending row for that authoritative store\'s own bound. Enforcement is covered by tests/unit/hooks/skill-usage-bounds.test.ts (global ceiling, retention order, corrupt-line durability, migration) and tests/unit/hooks/skill-usage-pending.test.ts (queue budgets, terminal outcomes, quarantine), alongside tests/unit/hooks/skill-usage-log.test.ts and skill-usage-feedback.test.ts.',
		},
	},
	{
		id: 'skill-usage-pending',
		category: 1,
		pathGrammar: '.swarm/skill-usage-pending.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/skill-usage-pending.ts'],
		writerCitations: [
			'src/hooks/skill-usage-pending.ts:796 savePendingDocument — delegates to savePendingDocumentAt :804, writeFileSync tmp :820, renameSync :822 (atomic replace)',
			'src/hooks/skill-usage-pending.ts:1171 enqueueSkillUsageFeedback — under the lock, merges + bounds + saves (:1189-1191); the ONLY path exempt from skip-not-force (throws on lock failure)',
		],
		readerCitations: [
			'src/hooks/skill-usage-pending.ts:729 loadPendingDocument — via loadPendingDocumentAt :739, bounded by readMaxBytes=1,677,722 B (:757); oversized/corrupt documents are quarantined, never silently reset to empty (:781)',
			'src/hooks/skill-usage-pending.ts:864 readPendingManifest — cheap manifest-only read, statSync-mtime-keyed cache (:883-888), no records array materialized',
			'src/hooks/skill-usage-log.ts:745 readSkillUsageEntriesWithCoverage — folds readPendingManifest coverage into the JSONL read window',
			'src/hooks/skill-usage-log.ts:2109 applySkillUsageFeedback — sole consumer of the records array (via claimFeedbackRecords :-1-36), computes compliant/violated deltas from queue records only, never from JSONL entries',
		],
		schemaVersion: '1 (SKILL_USAGE_LIMITS.version, skill-usage-pending.ts:86)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Sole durable record of un-consumed actionable skill-usage verdicts, deliberately a sidecar to the bounded JSONL operational stream so eviction from skill-usage.jsonl can never lose a correctness signal (issue #2038 requirement); the queue carries its own hard global bound (queueMaxRecords 5,000 / 512 KiB).',
			reviewedIssue: 2038,
		},
		writeLimits: {
			bound: 'queueMaxRecords=5,000 / queueMaxBytes=512 KiB / maxAgeMs=90d (shared with the JSONL age budget) / maxAttempts=5 transient-retry ceiling, enforced by enforceQueueBounds on every enqueue, migration, and consumption pass',
			scope: 'global',
			citation: 'src/hooks/skill-usage-pending.ts:86-101 SKILL_USAGE_LIMITS',
		},
		readBound: {
			pattern: 'indexed',
			bound: 'single JSON document bounded at readMaxBytes=1,677,722 B (~1.6 MiB); oversized reads are quarantined (renamed aside) and counted, never truncated in place',
			sync: true,
			citation:
				'src/hooks/skill-usage-pending.ts:729 loadPendingDocument, via loadPendingDocumentAt :740-789',
		},
		lockModel: 'single shared .swarm/skill-usage.lock (openSync wx-create, stale-broken after SKILL_USAGE_LOCK_STALE_MS=5min, skill-usage-pending.ts:110); enqueue is exempt from skip-not-force (acquireSkillUsageLockOrThrow :535-546, 5 attempts/10ms, throws and aborts the caller\'s append on failure); maintenance/consumption skip on lock failure, never force',
		crashBehavior: 'atomic temp+rename replace (savePendingDocument :796 -> savePendingDocumentAt :804-853, writeFileSync :821 + renameSync :822); a corrupt or oversized document is quarantined (renamed to a timestamped .corrupt- file) rather than silently discarded (quarantinePendingDocument :700-718, invoked from loadPendingDocumentAt :782); an in_flight record whose claim outlives the lock stale-break window is resolved to uncertain — survives, stays visible, never replayed (resolveStaleInFlight :1207-1228)',
		closePolicy: 'untouched — persists across sessions (same lifecycle as .swarm/skill-usage.jsonl, which it backs)',
		closeArrayMembership: {
			'skill-usage-pending.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'migrated: false on a fresh/absent document signals the one-time legacy migration has not run; migrateLegacyLog (skill-usage-log.ts:1291-1422) folds pre-existing JSONL actionable entries (minus feedback_applied-acknowledged ids) into this store on first lock-taking touch, then sets migrated: true',
		healthSignal: 'skill_usage_health — same counts-only payload as the skill-usage row (buildSkillUsageHealthPayload, skill-usage-pending.ts:1351-1385), emitted via emitSkillUsageHealth (:1389-1401)',
		owner: '#2038 (implemented)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'This store is deliberately AUTHORITATIVE, not derived-rebuildable: it is the sole durable record of which actionable (compliant/violated) skill-usage verdicts have not yet been folded into knowledge confidence via bumpKnowledgeConfidenceBatchResult (src/hooks/knowledge-store.ts:1382), driven by applySkillUsageFeedback (src/hooks/skill-usage-log.ts:2109-2197). Nothing else on disk records that fact once an entry is evicted from the bounded JSONL operational stream (issue #2038 requirement: eviction from skill-usage.jsonl must lose no correctness signal). It carries its own hard global bound (queueMaxRecords=5,000/queueMaxBytes=512KiB, src/hooks/skill-usage-pending.ts:85-101) enforced by enforceQueueBounds (:1024-1080, oldest-uncertain-first eviction; an actionable record evicted by the budget is counted as pending_evicted + pressure rather than dropped, a deliberate divergence from approved plan section 4 recorded in evictionRank docblock :981-1012 — every discard counted via the durable counters, never silent), atomic temp+rename writes (savePendingDocument :796 via savePendingDocumentAt :804-853), a shared stale-breakable lock, and the skill_usage_health signal. Enforcement is covered by tests/unit/hooks/skill-usage-pending.test.ts and tests/unit/hooks/skill-usage-bounds.test.ts.',
		},
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 2 — background delegation, PR monitor/feedback, lane sidecars
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'background-delegations-ledger',
		category: 2,
		pathGrammar: '.swarm/background-delegations.jsonl (+ .checkpoint.json + .manifest.json)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/background/pending-delegations.ts',
			'src/hooks/init-orphan-recovery.ts',
			'src/tools/prepare-pr-workflow-checkout.ts',
			'src/hooks/pr-workflow-gate.ts',
		],
		writerCitations: [
			'src/background/pending-delegations.ts:4818 appendRecord — SQLite coordination event+state transaction with post-commit JSON projection',
			'src/background/pending-delegations.ts:2431 writeDurableFileSync — fsync+rename-with-retry for legacy checkpoint/manifest/rolled-tail compatibility',
		],
		readerCitations: [
			'src/background/pending-delegations.ts:4702 readDelegations — SQLite authority with bounded legacy compatibility, sync',
			'src/background/pending-delegations.ts:4717 scanDelegationsForRecovery — strict, fails closed',
			'pr-workflow-session-resolver / pr-workflow-gate / init-orphan-recovery / delegation-gate worktree-collision-ownership — via readDelegations',
		],
		schemaVersion:
			'RecordSchema schemaVersion 1|2|3|4; checkpoint/manifest literal 1 (:2283,:2304,:2314)',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'Cross-session recovery authority whose checkpoint/manifest projection must remain readable when the SQLite coordination store itself is the thing being recovered from; the #2034 checkpoint/tail compaction contract (1 MiB high-water, 4 MiB recovery bound) bounds the direct files while the records that must stay fit in one checkpoint. Over that budget (#4204) there is no checkpoint, and the ledger is the full projection of the rows: its size follows the live, step-held, young, advisory-held and PR-workflow-held records. Strict recovery reads such a marked projection up to 64 MiB, and /swarm close writes it from the rows before it deletes swarm.db. New delegations are refused at 4,096 SQLite rows; updates of recorded delegations are not.',
			reviewedIssue: 2034,
		},
		writeLimits: {
			bound: 'compaction high-water 1 MiB / low 256 KiB (:162-163); MAX_RECOVERY_LEDGER_BYTES 4 MiB (delegation-health.ts:35), for a marked projection of the rows MAX_RECOVERY_PROJECTION_BYTES 64 MiB; MAX_CHECKPOINT_BYTES 2 MiB / 2048 records (:165,:169); TOMBSTONE_MIN_AGE 72 h (:195)',
			scope: 'global',
			citation: 'src/background/pending-delegations.ts:162-195; src/background/delegation-health.ts:35 (#2034)',
		},
		readBound: {
			pattern: 'indexed (checkpoint+tail) with full-fold fallback',
			bound: 'legacy/tail reads hard-bounded at 4 MiB (MAX_RECOVERY_LEDGER_BYTES); a marked projection of the rows without a manifest at 64 MiB (MAX_RECOVERY_PROJECTION_BYTES, #4204)',
			sync: true,
			citation: 'src/background/pending-delegations.ts:142-153,2908',
		},
		lockModel: 'withEvidenceLock agent=background on every mutation (:221-224); reads lock-free',
		crashBehavior:
			'torn append tolerated by lenient fold, strict recovery fails closed; manifest-gated checkpoint publication — checkpoint without manifest ignored (:2626-2638); an over-budget pass (:4134) stages the full ledger under a temporary name, then removes the checkpoint, renames the ledger into place, and removes the manifest and the rows — a crash leaves every row in SQLite, and a manifest without checkpoint fails closed for file readers',
		closePolicy: 'archived-only — ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:75-77); deliberately NOT cleaned (cross-session store; compaction is the bounded-retention mechanism, src/commands/close/constants.ts:70-78 docblock); the ledger is written from the rows, and checkpoint and manifest are removed, before swarm.db is unlinked; on a failure swarm.db is kept with a warning, and the closed plan and session state that the archive also has are removed from it, but if another session changed the plan after the archive, the plan and all session state stay and close warns (removeDatabaseAfterDelegationRefresh, clearKeptDatabase, #4204)',
		closeArrayMembership: {
			'background-delegations.jsonl': 'archive-only',
			'background-delegations.checkpoint.json': 'archive-only',
			'background-delegations.manifest.json': 'archive-only',
		},
		resetPolicy: 'reset/reset-session do not delete',
		legacyCompatibility:
			'legacy checkpoint/ledger is validated and imported once into SQLite (:2104), then cold-archived with JSON retained as a compatibility projection (:2908)',
		issue2487Legacy: { path: '.swarm/background-delegations.jsonl (+ checkpoint and manifest)', sourceFile: 'src/background/pending-delegations.ts', tokens: ['BACKGROUND_DELEGATIONS_FILE', 'loadLegacyLedger', 'ensureDelegationCoordinationImported'], readers: ['src/background/pending-delegations.ts:loadLegacyLedger', 'src/background/pending-delegations.ts:ensureDelegationCoordinationImported'], writers: ['src/background/pending-delegations.ts:BACKGROUND_DELEGATIONS_FILE'] },
		healthSignal: 'delegation-health artifact + #2034 recovery observations',
		owner: '#2034 (merged)',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Bounded by the #2034 checkpoint/tail compaction contract: 1 MiB high-water global trigger, 4 MiB hard recovery bound (64 MiB for a marked projection of the rows), 2 MiB/2048-record checkpoint validation, 72 h tombstone floor; when the kept records do not fit in a checkpoint, compactWithoutCheckpointLocked removes the other closed rows without one, so only live, young and time-limited held records can exceed the budget (src/background/pending-delegations.ts:162-195; src/background/delegation-health.ts:35).',
		},
	},
	{
		id: 'background-delegations-health',
		category: 2,
		pathGrammar: '.swarm/background-delegations-health.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/delegation-health.ts'],
		writerCitations: ['src/background/delegation-health.ts:406 writeDelegationHealthArtifact — temp+rename-retry'],
		readerCitations: ['src/background/delegation-health.ts:383 readDelegationHealthArtifact — single-file, sync; :623 collectDelegationLedgerHealth'],
		schemaVersion: 'schemaVersion 1 (:314)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'bounded by described data (checkpoint/ledger bounds above)', scope: 'global', citation: 'src/background/delegation-health.ts:35' },
		readBound: { pattern: 'indexed', bound: 'single small JSON artifact', sync: true, citation: 'src/background/delegation-health.ts:383' },
		lockModel: 'written under the store lock (compaction/recovery) or best-effort',
		crashBehavior: 'atomic rename with 5×15 ms Windows retry; best-effort, returns null on failure (:498)',
		closePolicy: 'archived-only — ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:78), not cleaned',
		closeArrayMembership: {
			'background-delegations-health.json': 'archive-only',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'malformed/missing → null',
		healthSignal: 'IS the health signal (recovery pressure, late terminals, uncertainty)',
		owner: '#2034 (merged)',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten bounded artifact describing already-bounded stores; atomic + fail-open (src/background/delegation-health.ts:406,507).' },
	},
	{
		id: 'learning-health-artifact',
		category: 2,
		pathGrammar: '.swarm/learning-health.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/health/learning-health.ts'],
		writerCitations: [
			'src/health/learning-health.ts persistLearningHealth — atomicWriteSwarmFile, fire-and-forget, debounced 5 s (transitions force)',
		],
		readerCitations: [
			'src/health/learning-health.ts readLearningHealth — rehydrate + lazy window evaluation; readers: src/services/status-service.ts (Learning Health section) and src/services/diagnose-service.ts (learning-health check)',
		],
		schemaVersion: 'schemaVersion 1',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: '≤64 scopes/alarm × 8 alarms compact counters + ≤100-transition ring; no fact lists persisted',
			scope: 'global',
			citation: 'src/health/learning-health.ts MAX_HEALTH_SCOPES/MAX_FACTS_PER_SCOPE/MAX_TRANSITION_RING',
		},
		readBound: { pattern: 'indexed', bound: 'single small JSON artifact', sync: false, citation: 'src/health/learning-health.ts readLearningHealth' },
		lockModel: 'lock-free last-writer-wins per project directory (atomic rename)',
		crashBehavior: 'atomic temp+rename via atomicWriteSwarmFile; best-effort, a lost write loses only visibility, never alarm truth (producers re-observe)',
		closePolicy: 'not archived or cleaned — operational health artifact; deletion loses visibility only',
		closeArrayMembership: {
			'learning-health.json': 'neither',
		},
		resetPolicy: 'not reset (health transitions are incident-reconstruction facts)',
		legacyCompatibility: 'malformed/missing → empty snapshot; schemaVersion mismatch → ignored',
		healthSignal: 'IS the health signal (learning/operations alarm transitions #2044)',
		owner: '#2044',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Persisted content is alarm transitions + compact per-scope counters only — explicitly NOT invocation-owned transient-retry or nonTransientCircuit state (issue #2044 item 9); bounded rings, salted session refs, atomic writes (src/health/learning-health.ts).',
		},
	},
	{
		id: 'background-delegations-fallback',
		category: 2,
		pathGrammar: '.swarm/background-delegation-fallback/*.json + .swarm/background-coder-reservations.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/pending-delegations.ts'],
		writerCitations: [
			'src/background/pending-delegations.ts:10461 writeDelegationFallback / :10512 removeDelegationFallback',
			'src/background/pending-delegations.ts:11139 writeBackgroundCoderReservations',
		],
		readerCitations: [
			'src/background/pending-delegations.ts:10316 readDelegationFallback / :10328 listDelegationFallbacks / :10362 scanDelegationFallbacksForRecovery',
			'src/background/pending-delegations.ts:11117 scanBackgroundCoderReservationsForAdmission',
		],
		schemaVersion: 'fallback schemaVersion 1 (:1738)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Fallback authority exists precisely for the case where the SQLite coordination store is unavailable — promoting fallback records into swarm.db on the recovery path is the design; hard capacity bounds (256 artifacts / 1 MiB each, 256 reservations / 2 MiB) keep the direct files bounded meanwhile.',
			reviewedIssue: 2034,
		},
		writeLimits: {
			bound: 'MAX_LIVE_BACKGROUND_FALLBACKS 256 (:131); per-file 1 MiB (:153); reservations ≤256 entries / 2 MiB store (:132, :10857), enforced on write/scan (:1535, :10951)',
			scope: 'global',
			citation: 'src/background/pending-delegations.ts:131-153,10857',
		},
		readBound: { pattern: 'directory-scan', bound: '≤256 files × 1 MiB', sync: false, citation: 'src/background/pending-delegations.ts:10362-10437' },
		lockModel: 'separate lock tasks FALLBACK_LOCK_TASK / RESERVATION_LOCK_TASK (:224-225)',
		crashBehavior: 'bunWrite single-file artifacts; strict recovery scans fail closed',
		closePolicy: 'untouched (cross-session recovery state)',
		closeArrayMembership: {
			'background-coder-reservations.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		issue2487Legacy: { path: '.swarm/background-delegation-fallback/*.json + background-coder-reservations.json', sourceFile: 'src/background/pending-delegations.ts', tokens: ['BACKGROUND_DELEGATION_FALLBACK_DIR', 'BACKGROUND_CODER_RESERVATIONS_FILE', 'scanBackgroundCoderReservationsForAdmission', 'readFallbackDirectory'], readers: ['src/background/pending-delegations.ts:readFallbackDirectory', 'src/background/pending-delegations.ts:scanBackgroundCoderReservationsForAdmission'], writers: ['src/background/pending-delegations.ts:BACKGROUND_DELEGATION_FALLBACK_DIR', 'src/background/pending-delegations.ts:BACKGROUND_CODER_RESERVATIONS_FILE'] },
		healthSignal: 'recovery scans report fallback promotion',
		owner: '#2034 (merged)',
		disposition: { kind: 'not-a-defect', proof: 'Hard capacity bounds: 256 fallback artifacts / 1 MiB each, 256 reservations / 2 MiB store, enforced on write and scan (src/background/pending-delegations.ts:131-153,10857).' },
	},
	{
		id: 'background-pending-completions',
		category: 2,
		pathGrammar: '.swarm/pending-completions/*.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/pending-completions.ts'],
		writerCitations: [
			'src/background/pending-completions.ts:623 recordPendingCompletion (first-write-wins; reaps a corrupt prior entry; refusals audited as capture-refused) / :772 removePendingCompletion / :803 markPendingCompletionAttempt (attempts saturate at the bound) / :535 reapCorruptEntriesLocked / :575 reapStaleEntriesLocked (capture at capacity only: corrupt-discarded, or stale-reaped when parked >24 h away) — all under withEvidenceLock (PENDING_COMPLETIONS_LOCK_TASK); entries are published with atomicWriteSwarmFile (same-directory temp + rename)',
		],
		readerCitations: [
			'src/background/pending-completions.ts:751 listPendingCompletions (reads ≤256 entry files, sorts by receivedAt, returns the oldest ≤64) / :907 reconcilePendingCompletions (single-flight per project root within one process, a presumed-hung pass is not joined after 5 min; apply/expire/retain loop; the apply callback runs with NO entry lock held)',
			'src/background/pending-completions.ts:1071 hasLiveParkedCompletionSync (one entry file, ≤1 MiB, read lock-free by the delegation stale sweep under the delegations STORE lock; a live non-exhausted entry parked within 24 h exempts its pending/running row from the automatic sweep)',
		],
		schemaVersion: 'pending completion schemaVersion 1',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: {
			bound: 'MAX_PENDING_COMPLETIONS 64 entries (at capacity the capture first reaps corrupt files and entries parked more than 24 h away from the capture instant — PENDING_COMPLETION_MAX_ENTRY_AGE_MS, absolute distance — then refuses; attempt-exhausted entries are never reaped for being exhausted, but at capacity those parked more than 24 h away, in either direction, are reaped like any other); text ≤131 072 chars schema bound (v2 notices arrive pre-truncated to a ~20 000-char inner body by MAX_V2_WRAPPER_INNER_CHARS, src/host/v2/hooks.ts:201); reason ≤256 chars; attempts saturate at 5 (MAX_PENDING_COMPLETION_ATTEMPTS); no-row TTL 15 min; capture lock wait ≤2 s; a live entry exempts its row from the stale sweep for ≤24 h (sweep probe reads ≤1 MiB)',
			scope: 'global',
			citation: 'src/background/pending-completions.ts:80-139',
		},
		readBound: { pattern: 'directory-scan', bound: '≤256 entry files read per scan (normally ≤64 by the capture cap) × ≤131 072-char text (~20 000-char body in practice)', sync: false, citation: 'src/background/pending-completions.ts:751-769' },
		lockModel: 'single lock task PENDING_COMPLETIONS_LOCK_TASK; the capture waits ≤2 s for it; the reconcile applies with no entry lock held, and the stale-sweep probe reads without taking it (lock-ordering invariant, src/background/pending-completions.ts:56-59)',
		crashBehavior: 'atomic same-directory temp + rename (atomicWriteSwarmFile): a crash leaves the previous entry or the new one, never a torn file; an unparseable legacy entry is reaped (corrupt-discarded) by the next reconcile or capacity check; a capture that finds the store full also reaps entries parked more than 24 h away (stale-reaped)',
		closePolicy: 'bounded, not self-emptying: an entry is removed when applied, applied-elsewhere (row carries a real terminal, even after a post-claim stale flip), superseded (row carries the synthetic stale liveness terminal, or terminalized without a terminal result), no-row-expired (15 min with no row), corrupt-discarded (unparseable/schema-invalid), or stale-reaped (only when a capture finds the store FULL: parked more than 24 h away from the capture instant, absolute distance, #4199 — a deliberate trade-off that may drop the replay copy of a still-live row rather than refuse every newer completion); an entry whose row store is unreadable, or whose application keeps failing against a still-live row, is RETAINED (exhausted is audited once at 5 attempts) until a later pass applies it or the row terminalizes (an exhausted or >24 h entry no longer shields its row from the stale sweep, so the row terminalizes and the entry retires as superseded). Every reconcile removal and every refused capture appends a pending_completion core event to .swarm/events.jsonl; a retained pass is not audited, nor is the completion observer deleting the parked copy when a live completion claims its row',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'pending_completion core events in .swarm/events.jsonl (applied / applied-elsewhere / superseded / no-row-expired / exhausted / corrupt-discarded / stale-reaped / capture-refused)',
		owner: '#4094 (this change); capacity max-age reap #4199',
		disposition: { kind: 'not-a-defect', proof: 'Hard bounds: 64 entries (capture cap; corrupt files and entries parked >24 h away reaped at capacity before refusing) / 131 072-char text / ≤256-file read scan / attempts saturating at 5 / 15-minute no-row TTL (src/background/pending-completions.ts:80-139).' },
	},
	{
		id: 'pr-monitor-subscriptions',
		category: 2,
		pathGrammar:
			'.swarm/pr-monitor/subscriptions.checkpoint.json (+ bounded subscriptions.audit.jsonl transition tail; transient legacy subscriptions.jsonl → subscriptions.legacy.jsonl archive, TTL-deleted, with bounded .next/.previous replacement slots; single quarantine slots subscriptions.checkpoint.foreign.json / .corrupt.json and subscriptions.legacy.foreign.jsonl)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/pr-subscriptions.ts'],
		writerCitations: [
			'src/background/pr-subscriptions.ts writeCheckpointFile — atomic tmp+rename (atomicWriteSwarmFileSync) under withEvidenceLock on the unchanged v1 lock key; all mutations (subscribe/unsubscribe/updateSnapshot/sweepStale/migration/archive) serialize cross-process (issue #2042)',
			'src/background/pr-subscriptions.ts flushAuditEvents/planAuditCompaction/applyAuditCompaction — transition-only audit appends; compaction reads at most the 128 KiB high-water tail and rewrites newest ≤250 lines / ≤64 KiB',
		],
		readerCitations: [
			'src/background/pr-subscriptions.ts loadViewForRead — bounded checkpoint read (live-set sized); lock-free; legacy overlay only while a legacy source is pending or changed (streaming, bounded memory); one-time read-bootstrap persists the first checkpoint so read-only installs converge (issue #2042)',
			'src/background/pr-subscriptions.ts getPrSubscriptionHealth — bounded health read (counts/bytes/pressure/recovery-source)',
		],
		schemaVersion: 'checkpoint schemaVersion 1 (records map + migration cursor + maintenance counters)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'live-subscription cap: explicit maxSubscriptions (config default 20, max 100 — src/config/schema.ts) with store-side safety net default 20 when the caller omits it (PR_SUBSCRIPTION_LIMITS.defaultMaxActiveSubscriptions); terminal records compacted 60-high→30-newest + 30-day age into monotone terminalSummary counters; checkpoint pressure-guard 256 KiB (reporting-only — active records never dropped for bytes) with HARD read-side guards (512-record replay guard + 1 MiB UTF-8 byte ceiling → invalid/quarantine/legacy-recovery, never a synchronous over-ceiling load); audit tail 500-line/128 KiB high-water → 250-line/64 KiB low-water rewrite, with compaction reading at most the 128 KiB tail; legacy sources have a 64 MiB admission ceiling and migration folds at most 8 MiB per mutation in 1 MiB crash-resumable progress chunks (larger admitted sources return a retryable progress error; an over-ceiling source is refused before any mutation/checkpoint publication, never folded, never archived, and disclosed via health + the /swarm pr status footer with a repair hint); the replay guards are WRITER-enforced too — terminal compaction runs before every persist and a folded live set that still exceeds the 512-record/1 MiB replay capacity refuses migration and fails writes with a loud capacity error while reads keep folding the legacy source exactly (never persisting a checkpoint the reader would reject, never archiving unabsorbed data); foreign checkpoint plus co-copied legacy pairs are quarantined to bounded single-file slots before local state is published',
			scope: 'global',
			citation: 'src/background/pr-subscriptions.ts PR_SUBSCRIPTION_LIMITS (#2042 shipped)',
		},
		readBound: { pattern: 'bounded-checkpoint-read', bound: 'checkpoint is live-set sized (≤512-record guard, ~tens typical); legacy tail fold only while a legacy source exists and changed — never lifetime history after migration', sync: true, citation: 'src/background/pr-subscriptions.ts loadViewForRead/foldLegacyRegion' },
		lockModel: 'withEvidenceLock agent=pr-monitor on the unchanged v1 key (PR_SUBSCRIPTIONS_FILE); reads lock-free except the one-time best-effort read-bootstrap (5 s lock timeout)',
			crashBehavior: 'atomic tmp+rename checkpoint writes; migration progress persisted per 1 MiB chunk and yields after ≤8 MiB per mutation (resumable cursor); quarantine → checkpoint write → audit append ordering; crash-after-archive repaired idempotently; corrupt checkpoints are quarantined and recovered from the legacy log, while foreign checkpoint plus legacy pairs are quarantined together before a project-local rebind',
		closePolicy: 'untouched (bounded at write; terminal/audit compaction + archive TTL own reaping)',
		resetPolicy: 're-subscribe overwrites per correlationId; foreign/corrupt recovery rebinds (maintenance.resets counted, quarantined copy retained); operator may delete the archive/quarantine files',
		legacyCompatibility: 'pre-#2042 append-only subscriptions.jsonl migrated incrementally under bounded bytes/work; v1 positional last-line-wins preserved (overlay tie → legacy-fold result wins); malformed/oversize lines skipped and counted, never silently dropped',
		issue2487Legacy: { path: '.swarm/pr-monitor/subscriptions.jsonl (+ subscriptions.checkpoint.json and subscriptions.legacy.jsonl)', sourceFile: 'src/background/pr-subscriptions.ts', tokens: ['PR_SUBSCRIPTIONS_FILE', 'PR_SUBSCRIPTIONS_CHECKPOINT_FILE', 'LEGACY_ARCHIVE_FILE', 'importCoordinationOnce'], readers: ['src/background/pr-subscriptions.ts:loadLegacyPrSubscriptionViewStrict', 'src/background/pr-subscriptions.ts:importCoordinationOnce'], writers: ['src/background/pr-subscriptions.ts:PR_SUBSCRIPTIONS_FILE', 'src/background/pr-subscriptions.ts:LEGACY_ARCHIVE_FILE'] },
		healthSignal: 'pr_subscription_health (trigger compact/migrate-complete/archive/foreign-rebind/corrupt-quarantine; counts only) + /swarm pr status storage footer + getPrSubscriptionHealth',
		owner: '#2042',
		disposition: {
			kind: 'retain-by-design',
			citation: 'Bounded at write by the #2042 shipped implementation (checkpoint + transition-audit tail + incremental legacy migration + terminal compaction); the retained live set IS the PR-monitor contract, and terminal history reduces to bounded counters + bounded audit summaries.',
		},
	},
	{
		id: 'pr-feedback-event-queues',
		category: 2,
		pathGrammar: '.swarm/pr-feedback-events/{session-stem}.json (+ .meta.json, .lock)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/pr-feedback-event-queue.ts'],
		writerCitations: ['src/background/pr-feedback-event-queue.ts:466 writeQueueRecord — atomic temp+fsync+Windows-retry rename (enqueue/claim)'],
		readerCitations: ['src/background/pr-feedback-event-queue.ts:749 readPrFeedbackMonitorQueueFromDisk — bounded ≤512 KiB with identity verification, async'],
		schemaVersion: 'schemaVersion 1 (:35)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_PR_FEEDBACK_MONITOR_EVENTS 20 per queue (:20); MAX_QUEUE_BYTES 512 KiB per file (:21); in-memory cache MAX_TRACKED_SESSIONS 200 FIFO (:22); the retention sweep\'s pr-feedback-events family age-prunes every queue file at 30 d (src/retention/sweep.ts:91)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the retention-sweep family pr-feedback-events (src/retention/sweep.ts:91) age-prunes every session queue file at 30 d — wired post-init (src/index.ts:1990) and pre-close (src/commands/close/orchestrator.ts:470-478) — so the session-file keyspace cannot outgrow the sweep horizon. The in-process MAX_TRACKED_SESSIONS=200 FIFO (src/background/pr-feedback-event-queue.ts:25) remains an in-memory bound only. This closes the #2038-class keyspace gap this row recorded under #2309.',
			citation: 'src/background/pr-feedback-event-queue.ts:19-22; src/retention/sweep.ts:91',
		},
		readBound: { pattern: 'indexed', bound: '≤512 KiB hard read bound', sync: false, citation: 'src/background/pr-feedback-event-queue.ts:441-471' },
		lockModel: 'per-session wx lock file with PID liveness reclamation (:284-383); promise-chained mutations (:254)',
		crashBehavior: 'crash between temp and rename leaves no destination; next write retries cleanly',
		closePolicy: 'untouched — the 30 d retention sweep owns the queue-file reap',
		resetPolicy: 'not reset',
		legacyCompatibility: 'The primary v1 queue record remains readable by older binaries; newer head/provenance and owner-PID fencing fields are revision-bound in a paired .meta.json sidecar. Pre-sidecar extended records are projected back to the legacy primary shape on the next mutation; ownerless legacy claims remain fail-closed.',
		healthSignal: 'lock reclamation counters',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 retention sweep\'s pr-feedback-events family age-prunes every session queue file at 30 d (src/retention/sweep.ts:91), wired post-init (src/index.ts:1990) and pre-close (src/commands/close/orchestrator.ts:470-478) — the keyspace gap behind the #2309/#2038 reclassification is closed; per-file caps 20 events / 512 KiB (src/background/pr-feedback-event-queue.ts:14-15) bound each key.',
		},
	},
	{
		id: 'pr-feedback-commit-message-files',
		category: 2,
		pathGrammar:
			'<os.tmpdir()>/swarm-pr-feedback-commit-msg/{sanitized-sessionID}-{sha256(message)[:16]}.txt',
		canonicalRoot: 'outside-swarm',
		writerModules: ['src/tools/prepare-pr-feedback-commit-message.ts'],
		writerCitations: [
			'src/tools/prepare-pr-feedback-commit-message.ts:323 atomicWriteFileAnyRoot — canonical atomic write (temp+fsync+rename, mode 0600, same-tick validateTarget re-proof)',
			'src/tools/prepare-pr-feedback-commit-message.ts:112 mkdirSync — dedicated temp subdirectory (recursive, mode 0700, inside acquireCommitMessageDir)',
			'src/tools/prepare-pr-feedback-commit-message.ts:211 rmSync — pruneStaleMessageFiles TTL reaper (same-tick lstat re-proof at entry)',
		],
		readerCitations: [
			'no plugin reader — the authored path is returned to the caller (:346-351) and consumed by `git commit -F` outside the plugin',
		],
		schemaVersion: 'plain-text commit message (no schema)',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: {
			bound: 'MAX_COMMIT_MESSAGE_CHARS 8192 per file (:48,:56-64; whitespace-only and NUL refused); one file per (sanitized sessionID, sha256(message)[:16]) key (:177-186); pruneStaleMessageFiles age-prunes every .txt in the directory at MESSAGE_FILE_TTL_MS 24 h on every authoring call (:49-50,:196-220)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the message-digest key domain has no closed enumeration, but pruneStaleMessageFiles (src/tools/prepare-pr-feedback-commit-message.ts:196-220) walks the whole dedicated directory on EVERY authoring call and removes every file older than the 24 h TTL, so the keyspace cannot outgrow one 24 h window of authored messages.',
			citation:
				'src/tools/prepare-pr-feedback-commit-message.ts:48-50,69-71,103-170,173-186,196-220,323-337',
		},
		readBound: {
			pattern: 'write-only',
			bound: 'never read back by the plugin; the content is written once atomically and handed off by path',
			sync: false,
			citation:
				'src/tools/prepare-pr-feedback-commit-message.ts:323-337 (sole write; git reads the file as the -F argument, outside the plugin)',
		},
		lockModel:
			'none — deterministic per-key filename + atomic write; concurrent authoring of the same message converges to identical bytes',
		crashBehavior:
			'a crash between temp and rename leaves no destination; the next authoring call rewrites the same deterministic path',
		closePolicy:
			'untouched — OS temp directory, outside /swarm close scope; the 24 h TTL prune owns the reap',
		resetPolicy: 'not reset — OS temp scratch; stale files self-expire via the TTL prune',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a — authoring failures return structured refusals to the caller',
		owner: '#3315',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Ephemeral authored commit-message files live in a dedicated OS-temp subdirectory OUTSIDE every repository (prepare-pr-feedback-commit-message.ts:69-71,173-186); the filename key is (sanitized sessionID, sha256(message)[:16]) and pruneStaleMessageFiles (:196-220) reaps files older than MESSAGE_FILE_TTL_MS=24 h on every authoring call, so there is no unbounded growth axis; writes are atomic with mode 0600 with a same-tick link re-proof (:323-337) and a TMPDIR resolving inside the repository is refused (:270-288) or resolved through a link into the repository (:301-317).',
		},
	},
	{
		id: 'lane-results-outputs',
		category: 2,
		pathGrammar: '.swarm/lane-results/{batchDigest}/{laneDigest}/{outputDigest}.json + candidates.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/lane-output-store.ts', 'src/background/candidate-sidecar-store.ts'],
		writerCitations: [
			'src/background/lane-output-store.ts:84 storeLaneOutput — atomic temp+rename :355',
			'src/background/candidate-sidecar-store.ts:444 appendToSidecar — appendFileSync :498 (optional lockfile :501-505)',
		],
		readerCitations: [
			'src/background/lane-output-store.ts:191 readLaneOutput — single-file by ref with digest/bytes validation, sync',
			'candidates parsed by consumers (parseCandidates via pr-workflow-gate.ts:20)',
		],
		schemaVersion: 'LANE_OUTPUT_SCHEMA_VERSION 1 (lane-output-store.ts:16); candidates carry row_format_version/record_version per record',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'MAX_LANE_OUTPUT_STORED_BYTES 10 MiB PER-FILE (lane-output-store.ts:15, degraded beyond); candidates.jsonl rides its batch directory; the retention sweep prunes lane-results at 30 d age AND keeps only the newest 100 batches (LANE_RESULTS_KEEP_NEWEST_BATCHES, src/retention/sweep.ts:48,97)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the retention-sweep family lane-results prunes batch directories at 30 d age AND enforces a keep-newest-100 count cap (LANE_RESULTS_KEEP_NEWEST_BATCHES, src/retention/sweep.ts:48,97), taking each batch\'s candidates.jsonl with its directory — the batch keyspace is bounded by both age and count on a global trigger.',
			citation: 'src/background/lane-output-store.ts:15; src/retention/sweep.ts:97',
		},
		readBound: { pattern: 'indexed', bound: 'per-artifact 10 MiB write ceiling; candidates full-parse per batch (each batch ≤30 d old by the sweep)', sync: true, citation: 'src/background/lane-output-store.ts:15,191' },
		lockModel: 'none cross-process (rename winner nondeterministic but valid); optional proper-lockfile on batch dir for candidates',
		crashBehavior: 'atomic rename for outputs; torn append possible for candidates',
		closePolicy: 'untouched by close — the retention sweep owns the 30 d / newest-100 batch reap',
		resetPolicy: 'not reset',
		legacyCompatibility: 'schema-validated on read; rejects mismatches',
		healthSignal: 'degraded flag on oversize outputs',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 retention sweep\'s lane-results family prunes batches at 30 d age AND keeps only the newest 100 (LANE_RESULTS_KEEP_NEWEST_BATCHES, src/retention/sweep.ts:48,97), deleting each batch\'s candidates.jsonl with its directory — the #2045 accumulation gap is closed by the sweep.',
		},
	},
	{
		id: 'lane-delivery-cache',
		category: 2,
		pathGrammar: '.swarm/lane-delivery-cache.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/lane-delivery-store.ts'],
		writerCitations: ['src/background/lane-delivery-store.ts — rewrite of delivered-output dedupe keys (bounded maps)'],
		readerCitations: ['src/background/lane-delivery-store.ts:99 readFileSync — single file, sync'],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_DELIVERED_LANE_OUTPUT_KEYS 1024 (:35); MAX_TRACKED_SESSIONS 16 (:36); MAX_TRACKED_DIRECTORIES 16 (:37-40) with FIFO eviction (:165-204)',
			scope: 'global',
			citation: 'src/background/lane-delivery-store.ts:23-40,165-204',
		},
		readBound: { pattern: 'indexed', bound: 'single bounded JSON', sync: true, citation: 'src/background/lane-delivery-store.ts:98' },
		lockModel: 'in-process bound enforcement (invariant 8 pattern)',
		crashBehavior: 'rewrite; stale cache at worst re-delivers',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'lane-delivery-cache.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Hard bounds 1024 keys / 16 sessions / 16 directories with eviction (src/background/lane-delivery-store.ts:35-40,165-204).' },
	},
	{
		id: 'lane-receipt-recovery-cursor',
		category: 2,
		pathGrammar: '.swarm/lane-receipt-recovery-cursor.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/delegation-lifecycle.ts'],
		writerCitations: [
			'src/background/delegation-lifecycle.ts writeRecoveryCursor — JSON.stringify of {updatedAt, correlationId} via fs.writeFileSync; reset via fs.rmSync force (issue #2045 terminal-lane receipt recovery)',
		],
		readerCitations: [
			'src/background/delegation-lifecycle.ts readRecoveryCursor — single file, sync, validated manual guards (fail-open to null)',
		],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'one fixed-shape object ({updatedAt: number, correlationId: string ≤256}); overwritten in place each advancing pass; no accumulation',
			scope: 'global',
			citation: 'src/background/delegation-lifecycle.ts RecoveryCursor + writeRecoveryCursor',
		},
		readBound: { pattern: 'indexed', bound: 'single bounded JSON', sync: true, citation: 'src/background/delegation-lifecycle.ts readRecoveryCursor' },
		lockModel: 'in-process bound enforcement (invariant 8 pattern); cross-process cursor races degrade to ledger-idempotent rework only',
		crashBehavior: 'rewrite; a lost/stale cursor only causes idempotent replay rework (receipt ledger dedupes), never corruption',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'lane-receipt-recovery-cursor.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Fixed two-field shape rewritten per recovery pass (src/background/delegation-lifecycle.ts readRecoveryCursor/writeRecoveryCursor); loss is fail-open to idempotent rework, bounded by MAX_TERMINAL_LANE_RECEIPT_RECOVERY + admission deadline.' },
	},
	{
		id: 'live-lane-owners',
		category: 2,
		pathGrammar: '.swarm/live-lane-owners.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/parallel/lane-owners.ts'],
		writerCitations: [
			'src/parallel/lane-owners.ts recordLiveLaneOwner — dedupe-by-canonical-lanePath merge, then writeStore rewrites the bounded store atomically via atomicWriteSwarmFileSync; the only writers are the lean runner post-provision and the standard worktree-isolation post-provision paths (issue #2527 F3)',
			'src/parallel/lane-owners.ts clearLiveLaneOwner — removes one record; called from removeWorktree (src/worktree/core.ts, both success returns)',
		],
		readerCitations: [
			'src/parallel/lane-owners.ts listLiveLaneOwners — single bounded read plus GC-on-read: records whose lane path no longer exists or whose startedAt is past the 24h claim window are reaped and the store rewritten',
			'src/hooks/init-orphan-recovery.ts liveLaneOwners scan (after the fail-closed uncertainty guards, before migration and enumeration) — adds live-owned lanePaths to protectedWorktreePaths',
		],
		schemaVersion: '1 (LiveLaneOwnerStore.schemaVersion, lane-owners.ts)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_LIVE_LANE_OWNERS=256 entries + MAX_LIVE_LANE_OWNERS_BYTES=128 KiB serialized, drop-oldest enforced on BOTH axes in writeStore',
			scope: 'global',
			citation: 'src/parallel/lane-owners.ts writeStore',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'single bounded JSON read per call; oversized/malformed reads fail to the empty store',
			sync: true,
			citation: 'src/parallel/lane-owners.ts readStore',
		},
		lockModel: 'in-process; atomic temp+rename last-writer-wins — a raced record at worst drops one lane from liveness protection for one pass; GC-on-read plus the PID claim window make replays idempotent',
		crashBehavior: 'atomic temp+rename; a crashed host leaves records whose startedAt ages past the 24h claim window and are reaped on the next read — no state is only-recoverable from this file',
		closePolicy: 'untouched — live lanes must survive /swarm close; records are cleared when their worktrees are removed (removeWorktree) or reaped by GC',
		closeArrayMembership: {
			'live-lane-owners.json': 'neither',
		},
		resetPolicy: 'not reset — /swarm reset-session treats live-owned lanes as confirm-required candidates and never blanket-clears the store',
		legacyCompatibility: 'n/a — new in #2527; file absence reads as the empty store',
		healthSignal: 'no dedicated advisory; lanes left at legacy paths by migration are surfaced by the init pass recovery warnings',
		owner: '#2527',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Hard dual bound 256 entries / 128 KiB serialized with drop-oldest on both axes (src/parallel/lane-owners.ts writeStore); the store is a live-liveness signal whose records are cleared on worktree removal and GC-reaped on read — bounded by construction (issue #2527).',
		},
	},
	{
		id: 'pending-purge',
		category: 2,
		pathGrammar: '.swarm/pending-purge.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/commands/destructive-purge.ts'],
		writerCitations: [
			'src/commands/destructive-purge.ts issueConfirmToken — single-slot pending record {scopeDigest, confirmToken, createdAt} written atomically; every new issuance overwrites the previous (the old token stops working)',
			'src/commands/destructive-purge.ts executeDestructivePurge — consumes the record on any execution attempt outcome',
		],
		readerCitations: [
			'src/commands/destructive-purge.ts readPending — single bounded read; a record past the 15-minute TTL reads as absent (silent expiry)',
			'src/commands/reset-session.ts confirmed purge path — validates token AND re-derived current scope digest before destructive execution',
		],
		schemaVersion: '1 (PendingPurgeRecord.schemaVersion, destructive-purge.ts)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'single fixed-shape record (scope digest + token + createdAt), 15-minute TTL, single slot — no accumulation axis exists',
			scope: 'global',
			citation: 'src/commands/destructive-purge.ts issueConfirmToken/executeDestructivePurge',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'single small JSON read per validation',
			sync: true,
			citation: 'src/commands/destructive-purge.ts readPending',
		},
		lockModel: 'in-process; atomic temp+rename single-slot overwrite — a raced issuance invalidates the older token, which is the designed semantics (no pending purge for this scope)',
		crashBehavior: 'atomic temp+rename; a stale record simply expires after the TTL — destructive execution without a fresh confirm is impossible',
		closePolicy: 'untouched — a pending purge confirmation dying with the session is the safe direction',
		closeArrayMembership: {
			'pending-purge.json': 'neither',
		},
		resetPolicy: 'not reset — /swarm reset-session is a CONSUMER (issues/validates tokens), never a blanket clear',
		legacyCompatibility: 'n/a — new in #2527; file absence reads as no pending purge',
		healthSignal: 'the command output itself (preview lines + --confirm=<token> instruction); no separate advisory',
		owner: '#2527',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Single-slot fixed-shape record with a 15-minute TTL and consume-on-execute (src/commands/destructive-purge.ts) — no growth axis and no destructive reach without a fresh two-step confirmation (issue #2527).',
		},
	},
	{
		id: 'dead-lane-reclaims',
		category: 2,
		pathGrammar: '.swarm/dead-lane-reclaims.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/delegation-gate/dead-lane-reclaim.ts'],
		writerCitations: [
			'src/hooks/delegation-gate/dead-lane-reclaim.ts:141 recordDeadLaneReclaim — dedupe-by-lanePath merge, then writeStore (:114) rewrites the bounded store atomically via atomicWriteSwarmFileSync (:133); the only writer — the three strand sites (worktree-isolation handleStrandedLane, delegation-gate terminal-failure path, reset-session EBUSY bulk-clean path) all call this one seam (issue #2599)',
			'src/hooks/delegation-gate/dead-lane-reclaim.ts:253 reclaimDeadLanes — the consuming pass at next start; fs.rmSync force removes the store file once no entries remain (:355)',
		],
		readerCitations: [
			'src/hooks/delegation-gate/dead-lane-reclaim.ts:91 readStore — single file, sync readFileSync bounded by MAX_DEAD_LANE_RECLAIM_BYTES (:93-94); missing/oversized/malformed reads fail to the empty store, never throw',
			'src/hooks/init-orphan-recovery.ts reclaimDeadLanes (Step 3) — withTimeout-bounded startup pass; retained/preserved outcomes logged, never fatal to init',
		],
		schemaVersion: '1 (DeadLaneReclaimStore.schemaVersion, dead-lane-reclaim.ts:54)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_DEAD_LANE_RECLAIMS=512 entries + MAX_DEAD_LANE_RECLAIM_BYTES=256 KiB serialized, drop-oldest enforced on BOTH axes in writeStore (dead-lane-reclaim.ts:37-38,114-136)',
			scope: 'global',
			citation: 'src/hooks/delegation-gate/dead-lane-reclaim.ts:37-38,118-136',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'single ≤256 KiB JSON, read once per recordDeadLaneReclaim and once per startup reclaim pass',
			sync: true,
			citation: 'src/hooks/delegation-gate/dead-lane-reclaim.ts:91-112',
		},
		lockModel: 'in-process; atomic temp+rename last-writer-wins rewrite — a raced record at worst drops one lane from a later reclaim pass, and replay is fail-closed (ownership + dirty gates make every reclaim idempotent)',
		crashBehavior: 'atomic temp+rename; a torn read fails to the empty store and the stranded lane directory itself remains visible to init-orphan-recovery\u2019s orphan sweep — no state is only-recoverable from this file',
		closePolicy: 'untouched — a pending record must survive /swarm close so the next start\u2019s init-orphan-recovery reclaims the stranded lane; the store is the issue #2599 recovery mechanism, not session output',
		closeArrayMembership: {
			'dead-lane-reclaims.json': 'neither',
		},
		resetPolicy: 'not reset — /swarm reset-session APPENDS strand records for lanes it could not bulk-delete (src/commands/reset-session.ts EBUSY path); the next start consumes them',
		legacyCompatibility: 'n/a — new in #2599; file absence reads as an empty store',
		healthSignal: 'WORKTREE_LANE_STRANDED advisory (delegation-gate / worktree-isolation / reset-session) + "Preserved dead lane …" startup warnings (init-orphan-recovery); both surface the strand reason (may include raw git/OS error text; never provider or tool output)',
		owner: '#2599',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Hard dual bound 512 entries / 256 KiB serialized with drop-oldest on both axes (src/hooks/delegation-gate/dead-lane-reclaim.ts:37-38,118-136); the store is a transient pending-reclaim queue — entries are consumed at the next start and the file deleted when empty (:253,:355), with fail-closed ownership/dirty gates preventing destructive replay (issue #2599 acceptance).',
		},
	},
	{
		id: 'workspace-snapshot-digest',
		category: 2,
		pathGrammar: '.swarm/workspace-snapshot.digest',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/workspace-snapshot.ts'],
		writerCitations: [
			'src/background/workspace-snapshot.ts:2477 captureWorkspaceSnapshotAsync — async twin persist path: after a successful capture the content digest is written to the .swarm-contained marker (:2489-2497)',
			'src/background/workspace-snapshot.ts:2490 atomicWriteSwarmFile — validateSwarmPath(SNAPSHOT_DIGEST_MARKER_FILENAME)-contained atomic temp+rename; advisory by contract, a containment rejection or write failure never fails the capture (:2490-2491)',
		],
		readerCitations: [
			'src/background/workspace-snapshot.ts:2512 shouldSkipSnapshot — single readFileSync of the marker, trim + exact compare; missing/malformed marker or candidate digest fails open to false (a skip can never suppress a capture)',
		],
		schemaVersion: 'none — single sha256 hex line (64 lowercase hex chars + trailing newline)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'ONE fixed-shape advisory marker per project root — 65 bytes (64-char sha256 hex + newline), atomically overwritten per capture; the write is skipped entirely whenever the digest is unchanged, so footprint is constant regardless of capture frequency',
			scope: 'global',
			citation: 'src/background/workspace-snapshot.ts:2489-2497',
		},
		readBound: { pattern: 'line-bounded', bound: 'single 65-byte marker read once per capture', sync: true, citation: 'src/background/workspace-snapshot.ts:2512-2526' },
		lockModel: 'none — advisory marker; atomic temp+rename makes concurrent captures last-writer-wins and a raced stale value costs one redundant capture at worst',
		crashBehavior: 'atomic temp+rename; a torn or lost marker fails open (shouldSkipSnapshot false) and the next capture rewrites it — the marker is advisory, never authoritative state',
		closePolicy: 'archived then cleaned by /swarm close — the marker is a member of both ARCHIVE_ARTIFACTS and ACTIVE_STATE_TO_CLEAN (close.ts), so close preserves a copy in the archive and removes the live file',
		closeArrayMembership: {
			'workspace-snapshot.digest': 'archive+clean',
		},
		resetPolicy: 'not reset — a stale marker after any reset merely fails open to a full capture',
		legacyCompatibility: 'pre-marker installs simply capture and write on first use; a malformed marker reads as a mismatch (skip=false)',
		healthSignal: 'n/a (advisory skip marker; effectiveness is observable only as avoided writes)',
		owner: '#2472',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Single fixed-shape 65-byte advisory marker, atomically overwritten per capture and skipped entirely when the content digest is unchanged; a missing, torn, or stale marker costs exactly one redundant capture because shouldSkipSnapshot fails open — constant footprint, no accumulation vector (src/background/workspace-snapshot.ts:2489-2497,2490-2504).',
		},
	},
	{
		id: 'pr-review-reentry-authorizations',
		category: 2,
		pathGrammar: '.swarm/pr-review/reentry-authorizations/{session-stem}.json (+ .lock)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/pr-review/authorization.ts'],
		writerCitations: [
			'src/pr-review/authorization.ts writeAuthorizationFile — atomic temp+rename, proper-lockfile guarded, ≤64 KiB write bound',
		],
		readerCitations: [
			'src/pr-review/authorization.ts readAuthorizationFile — bounded single-file read, ≤64 KiB',
		],
		schemaVersion: 'schemaVersion 1 (Zod-validated file + records)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'per-session: ≤8 unconsumed authorizations, ≤32 persisted records (pruned on write), 10-min TTL; store file ≤64 KiB; the shadow-projection files age-prune at 30 d via the retention sweep (src/retention/sweep.ts:92)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the retention sweep\'s pr-review-reentry-shadows family age-prunes every session shadow-projection file at 30 d (src/retention/sweep.ts:92) without ever touching the coordination_state SQLite authority — the file keyspace is bounded by the sweep horizon while the authority stays in swarm.db.',
			citation: 'src/pr-review/authorization.ts AUTHORIZATION_TTL_MS/MAX_ACTIVE_AUTHORIZATIONS/MAX_PERSISTED_AUTHORIZATIONS/REENTRY_AUTHORIZATIONS_MAX_BYTES; src/retention/sweep.ts:92',
		},
		readBound: { pattern: 'indexed', bound: 'single session file, 64 KiB hard read bound', sync: false, citation: 'src/pr-review/authorization.ts readAuthorizationFile' },
		lockModel: 'proper-lockfile (stale 10 s, update 1 s) on the session store file',
		crashBehavior: 'atomic temp+rename; a torn write loses an unconsumed authorization only (consume fails closed to normal gating)',
		closePolicy: 'untouched by close — the 30 d sweep owns the shadow-file reap; the coordination_state authority rides the project-db row',
		resetPolicy: 'not reset',
		legacyCompatibility: 'absent store reads as null (fail-closed normal gating)',
		issue2487Legacy: { path: '.swarm/pr-review/reentry-authorizations/{session-stem}.json', sourceFile: 'src/pr-review/authorization.ts', tokens: ['AUTHORIZATION_COORDINATION_PREFIX', 'reentryAuthorizationFilePath', 'importCoordinationOnce'], readers: ['src/pr-review/authorization.ts:readAuthorizationsAuthoritative', 'src/pr-review/authorization.ts:reentryAuthorizationFilePath'], writers: ['src/pr-review/authorization.ts:writeAuthorizationFile'] },
		healthSignal: 'consume-time binding mismatch (stale/expired/replayed) returns null',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Per-session content was already bounded (≤8 unconsumed / ≤32 persisted, on-write pruning, 10-min TTL, 64 KiB file — src/pr-review/authorization.ts); the #2483 retention sweep\'s pr-review-reentry-shadows family (src/retention/sweep.ts:92) now age-prunes every session file at 30 d without touching the coordination_state authority, closing the keyspace gap behind the #2309 row.',
		},
	},
	{
		id: 'pr-review-run-artifacts',
		category: 2,
		pathGrammar:
			'.swarm/pr-review/{run_id}/{findings.jsonl, feedback-handoff.json, trigger-eval.json, run-reservation.json, coverage-disclosure.json, verdict-settlement.reviewer.json, verdict-settlement.critic.json, validation-skip-disclosure.json, submission-payload.json, native-completion.json, native-submission.json, post-abort-export.json, replay-identity.json, replay-identity.handoff.claim} + .swarm/pr-review/replay-identity.salt (project-scoped, #3844) + .swarm/pr-review/route-receipts/{encoded-session}--{encoded-task}.json (or sha256_<pair-hex>.json when the complete basename would exceed 255 bytes)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/tools/write-pr-review-artifact.ts',
			'src/tools/write-pr-review-trigger-eval.ts',
			'src/tools/pr-review-submission.ts',
			'src/tools/export-pr-review-partial-results.ts',
			'src/hooks/pr-workflow-gate.ts',
			'src/pr-review/completion.ts',
			'src/pr-review/verdict-settlement.ts',
			'src/background/pr-feedback-event-queue.ts',
			'src/review/evidence.ts',
			'src/review/routing-enforcement.ts',
			'src/security/replay-identity.ts',
		],
		writerCitations: [
			'src/tools/write-pr-review-artifact.ts:715-727 — findings JSONL append (≤1000 records/call at :1002) + handoff JSON create at :931, atomic',
			'src/tools/write-pr-review-trigger-eval.ts createTriggerReceipt — trigger-eval receipt atomic write (temp+link; refuses overwrite on EEXIST)',
			'src/tools/pr-review-submission.ts executePrReviewSubmission writeFileSync — a run-scoped submission-payload.json provenance copy, overwritten per attempt (validateSwarmPath-contained, run_id-charset-bounded path; direct write, not temp+rename)',
			'src/tools/export-pr-review-partial-results.ts executeExportPrReviewPartialResults — a run-scoped post-abort-export.json partial-salvage artifact (issue #3097) written through the canonical atomicWriteSwarmFile (fsync + bounded rename retry + cache invalidation), byte-capped (findings cap + 24 MiB margin; typed artifact-too-large refusal beyond), idempotent re-export; the gate re-check runs immediately before the write',
			'src/hooks/pr-workflow-gate.ts:12990 tryCreatePrReviewRunReservation — create-only (wx) run-reservation.json owned by the reserving session',
			'src/pr-review/completion.ts:1441 — coverage-disclosure.json atomic write via coverageDisclosureRelativePath (:1097), ≤4 KiB',
			'src/pr-review/verdict-settlement.ts persistVerdictSettlementReceipt — per-phase verdict-settlement.{reviewer,critic}.json atomic write via writeAtomicJson, ≤64 KiB (writer-side byte guard mirrors the bounded reader), ≤128 items, rename-overwritten on re-admission (issue #3101)',
			'src/background/pr-feedback-event-queue.ts:466 writeQueueRecord — feedback-handoff lock/content writes',
			'src/review/routing-enforcement.ts:493 persistReviewRouteReceipt — schema-validated route-receipt replacement, atomic, ≤64 KiB',
			'src/security/replay-identity.ts loadOrCreateReplayIdentitySalt/writeReplayIdentityFingerprint/claimReplayIdentityFingerprint (#3844) — project-scoped salt (64-hex, published create-only via temp+fsync+link so the final path never exists in a partial state; fail-closed on corruption), per-run replay-identity.json sidecar via atomicWriteSwarmFileSync (non-secret HMAC fingerprints only), and the create-only handoff claim file (same temp+fsync+link publication; immutable for the run life; identity-reserving residue after a failed artifact create)',
		],
		readerCitations: [
			'src/tools/write-pr-review-artifact.ts readFindings — 10 MiB read guard',
			'src/review/routing-enforcement.ts:528 readReviewRouteReceipt — bounded regular-file read, ≤64 KiB',
			'src/review/routing-enforcement.ts:601 readReviewRouteReceiptSync — bounded regular-file read, ≤64 KiB',
			'src/tools/pr-review-submission.ts readFindingsRecords/readJsonFile — run-artifact reads for the submission ladder (unbounded readFileSync; files are writer-cap-bounded and validateSwarmPath-contained)',
			'src/tools/export-pr-review-partial-results.ts readBoundedJson/stat — post-abort export ladder reads: run-reservation.json ≤16 KiB, trigger-eval.json ≤2 MiB, findings.jsonl ≤10 MiB, coverage-disclosure.json ≤4 KiB, all bounded regular-file reads with post-read byte re-checks',
			'src/security/replay-identity.ts readReplayIdentitySidecar/readReplayIdentityClaim — single-file reads of the writer-capped artifacts (the salt and the claim are fixed-size at 65 bytes; the sidecar is a JSON map of 64-hex fingerprints, one entry per boundary key); the reads are a plain readFileSync with NO in-process byte guard, so the writer-side content is the only bound; corrupt sidecar/claim throws (fail-closed), values are non-secret 64-hex fingerprints',
		],
		schemaVersion: 'per-artifact schemas (Zod-validated rows); review route receipts schema version 1',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
				bound: 'per-run: findings ≤1000 records/call + 10 MiB read guard; route receipts ≤64 KiB/file and each receipt age-prunes at 30 d; submission-payload.json bounded by renderer caps (≤20 inline comments, evidence ≤400 chars, body ≤60000 chars plus disclosure line) and overwritten per attempt; post-abort-export.json ≤ findings cap + 24 MiB margin (the artifact re-embeds every finding, ~2.4x at 10 MiB scale) with a typed artifact-too-large refusal (never truncation); coverage-disclosure.json ≤4 KiB; verdict-settlement.{phase}.json ≤64 KiB and ≤128 items (issue #3101); the project-scoped replay-identity.salt and the per-run replay-identity.{handoff}.claim are 65 bytes each and the replay-identity.json sidecar is a JSON map of 64-hex fingerprints (one entry per boundary key); run directories age-prune at 30 d via separate retention-sweep families (src/retention/sweep.ts:170-175)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the retention sweep age-prunes run directories and independently age-prunes each .swarm/pr-review/route-receipts/{encoded-session}--{encoded-task}.json or sha256_<pair-hex>.json file at 30 d, so one fresh receipt cannot keep stale project receipts alive (src/retention/sweep.ts:170-175).',
			citation: 'src/tools/write-pr-review-artifact.ts:1002 (records cap); readFindings (10 MiB read guard); src/retention/sweep.ts:170-175',
		},
		readBound: { pattern: 'line-bounded', bound: '10 MiB findings read guard; run-reservation.json ≤16 KiB; trigger-eval.json ≤2 MiB; coverage-disclosure.json ≤4 KiB; verdict-settlement.{phase}.json ≤64 KiB bounded regular-file read (issue #3101); route receipts 64 KiB hard read bound; the replay-identity salt and handoff claim are 65-byte fixed-size files and the replay-identity.json sidecar is a JSON map of 64-hex fingerprints, read with a plain unbounded readFileSync (writer-capped); submission payload has no in-process reader (gh reads the --input file)', sync: true, citation: 'src/tools/write-pr-review-artifact.ts readFindings (10 MiB guard); src/tools/export-pr-review-partial-results.ts readBoundedJson (16 KiB / 2 MiB / 4 KiB bounds); src/pr-review/verdict-settlement.ts readVerdictSettlementReceipt (64 KiB bounded regular-file read); src/review/routing-enforcement.ts:339 MAX_ROUTE_RECEIPT_BYTES with readers at :528/:601; src/security/replay-identity.ts readReplayIdentitySidecar/readReplayIdentityClaim (writer-capped artifacts, plain readFileSync); src/tools/pr-review-submission.ts executePrReviewSubmission (submission-payload.json write)' },
		lockModel: 'artifact-boundary assertions rather than file locks; route receipts use canonical atomic replacement',
		crashBehavior: 'atomic temp+rename or temp+link (findings, handoff, route receipts); trigger-eval receipt is atomic temp+link refusing overwrite on EEXIST (createTriggerReceipt); the replay-identity salt and handoff claim are published create-only via temp+fsync+link (never a bare wx open, so an interrupted write leaves no partial target at the final path); post-abort-export via the canonical atomicWriteSwarmFile (fsync + bounded rename retry); submission-payload.json is a direct per-attempt overwrite (non-atomic, renderer-cap bounded)',
		closePolicy: 'untouched by close — the 30 d sweep owns the run-dir reap',
		resetPolicy: 'not reset',
		legacyCompatibility: 'records matched against authoritative verdicts on read',
		healthSignal: 'boundary assertion failures',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Per-run artifacts were already individually bounded (≤1000 records/call + 10 MiB read guard, src/tools/write-pr-review-artifact.ts:60,89); the #2483 retention sweep\'s pr-review-run-artifacts family (src/retention/sweep.ts:170-175) now age-prunes the run directories at 30 d, closing the no-lifecycle-decision gap behind the #2309 row.',
		},
	},
	{
		id: 'pr-review-workflow-gate-state',
		category: 2,
		pathGrammar:
			'.swarm/pr-workflow-gates/{session-stem}.json (+ .lock, .imported, .sqlite-projection) + SQLite project-database coordination_state[pr-workflow.state:<session-stem>, state] (swarm.db authority; JSON projection; session stem is sanitized slug+digest of sessionID)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/pr-review/persistence.ts', 'src/hooks/pr-workflow-gate.ts'],
		writerCitations: [
			'src/pr-review/persistence.ts:writeStateWhileLocked — SQLite coordination authority with revision/CAS and post-commit JSON projection',
			'src/pr-review/persistence.ts:appendObservabilityStateWhileLocked — observability-only no-revision-bump append through the same coordination authority and projection',
			'src/pr-review/persistence.ts:deleteStateWhileLocked — terminal projection delete followed by coordination-state delete; reversed for a corrupt row, whose projection is the recovery source',
			'src/hooks/pr-workflow-gate.ts:activatePrWorkflow:1661-1665 — project checkout-mutation lock before per-session state-mutation lock',
			'src/hooks/pr-workflow-gate.ts:clearPrWorkflowGateState:2234-2272 — terminal delete under per-session state-mutation lock only; no checkout lock',
		],
		readerCitations: [
			'src/pr-review/persistence.ts:readPrWorkflowGateStateFromDisk — authority-first read and JSON projection repair',
			'src/pr-review/persistence.ts:readPrWorkflowGateStateFromCoordination — coordination_state namespace reader',
			'src/pr-review/persistence.ts:findActivePrWorkflowInCoordination — one unvalidated coordination row of any session, for the checkout-restore guard',
			'src/pr-review/persistence.ts:importLegacyPrWorkflowGateStateIfNeeded — bounded single-file legacy import and recovery replay',
			'src/hooks/pr-workflow-gate.ts:readPrWorkflowGateStateForRecovery — crash/malformed-state recovery reader',
		],
		schemaVersion: 'PR workflow persisted state schema (Zod-bound gate codec)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'The gate-state projection is required for pre-DB recovery and remains bounded per workflow session; SQLite coordination state is authoritative after one-time import.',
			reviewedIssue: 2385,
		},
		writeLimits: { bound: 'one bounded coordination_state row and one atomic JSON projection per workflow session; projection sidecars are bounded one-for-one', scope: 'per-key', keyspaceBound: 'FINITE BY REAPER: workflow session projections and sidecars are age-pruned with the PR workflow retention family (src/retention/sweep.ts)', citation: 'src/pr-review/persistence.ts; src/retention/sweep.ts' },
		readBound: { pattern: 'indexed', bound: 'one bounded coordination row plus one bounded session projection', sync: false, citation: 'src/pr-review/persistence.ts:readPrWorkflowGateStateFromDisk/readPrWorkflowGateStateFromCoordination' },
		lockModel: 'activation: project checkout-mutation lock, then per-workflow-session state-mutation lock; clear/terminal: per-session state-mutation lock only; all persistence uses SQLite transaction/CAS revision fence',
		crashBehavior: 'SQLite WAL recovery; a coordination commit before projection/archive write is replayable and authority-first reads repair the JSON projection',
		closePolicy: 'JSON projections and sidecars are untouched by close — the 30 d retention sweep owns workflow shadow lifecycle; the SQLite authority follows the swarm.db project-db archive+clean lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy pr-workflow-gates JSON is imported once into coordination_state and retained as a repaired JSON projection; the .imported archive is projection history, not gate authority',
		issue2487Legacy: { path: '.swarm/pr-workflow-gates/{session-stem}.json', sourceFile: 'src/pr-review/persistence.ts', tokens: ['WORKFLOW_GATE_DIR', 'workflowGateStateRelativePath', 'importLegacyPrWorkflowGateStateIfNeeded', 'importCoordinationOnce'], readers: ['src/pr-review/persistence.ts:importLegacyPrWorkflowGateStateIfNeeded'], writers: ['src/pr-review/persistence.ts:workflowGateStateRelativePath'] },
		healthSignal: 'workflow-state import/recovery failures are surfaced to the gate',
		owner: '#2510 (historical implementation: #2385)',
		disposition: { kind: 'not-a-defect', proof: 'The logical stream is bounded by one SQLite authority row per workflow session plus a 30-day-pruned JSON projection/sidecars; terminal gate deletion removes authority and projection, while bounded pr_workflow_* core events remain a separate audit explanation.' },
	},
	{
		id: 'status-artifacts',
		category: 2,
		pathGrammar: '.swarm/automation-status.json + .swarm/evidence-summary.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/status-artifact.ts', 'src/background/evidence-summary-integration.ts'],
		writerCitations: [
			'src/background/status-artifact.ts:178 AutomationStatusArtifact.write — plain writeFileSync (6 mutation entry points)',
			'src/background/evidence-summary-integration.ts:70 — writeFileSync artifact',
		],
		readerCitations: ['src/background/status-artifact.ts:162 load — single file, sync, fail-open re-init'],
		schemaVersion: 'none (status-artifact); evidence-summary integration-managed',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten snapshot (filename ≤255 chars :66)', scope: 'global', citation: 'src/background/status-artifact.ts:66,178-184' },
		readBound: { pattern: 'indexed', bound: 'single small JSON', sync: true, citation: 'src/background/status-artifact.ts:162' },
		lockModel: 'none; fail-open (parse failure → fresh snapshot)',
		crashBehavior: 'non-atomic writeFileSync; truncated file self-heals to fresh snapshot on next load (:140-149)',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'automation-status.json': 'neither',
			'evidence-summary.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'reader returns null on any parse failure',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten bounded snapshot with fail-open re-init; no growth dimension (src/background/status-artifact.ts:140-184).' },
	},
	{
		id: 'dashboard-status',
		category: 2,
		pathGrammar: '.swarm/dashboard-status.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/dashboard/index.ts'],
		writerCitations: [
			'src/dashboard/index.ts:83 writeStatusFile — plain writeFileSync (start/conflict/close rewrite points)',
		],
		readerCitations: ['src/commands/dashboard.ts:25 readStatusFileRecord — single file, async, fail-open null'],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten 4-field snapshot (status/port/url/startedAt; the capability token is never persisted)', scope: 'global', citation: 'src/dashboard/index.ts:83-110' },
		readBound: { pattern: 'indexed', bound: 'single small JSON', sync: false, citation: 'src/commands/dashboard.ts:25-40' },
		lockModel: 'none; fail-open (write failure → bounded log line, dashboard still runs)',
		crashBehavior: 'non-atomic writeFileSync; truncated file fail-opens to null and the next lifecycle event rewrites it',
		closePolicy: 'rewritten to status=stopped on listener close; never deleted by close',
		closeArrayMembership: {
			'dashboard-status.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'reader returns null on any parse failure',
		healthSignal: 'n/a',
		owner: '#2509',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten bounded snapshot written only on dashboard lifecycle transitions; disabled config never writes it (zero-footprint contract).' },
	},
	{
		id: 'locks-dir',
		category: 2,
		pathGrammar: '.swarm/locks/{sha256}.lck owner-payload locks + .meta sidecars (+ legacy {sha256|.base64}.lock sentinels)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/parallel/file-locks.ts'],
		writerCitations: ['src/parallel/file-locks.ts:713 tryAcquireLock (wx owner-payload lock); :1103 writeMetaFile temp+rename'],
		readerCitations: ['src/parallel/file-locks.ts:988 listActiveLocks — directory scan filtering expired, sync'],
		schemaVersion: 'n/a',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'LOCK_TIMEOUT_MS 5 min stale expiry; cleanupExpiredLocks sweep (:864-949)', scope: 'global', citation: 'src/parallel/file-locks.ts:11,864-949' },
		readBound: { pattern: 'directory-scan', bound: 'live locks only (expired filtered)', sync: true, citation: 'src/parallel/file-locks.ts:988-1098' },
		lockModel: 'IS the lock infrastructure (wx owner-payload .lck + fenced ESRCH-only liveness breaker + legacy sentinels)',
		crashBehavior: 'fenced dead-owner break with marker-fenced takeover; orphaned .meta falls back to mtime expiry',
		closePolicy: 'untouched — deliberately excluded from close (src/commands/close/archive-stage.ts:423-424: "per-run locks are managed via the owner-payload substrate, not archived or cleaned by close")',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy base64 lock paths honored (:164-212)',
		healthSignal: 'listActiveLocks output',
		owner: '#2035 (merged)',
		disposition: { kind: 'not-a-defect', proof: 'Per-run lock machinery with fenced dead-owner recovery and deliberate close exclusion (src/parallel/file-locks.ts:11,864-949; src/commands/close/archive-stage.ts:423-424).' },
	},
	{
		id: 'task-evidence-trajectory',
		category: 3,
		pathGrammar: '.swarm/evidence/{taskId}/trajectory.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/trajectory-logger.ts'],
		writerCitations: [
			'src/hooks/trajectory-logger.ts:469 toolAfter — appendFile :555 then truncateTrajectoryFile :558 (also denied-call path :700-720)',
		],
		readerCitations: [
			'src/hooks/micro-reflector.ts:262 readTaskTrajectory — FULL-FILE, async, fail-open []',
			'src/consensus/corpus.ts:593 loadTaskTrajectories — via readTaskTrajectory per task',
		],
		schemaVersion: 'none',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'max_lines PER-FILE enforced at write time; truncation keeps newest floor(max_lines/2) (:114-133). NOTE (maintainer review #2395, finding on claim 7): the production knob is now `prm.max_trajectory_lines` (src/index.ts passes it to createTrajectoryLoggerHook and the denied-call path), previously a hardcoded 1000 — the writer CODE is unchanged but the evidence truncation budget is config-coupled; default 1000 is identical, so no default-config regression.',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER, not by key domain: one key per taskId directory, and taskId is only shape-validated (src/validation/task-id.ts:80-125 admits any /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/ id, explicitly beyond plan task numbers), so the key domain is open. What bounds it is a GLOBAL deleter: ACTIVE_STATE_DIRS_TO_CLEAN contains "evidence" (src/commands/close/constants.ts:253-269) and the close clean loop runs fs.rm(dirPath, {recursive: true}) over the whole .swarm/evidence/ tree (src/commands/close/clean-stage.ts:179-194), dropping every key in one pass on a single session-lifecycle trigger. CAVEAT (verified, do not soften): the trigger is lifecycle-driven rather than size-driven and is archive-first-gated (src/commands/close/clean-stage.ts:179-189 skips the delete when the directory was not archived), and neither /swarm reset nor /swarm reset-session touches this tree — so a session that never closes accumulates one directory per distinct taskId.',
			citation: 'src/hooks/trajectory-logger.ts:114-133,466,558',
		},
		readBound: { pattern: 'full-file', bound: '≤500 lines per file by write-side truncation', sync: false, citation: 'src/hooks/trajectory-logger.ts:558 + micro-reflector.ts:262' },
		lockModel: 'none — single-line appends; per-line JSONL validity preserved',
		crashBehavior: 'torn tail tolerated by reader; truncation runs after append so newest entry is durable first',
		closePolicy: 'cleaned — evidence/ dir archived+cleaned (ACTIVE_STATE_DIRS_TO_CLEAN src/commands/close/constants.ts:256)',
		resetPolicy: 'reset-session does not touch evidence/',
		legacyCompatibility: 'reader skips malformed lines',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Already line-bounded at write (500/file, truncateTrajectoryFile production-called at trajectory-logger.ts:558/717) and close-scoped — the issue-directed "documented separately" row, distinct from the PRM session store owned by #2041.',
		},
	},
	{
		id: 'prm-session-trajectories',
		category: 3,
		pathGrammar:
			'.swarm/trajectories/{sessionId}.jsonl (+ {sessionId}.jsonl.meta.json checkpoint; transient {sessionId}.jsonl.lock and atomic-write *.tmp)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/prm/trajectory-store.ts'],
		writerCitations: [
			'src/prm/trajectory-store.ts appendTrajectoryEntry — locked appendFile with torn-tail re-framing; per-file .lock (wx existence lock — PID written for diagnostics only, never liveness-checked — 5-min stale-break, 20x5ms retry); append-time byte ceiling + every-25-appends line-count check both run bounded reverse compaction keeping the newest floor(maxLines/2) lines (issue #2041)',
		],
		readerCitations: [
			'src/prm/trajectory-store.ts readTrajectoryWithCoverage — TAIL-BOUNDED (readMaxBytes 1 MiB), coverage complete/truncated/empty + droppedByCompaction from the checkpoint (issue #2041)',
			'src/prm/trajectory-store.ts getCurrentStep — bounded step tail read (64 KiB) merged with the atomic checkpoint; restart-seeding caller src/hooks/trajectory-logger.ts ensureSessionStepSeeded',
			'src/prm/index.ts toolAfter cold start + src/consensus/corpus.ts loadPrmSessions — via the bounded readers; corpus flips ConsensusCorpus.truncated on partial windows',
		],
		schemaVersion: 'trajectory checkpoint v1 ({sessionId}.jsonl.meta.json)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'ONE knob prm.max_trajectory_lines (default 1000) governs cache trim AND disk compaction (newest floor(maxLines/2) retained); sovereign byte ceiling max(64 KiB, maxLines*512 B) enforced at APPEND time; oversize lines (>64 KiB) skipped; age sweep 7 d + per-directory count cap 200 .jsonl (256 unlinks/run) via cleanupOldTrajectoryFiles, scheduled once per PRM-active session (debounced 10 min) + one bounded post-resolution init pass',
			scope: 'per-key',
			keyspaceBound: 'GLOBAL reaper: cleanupOldTrajectoryFiles enforces maxFilesPerDir=200 .jsonl per directory (oldest-effective-mtime first, 256 unlinks/run, converging across runs — src/prm/trajectory-store.ts TRAJECTORY_LIMITS.maxFilesPerDir/maxDeletionsPerRun), so the session-file keyspace is finite at 200 keys/dir regardless of how many sessions the host mints; the age sweep reapes idle keys on the same global trigger',
			citation: 'src/prm/trajectory-store.ts TRAJECTORY_LIMITS + sessionMaxBytesFor (#2041 shipped)',
		},
		readBound: {
			pattern: 'tail-bounded-window',
			bound: 'readMaxBytes 1 MiB (step reads 64 KiB); never a whole-file read',
			sync: false,
			citation: 'src/prm/trajectory-store.ts readTrajectoryWithCoverage/getCurrentStep',
		},
		lockModel: 'per-file cross-process .lock (wx existence lock, no PID liveness check, stale-break, bounded retry) + in-process per-key promise chain; lock-exhaust skips the append with a warned, counted loss (trajectory_health append_skip)',
		crashBehavior: 'tmp+rename atomic publish; checkpoint written after the data rewrite under the same lock and ratchets max(prev, observed); the newest window always retains the max step; torn tails re-framed on append; corrupt lines shed and counted at compaction',
		closePolicy: 'untouched (bounded at write; age/count sweep owns reaping)',
		resetPolicy: 'resetPrmSessionState clears pointers, not files; step counters reseed from the checkpoint on next mint',
		legacyCompatibility: 'pre-#2041 unbounded files migrate on first compaction (bounded tail window); readers skip malformed/oversize lines',
		healthSignal: 'trajectory_health (trigger compaction/cleanup/append_skip; counts only)',
		owner: '#2041',
		disposition: {
			kind: 'retain-by-design',
			citation: 'Bounded at write by the #2041 shipped PR (append-time byte ceiling + check-interval line compaction); the retained window IS the PRM pattern-detection contract, mirrored by the in-memory cache trim rule.',
		},
	},
	{
		id: 'prm-replays',
		category: 3,
		pathGrammar: '.swarm/replays/{sessionId}-{timestamp}.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/prm/replay.ts'],
		writerCitations: ['src/prm/replay.ts recordReplayEntry — appendFile with a per-artifact 1 MiB byte cap (REPLAY_LIMITS, issue #2041): bytes tracked in memory, stat every 16 entries, skip + one-time warn at cap (startReplayRecording prepares the path, path-validated)'],
		readerCitations: ['write-only in production (tests/external tooling consume replays)'],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: { bound: 'per-artifact 1 MiB byte cap at write (REPLAY_LIMITS, issue #2041): bytes tracked in memory, stat every 16 entries, skip + one-time warn at cap; shared age sweep 7 d + per-directory count cap 200 via cleanupOldTrajectoryFiles', scope: 'per-key', keyspaceBound: 'GLOBAL reaper: the same cleanupOldTrajectoryFiles sweep enforces maxFilesPerDir=200 .jsonl on .swarm/replays/ (oldest-first, 256 unlinks/run — src/prm/trajectory-store.ts TRAJECTORY_LIMITS), so the artifact keyspace is finite at 200 keys/dir regardless of session count', citation: 'src/prm/replay.ts REPLAY_LIMITS; trajectory-store.ts cleanupOldTrajectoryFiles (#2041 shipped)' },
		readBound: { pattern: 'write-only', bound: 'n/a', sync: false, citation: 'no production reader (verified)' },
		lockModel: 'none (single writer per artifact: one session instance owns the timestamped path; writes awaited sequentially per call site)',
		crashBehavior: 'append; torn tail harmless (no reader)',
		closePolicy: 'untouched (age/count sweep only)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a (cap skip is warned in logs; disclosed here)',
		owner: '#2041',
		disposition: {
			kind: 'retain-by-design',
			citation: 'Hard per-artifact byte cap shipped by the #2041 PR (issue #2041 Required 1 scopes replays into the PRM budget set); replays are write-only best-effort diagnostics.',
		},
	},
	{
		id: 'insight-candidates',
		category: 3,
		pathGrammar:
			'swarm.db table insight_candidate (issue #2480; legacy .swarm/insight-candidates.jsonl imported once then cold-archived .jsonl.imported)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/db/insight-candidate-store.ts',
			'src/hooks/micro-reflector.ts',
			'src/hooks/knowledge-curator.ts',
		],
		writerCitations: [
			'src/db/insight-candidate-store.ts appendInsightCandidatesDb — group-commit writer, one BEGIN IMMEDIATE txn per flush, MAX(version)+1 stream append, pending FIFO cap 500',
			'src/db/insight-candidate-store.ts consumeInsightCandidatesDb — dual-contract txn: SELECT pending batch + UPDATE consumed_at in one BEGIN IMMEDIATE; 7d consumed-row DELETE retention',
			'src/hooks/micro-reflector.ts appendInsightCandidates — delegates to the store (fail-open)',
			'src/hooks/knowledge-curator.ts consumeInsightCandidates — delegates to the store (fail-open, batch ≤ MESO_INSIGHT_BATCH_LIMIT)',
		],
		readerCitations: [
			'src/db/insight-candidate-store.ts countPendingInsightCandidatesDb — indexed COUNT over the pending partial index (status/diagnostics)',
			'src/db/insight-candidate-store.ts listPendingInsightCandidatesDb — bounded pending SELECT (postmortem raw-content surface)',
		],
		schemaVersion: 'append-only stream rows (payload JSON; identity recomputed from content — resolveInsightCandidateId)',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: {
			bound: 'INSIGHT_PENDING_CAP 500 GLOBAL FIFO on pending rows (insight-candidate-store.ts, DELETE-oldest inside the append txn) + 7-day DELETE retention on consumed rows',
			scope: 'global',
			citation: 'src/db/insight-candidate-store.ts',
		},
		readBound: { pattern: 'indexed', bound: 'pending partial index (stream_id, version) WHERE consumed_at IS NULL; batch ≤20/trigger', sync: true, citation: 'src/db/insight-candidate-store.ts consumeInsightCandidatesDb' },
		lockModel: 'SQLite WAL + busy_timeout 5000 + BEGIN IMMEDIATE write txns (append flush and consume txn); legacy import emptiness re-checked inside its txn',
		crashBehavior: 'WAL auto-recovery; unflushed queue ops are lost (crash backstop is the awaited flush, same durability as the legacy awaited file append); legacy import crash windows are idempotent',
		closePolicy: 'untouched (bounded queue inside swarm.db; swarm.db itself is archived+cleaned by the project-db row)',
		closeArrayMembership: {
			'insight-candidates.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy .jsonl imported once (one-txn, table-empty guard) then renamed .jsonl.imported; corrupt lines skipped and counted; id recomputed from content',
		issue2487Legacy: { path: '.swarm/insight-candidates.jsonl', sourceFile: 'src/db/insight-candidate-store.ts', tokens: ['insight-candidates.jsonl', 'INSIGHT_CANDIDATES_LEGACY_FILE', 'ensureInsightLegacyImported'], readers: ['src/db/insight-candidate-store.ts:ensureInsightLegacyImported', 'src/db/legacy-import.ts:importLegacyJsonl'], writers: ['src/db/insight-candidate-store.ts:INSIGHT_CANDIDATES_LEGACY_FILE'] },
		healthSignal: 'consumption counts',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Verified global 500-entry FIFO enforced on pending rows inside the append transaction plus 7-day consumed-row DELETE retention (src/db/insight-candidate-store.ts) — carried over from the legacy store and re-verified for the swarm.db migration (issue #2480).',
		},
	},
	{
		id: 'observability-events-sqlite',
		category: 3,
		pathGrammar:
			'swarm.db tables observability_event / observability_sink_health / observability_import (issue #2482; the bounded .swarm/telemetry.jsonl(.1) stream stays the operational legacy record, imported incrementally — never renamed)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/db/observability-event-store.ts'],
		writerCitations: [
			'src/db/observability-event-store.ts appendObservabilityEventDb — telemetry-listener sink; group-commit writer (one BEGIN IMMEDIATE txn per flush, durability class normal); INSERT OR IGNORE by event_id; throttled DELETE retention (MAX_OBSERVABILITY_EVENT_ROWS 50000) and health upsert ride the same batch; live rows carry a line_hash over the EOL-free JSONL line bytes (issue #2487, migrations v38/v39, obs-line-v1 namespace) correlating sink capture with the emitted legacy line; SWARM_OBSERVABILITY_SINK_DISABLE=1 gates this live path only',
			'src/db/observability-event-store.ts syncObservabilityImport — report-path-only incremental legacy import (fingerprint markers in observability_import, content-derived synthetic ids, INSERT OR IGNORE; one BEGIN IMMEDIATE per changed file); segments whose CR-normalized line hash matches an existing live row are skipped and counted in skippedLive (live/import overlap suppression, issue #2487), and a one-time same-transaction backfill (marker __live_line_hash_backfill__) populates hashes for pre-v38 live rows',
		],
		readerCitations: [
			'src/db/observability-event-store.ts queryObservabilityEvents — bounded deterministic SELECT (filters task/session/trace/batch/since; ORDER BY occurred_at,rowid; LIMIT MAX_REPORT_ROWS 5000)',
			'src/db/observability-event-store.ts readObservabilityCoverage / readObservabilitySinkHealth — coverage + health counters for /swarm report',
			'src/commands/report.ts handleReportCommand — the /swarm report consumer (surfaces skippedLiveThisSync in its sync disclosure)',
		],
		schemaVersion: 'envelope rows (eventId/kind/workflow ids/payload JSON; imported rows use sha256(obs-import-v1 + line) synthetic ids; live rows also carry line_hash = sha256(obs-line-v1 + EOL-free line), migrations v38/v39)',
		stateClass: 'operational',
		// ZB-review: the table persists raw payloads verbatim (incl. kinds the
		// event catalog labels 'sensitive'), so the honest class is 'content'.
		privacyClass: 'content',
		writeLimits: {
			bound: 'MAX_OBSERVABILITY_EVENT_ROWS 50000 GLOBAL DELETE-oldest (rowid ASC) inside the append batch every RETENTION_CHECK_INTERVAL 512 accepted events; per-payload cap MAX_EVENT_PAYLOAD_BYTES 16384 (oversize → quarantined truncated stub)',
			scope: 'global',
			citation: 'src/db/observability-event-store.ts',
		},
		readBound: { pattern: 'indexed', bound: 'idx_obs_event_* indexes; report queries LIMIT 5000 rows, quarantined rows excluded from timelines', sync: true, citation: 'src/db/observability-event-store.ts queryObservabilityEvents' },
		lockModel: 'SQLite WAL + busy_timeout 5000 + group-commit BEGIN IMMEDIATE batches (shared writer with the other swarm.db stores); legacy import runs its own BEGIN IMMEDIATE',
		crashBehavior: 'WAL auto-recovery; unflushed queue ops lost by design (fail-open observability — the telemetry.jsonl legacy line and the JSONL file remain the operational record); malformed events quarantined in-table with a reason, never dropped',
		closePolicy: 'untouched (bounded tables inside swarm.db; swarm.db itself is archived+cleaned by the project-db row)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'telemetry.jsonl(.1) NEVER renamed (it stays the live sink); syncObservabilityImport re-imports deterministically from per-file fingerprint markers — rotation/shrink triggers a content-deduped full rescan',
		healthSignal: 'observability_sink_health counters (accepted/quarantined/dropped/last_error)',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Global 50000-row DELETE-based retention + 16 KiB per-payload cap enforced inside the append batch (src/db/observability-event-store.ts runRetentionIfOverCap/buildLiveRow); rebuildable by construction — imported rows are content-derived and re-sync reproduces them (test-proven).',
		},
	},
	{
		id: 'postmortems',
		category: 3,
		pathGrammar: '.swarm/post-mortem-{planId}.md',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/curator-postmortem.ts'],
		writerCitations: ['src/hooks/curator-postmortem.ts:1119 runCuratorPostMortem — atomicWriteFile :1399, advisory lock, dedup'],
		readerCitations: ['src/hooks/curator-postmortem.ts:844 isReportValid — full read for validity, sync; /swarm status renders it'],
		schemaVersion: 'markdown report (legacy + structured action formats parsed :249,:400)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'one bounded-input report per plan (inputs capped :38-43); idempotent dedup',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: one key per planId (.swarm/post-mortem-{planId}.md). The GLOBAL deleter is a directory scan, not a per-plan hook — /swarm close readdirs .swarm/ and matches every /^post-mortem-[^/\\\\]+\\.md$/ name (src/commands/close/archive-stage.ts:351-375), copies each into the archive, records it in ctx.archivedActiveStateFiles, and then unlinks each matched artifact from .swarm/ (src/commands/close/clean-stage.ts:158-177). Because the sweep is driven by the directory listing rather than by a known set of plan ids, it reclaims keys the writer never told it about. CAVEAT: the unlink runs only for artifacts that archived successfully — src/commands/close/clean-stage.ts:48-82 deliberately preserves active state when nothing was archived — and the trigger is session close, so an unclosed session retains one report per plan.',
			citation: 'src/hooks/curator-postmortem.ts:38-43,1129-1137',
		},
		readBound: { pattern: 'full-file', bound: 'single report per plan', sync: true, citation: 'src/hooks/curator-postmortem.ts:819' },
		lockModel: 'tryAcquireLock non-blocking, skip if held (:836-846,1145-1156)',
		crashBehavior: 'atomic write; invalid report regenerated next run',
		closePolicy: 'archived+cleaned — dynamic artifacts (src/commands/close/archive-stage.ts:351-375; src/commands/close/clean-stage.ts:158-177)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'parseLegacyPostMortemActions + structured parser both tried (:249,:400,:475-490)',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Per-plan idempotent artifact with capped inputs, archived+cleaned at finalize (src/hooks/curator-postmortem.ts:1129-1137; close.ts dynamic artifact sweep).' },
	},
	{
		id: 'knowledge-promotion-evidence',
		category: 3,
		pathGrammar: '.swarm/knowledge-promotion-evidence.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/promotion-evidence-store.ts'],
		writerCitations: ['src/hooks/promotion-evidence-store.ts:73 appendPromotionEvidence — appendFile + trimIfOversized FIFO'],
		readerCitations: ['src/hooks/promotion-evidence-store.ts:123 loadPromotionEvidenceByEntry — reads the RECEIPT LEDGER, not this file (derived projection)'],
		schemaVersion: 'none',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'MAX_PROMOTION_EVIDENCE_ENTRIES 2000 GLOBAL FIFO (:41,92-105)', scope: 'global', citation: 'src/hooks/promotion-evidence-store.ts:41,92-105' },
		readBound: { pattern: 'indexed', bound: 'authoritative reader queries the receipt ledger (bounded per receipts-v2 row)', sync: false, citation: 'src/hooks/promotion-evidence-store.ts:123-167' },
		lockModel: 'none on the projection (authority lives in the locked receipt ledger)',
		crashBehavior: 'append + atomic FIFO trim (temp+rename :103-104); fail-open',
		closePolicy: 'untouched (derived, bounded)',
		closeArrayMembership: {
			'knowledge-promotion-evidence.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Verified 2000-entry global FIFO AND derived-from-authority reader (receipt ledger) — the issue-directed verify-before-retain check for "promotion evidence" passed (src/hooks/promotion-evidence-store.ts:41,113).',
		},
	},
	{
		id: 'epic-turbo-state',
		category: 3,
		pathGrammar: '.swarm/epic-state.json + .swarm/epic/{calibration.json,divergence.jsonl (Epic v1 leftovers, read-only),coupling-report.json} + .swarm/turbo-state.json + .swarm/recovery/{session-lane}.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/epic/legacy-migration.ts',
			'src/turbo/lean/state.ts',
			'src/turbo/lean/recovery.ts',
			'src/commands/coupling.ts',
		],
		writerCitations: [
			'src/epic/legacy-migration.ts:64 retireLegacyEpicSessionState — Epic v1 retirement only (/swarm epic status): deletes turbo.epic.session rows and renames .swarm/epic-state.json to .imported; nothing writes Epic v1 state any more',
			'src/turbo/lean/state.ts:601 saveLeanTurboRunState — per-session SQLite CAS; src/turbo/lean/recovery.ts:166 writeRecoveryRecord (cleared once landed cleanup succeeds :217-230)',
			'src/commands/coupling.ts:153 persistReportJson (--persist only, single rewritten file)',
		],
		readerCitations: [
			'src/epic/legacy-migration.ts:64 retireLegacyEpicSessionState — reads the retired v1 rows / projection once (bounded 4 MiB)',
			'src/epic/learning-store.ts:818 importLegacyEpicCalibrationOnce — Epic v1 calibration.json (≤4 MiB, :86) + divergence.jsonl (TAIL-BOUNDED 16 MiB, ≤10 000 records, :88) read ONCE into the learning prior (see epic-learning); nothing writes them since Epic v2 C6',
			'src/turbo/lean/recovery.ts:194 listRecoveryRecords — directory scan',
		],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'Epic v1 calibration.json / divergence.jsonl are no longer written (Epic v2 C6 — the learning prior replaced them; existing files are read once by the migration); retention sweep deletes them whole-file at 30 d (src/retention/sweep.ts:325-326); close archives+cleans epic-state.json + turbo-state.json (src/commands/close/constants.ts:53-54; src/commands/close/constants.ts:187-190) and the runs/ + epic/ dirs (src/commands/close/constants.ts:267-268)',
			scope: 'global',
			citation: 'src/retention/sweep.ts:325-326; src/commands/close/constants.ts:253-269',
		},
		readBound: { pattern: 'mixed full-file + tail', bound: 'Epic v1 leftovers read once by the learning migration: calibration.json ≤4 MiB full-file, divergence.jsonl tail-bounded 16 MiB / ≤10 000 records', sync: true, citation: 'src/epic/learning-store.ts:90,92' },
		lockModel: 'SQLite BEGIN IMMEDIATE + revision/generation CAS for session state; recovery records cleared on successful merge-back',
		crashBehavior: 'atomic rewrites with fail-closed corrupt markers and repair paths',
		closePolicy: 'archived+cleaned — epic-state.json + turbo-state.json in both arrays (src/commands/close/constants.ts:53-54; src/commands/close/constants.ts:187-190); runs/ + epic/ dirs archived+cleaned (ACTIVE_STATE_DIRS_TO_CLEAN src/commands/close/constants.ts:267-268); recovery/ stays out of close — the 30 d sweep owns it (src/retention/sweep.ts:102)',
		closeArrayMembership: {
			'epic-state.json': 'archive+clean',
			'turbo-state.json': 'archive+clean',
		},
		resetPolicy: 'Epic v1 rows: retired by /swarm epic status (src/epic/legacy-migration.ts:64); v2 epic state is the epic-lifecycle row. Lean: per-session resetLeanTurboRun (src/turbo/lean/state.ts:630)',
		legacyCompatibility: 'turbo-state.json is imported once into coordination_state and retained as a bounded projection; Epic v1 epic-state.json + turbo.epic.session rows are retired (never imported) by /swarm epic status',
		issue2487Legacy: { path: '.swarm/turbo-state.json', sourceFile: 'src/turbo/lean/state.ts', tokens: ['turbo.lean.session', 'importLegacyStateIfNeeded', 'importCoordinationOnce'], readers: ['src/turbo/lean/state.ts:importLegacyStateIfNeeded'], writers: ['src/turbo/lean/state.ts:STATE_FILE'] },
		healthSignal: 'fail-closed unreadable markers',
		owner: '#2481 (session maps); #2483 (close/sweep lifecycle); Epic v2 C6 (v1 calibration/divergence writers removed)',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Every member is bounded: the Epic v1 calibration/divergence files have no writer any more (Epic v2 C6; read once by src/epic/learning-store.ts:818 under a 4 MiB / 16 MiB bound) and the retention sweep\'s 30 d whole-file delete removes leftovers (src/retention/sweep.ts:325-326); the #2483 close wiring archives+cleans epic-state.json + turbo-state.json (src/commands/close/constants.ts:53-54; src/commands/close/constants.ts:187-190) and the runs/ + epic/ dirs (src/commands/close/constants.ts:267-268).',
		},
	},
	{
		id: 'epic-lifecycle',
		category: 3,
		pathGrammar: '.swarm/epic/epic.json (sentinel projection) + .swarm/epic/reports/<epicKey>-<stamp>.json + .swarm/epic/shaping.json (plan-shaping iteration counter, epic-shaping-v1) + project-DB coordination_state row turbo.epic.lifecycle/<epicKey>',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/epic/lifecycle.ts', 'src/epic/close.ts', 'src/epic/plan-shaping-seam.ts'],
		writerCitations: [
			'src/epic/plan-shaping-seam.ts:175 bumpShapingIteration — one small atomic JSON (plan key + iteration) rewritten per save_plan with Epic config on and no epic open',
			'src/epic/lifecycle.ts:914 createEpicRecord — CAS row create + sentinel write inside one BEGIN IMMEDIATE (the lifecycle lock)',
			'src/epic/lifecycle.ts:991 updateEpicRecord — revision-CAS row update (waves, task outcomes, phases, epic branch, closing, landing attempt); the row grows with the plan: ≤ one wave + one outcome per task, ≤ 256 co-change pairs and ≤ 256 task → component entries per wave, ≤ 20 review verdicts per phase',
			'src/epic/lifecycle.ts:1304 deleteEpicState — row delete + sentinel compare-and-delete under the lock',
			'src/epic/lifecycle.ts:1383 repairEpicSentinel — sentinel restore/remove under the lock (/swarm epic status)',
			'src/epic/close.ts:306 writeReport — one atomic report (epic-report-v2, embedding the epic scorecard) per closed epic',
		],
		readerCitations: [
			'src/epic/lifecycle.ts:801 getOpenEpic — sentinel existsSync first; one row read (≤8 rows listed) only when the sentinel exists',
			'src/epic/lifecycle.ts:736 inspectEpic — /swarm epic * and /swarm close only',
			'src/epic/plan-shaping-seam.ts:148 readShapingState — the small shaping counter, read by the same save_plan seam',
		],
		schemaVersion: 'epic-record-v1 / epic-sentinel-v1 / epic-report-v2 / epic-shaping-v1',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'at most ONE lifecycle row per project (start refuses while any row exists); one sentinel; one report per closed epic; one shaping counter (single plan key, overwritten), under .swarm/epic/ which close archives+cleans', scope: 'global', citation: 'src/epic/lifecycle.ts:896; src/commands/close/constants.ts:268' },
		readBound: { pattern: 'indexed', bound: 'sentinel existsSync + ≤8-row namespace listing + bounded plan.json (8 MiB) / ledger root line (1 MiB) reads', sync: true, citation: 'src/epic/lifecycle.ts:783' },
		lockModel: 'coordination BEGIN IMMEDIATE transaction is the lifecycle lock; row revision CAS',
		crashBehavior: 'sentinel without row ⇒ probe off, repaired by /swarm epic status; row without sentinel ⇒ probe off, sentinel restored by status; interrupted close resumes from status closing',
		closePolicy: 'finalized as abandoned-by-swarm-close BEFORE the archive stage (src/commands/close/orchestrator.ts:457); .swarm/epic/ archived+cleaned (ACTIVE_STATE_DIRS_TO_CLEAN src/commands/close/constants.ts:268)',
		resetPolicy: 'not reset — an epic is plan-scoped and survives /swarm reset-session',
		legacyCompatibility: 'Epic v1 per-session rows are retired, never imported (see epic-turbo-state)',
		healthSignal: 'corrupt row ⇒ probe false + one criticalWarn per directory; /swarm epic status reports unreadable state',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single-row project state with a sentinel projection; reports live under the close-cleaned .swarm/epic/ dir (src/commands/close/constants.ts:268) and are copied to the capped epic-prior family.' },
	},
	{
		id: 'epic-prior-reports',
		category: 3,
		pathGrammar: '.swarm/epic-prior/reports/<epicKey>-<stamp>.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/epic/close.ts'],
		writerCitations: ['src/epic/close.ts:306 writeReport — atomic report copy, then pruneEpicPriorReports keeps the newest 50'],
		readerCitations: [
			'src/epic/report.ts:77 listEpicPriorReports — /swarm epic report: one directory listing + stat per report (≤ 50 kept)',
			'src/epic/report.ts:207 readReport — one report read, ≤ MAX_EPIC_REPORT_BYTES (4 MiB); epic-report-v2 only, scorecard validated field by field',
		],
		schemaVersion: 'epic-report-v2',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'EPIC_PRIOR_REPORTS_KEEP 50 newest on every write; retention sweep 365 d + 50 entries', scope: 'global', citation: 'src/epic/close.ts:83; src/retention/sweep.ts:198' },
		readBound: { pattern: 'indexed', bound: 'one directory listing + one file (≤ 4 MiB) per /swarm epic report', sync: true, citation: 'src/epic/report.ts:207' },
		lockModel: 'none — atomic per-file writes',
		crashBehavior: 'atomic temp+rename; a missing copy only loses history',
		closePolicy: 'untouched — epic-prior/ survives /swarm close by design (not in ACTIVE_STATE_DIRS_TO_CLEAN)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Capped at 50 newest on write (src/epic/close.ts:83) with a 365 d / 50-entry sweep backstop (src/retention/sweep.ts:198); absent for projects that never closed an epic. The sibling learning prior .swarm/epic-prior/learning.json is the epic-learning row.' },
	},
	{
		id: 'epic-learning',
		category: 3,
		pathGrammar: '.swarm/epic-prior/learning.json (project prior, epic-learning-v1) + .swarm/epic/posterior.json (open epic posterior, epic-posterior-v1)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/epic/learning-store.ts'],
		writerCitations: [
			'src/epic/learning-store.ts:286 writeEpicPrior — atomic rewrite; boundEpicLearning caps it at MAX_EPIC_LEARNING_FILES 2000 + MAX_EPIC_LEARNING_EDGES 2000 (lowest mass evicted, < 0.05 dropped) and mergedEpics at 50',
			'src/epic/learning-store.ts:323 writeEpicPosterior — atomic rewrite of the open epic posterior (base + increments, each bounded the same way)',
			'src/epic/learning-store.ts:553 mergeEpicPosteriorIntoPrior — at /swarm epic close (once per epic instance): prior := bound(decay_per_epic × timeDecay(prior) ⊕ increments), posterior removed',
			'src/epic/learning-store.ts:682 resetEpicPrior — /swarm epic prior reset + --confirm=<token> (empty prior, import marker kept)',
		],
		readerCitations: [
			'src/epic/learning-store.ts:252 readEpicPrior — FULL-FILE ≤4 MiB (MAX_LEARNING_FILE_BYTES :86), bounded again on load',
			'src/epic/learning-store.ts:384 loadEpicLearningView — epic_next_wave / start sizing / /swarm epic learning',
		],
		schemaVersion: 'epic-learning-v1 / epic-posterior-v1',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'MAX_EPIC_LEARNING_FILES 2000 file statistics + MAX_EPIC_LEARNING_EDGES 2000 co-write edges per state (boundEpicLearning on every write and load); mergedEpics ≤ 50; decay ×0.7 per epic close and 0.5^(days/60) on read drop stale entries below 0.05', scope: 'global', citation: 'src/epic/learning.ts:60,62,352; src/epic/learning-store.ts:88' },
		readBound: { pattern: 'indexed', bound: 'one small JSON per level, ≤4 MiB read cap', sync: true, citation: 'src/epic/learning-store.ts:90' },
		lockModel: 'none — atomic per-file writes; the posterior is written only by the epic_next_wave call that closed a wave and by the epic close, which the epic lifecycle serializes',
		crashBehavior: 'atomic temp+rename; a posterior update lost between a wave close and the write is caught up from the epic record (idempotent per wave seq); an unreadable prior is never overwritten (planning runs without learned signals; /swarm epic prior reset clears it — two-step: preview + token, then --confirm=<token>)',
		closePolicy: 'prior untouched — epic-prior/ survives /swarm close by design (not in ACTIVE_STATE_DIRS_TO_CLEAN); the posterior lives in .swarm/epic/ (archived+cleaned, ACTIVE_STATE_DIRS_TO_CLEAN src/commands/close/constants.ts:268) after /swarm close finalization merged it into the prior',
		resetPolicy: '/swarm epic prior reset + --confirm=<token> (not reset by /swarm reset-session)',
		legacyCompatibility: 'Epic v1 .swarm/epic/calibration.json (hotModuleAdditions ⇒ α = 2) and divergence.jsonl are imported once into the prior (importedFrom marker; never re-imported, even after a reset)',
		healthSignal: 'unreadable prior ⇒ one criticalWarn per directory + /swarm epic learning / prior show report it',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Both levels are capped at 2000 files + 2000 edges on every write and load (src/epic/learning.ts:352), decayed per epic and by age, and the posterior is single-file per project inside the close-cleaned .swarm/epic/ dir (src/commands/close/constants.ts:268).' },
	},
	{
		id: 'lean-turbo-evidence',
		category: 3,
		pathGrammar: '.swarm/evidence/{phase}/lean-turbo/{laneId}.json + lean-turbo-phase.json + lean-turbo-critic.json + lean-turbo-reviewer.json + epic-phase-review.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/turbo/lean/evidence.ts', 'src/turbo/lean/integration.ts', 'src/turbo/lean/reviewer.ts', 'src/epic/phase-readiness.ts'],
		writerCitations: [
			'src/turbo/lean/evidence.ts:240 writeLaneEvidence / :293 writePhaseEvidence — atomic',
			'src/turbo/lean/integration.ts:403 writeCriticEvidence / src/turbo/lean/reviewer.ts:379 writeReviewerEvidence — atomic',
			'src/epic/phase-readiness.ts:904 runEpicPhaseReview — one atomic evidence/{phase}/epic-phase-review.json per phase, overwritten on re-review',
		],
		readerCitations: ['src/turbo/lean/evidence.ts:258,308,344 — per-file + directory listing, sync; integration.ts:248 compileCriticPackage', 'src/epic/phase-readiness.ts:439 verifyEpicPhaseReadiness — single per-phase file read by phase_complete'],
		schemaVersion: 'none',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'per-phase/per-lane artifacts; evidence/ dir archived+cleaned at close', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:253-269' },
		readBound: { pattern: 'indexed', bound: 'session-scoped evidence dir', sync: true, citation: 'src/turbo/lean/evidence.ts:258-394' },
		lockModel: 'none explicit; atomic temp+rename per file with cache invalidation',
		crashBehavior: 'atomic; ENOENT → null',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Batch-scoped per-phase/per-lane artifacts under the close-cleaned evidence/ directory (close.ts ACTIVE_STATE_DIRS_TO_CLEAN).' },
	},
	{
		id: 'evidence-gate-artifacts',
		category: 3,
		pathGrammar: '.swarm/evidence/{phase}/{drift-verifier,hallucination-guard,mutation-gate,req-coverage-phase-N,completion-verify,full-auto-N}.json + evidence/sbom/sbom-{ts}.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/tools/write-drift-evidence.ts',
			'src/tools/write-hallucination-evidence.ts',
			'src/tools/write-mutation-evidence.ts',
			'src/tools/req-coverage.ts',
			'src/tools/completion-verify.ts',
			'src/tools/sbom-generate.ts',
			'src/full-auto/oversight.ts',
			'src/agents/index.ts',
		],
		writerCitations: [
			'src/tools/write-drift-evidence.ts:275 / write-hallucination-evidence.ts:121 / write-mutation-evidence.ts:169 — atomic single JSONs',
			'src/tools/req-coverage.ts:557 — writeFileSync overwrite per phase',
			'src/tools/completion-verify.ts:486 — writeFileSync per phase',
			'src/tools/sbom-generate.ts:383 — timestamped per-run BOM (accumulates within session)',
			'src/full-auto/oversight.ts:279 — evidence/{phase}/full-auto-{seq}.json',
		],
		readerCitations: ['gate readers (check_gate_status, phase-complete gates/mutation-gate.ts) — per-file reads'],
		schemaVersion: 'per-artifact Zod schemas (bounded fields, e.g. findings ≤4000 chars)',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: { bound: 'per-phase overwrite or bounded per-run artifacts; whole tree archived+cleaned at close', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:253-269; write-hallucination-evidence.ts:34' },
		readBound: { pattern: 'indexed', bound: 'single small JSON per gate', sync: true, citation: 'src/tools/phase-complete/gates/mutation-gate.ts' },
		lockModel: 'atomic temp+rename (no lock — single-writer tools)',
		crashBehavior: 'atomic; old file preserved on failed rename',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'gate pass/fail states',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Batch-scoped gate artifacts (per-phase overwrite or per-run) under the close-cleaned evidence/ directory; sbom timestamped accumulation is bounded by session scope.' },
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 4 — guardrail audit, attestations, scope evidence
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'shell-audit',
		category: 4,
		pathGrammar: '.swarm/session/shell-audit.jsonl (+ transient .lock)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/hooks/guardrails/shell-audit-store.ts',
			'src/hooks/guardrails/audit-log.ts',
		],
		writerCitations: [
			'src/hooks/guardrails/audit-log.ts appendGuardrailDecision — the single validated+redacted decision seam (issue #2040); seven fire-and-forget call sites, all in src/hooks/guardrails/tool-before.ts; line-shaping truncates commands (4,096 chars) and redacts before persisting',
			'src/hooks/guardrails/shell-audit-store.ts appendShellAuditLineSync — per-write exclusive .swarm/session/shell-audit.lock (wx, 5-min stale-break), torn-tail re-framing, decision-class priority compaction',
		],
		readerCitations: [
			'src/hooks/guardrails/shell-audit-store.ts readShellAuditTail — tail-bounded (readMaxBytes 256 KiB), manifest-stripped, coverage complete/truncated/empty',
			'src/hooks/guardrails/shell-audit-store.ts getShellAuditFoldedSummary — header-only folded aggregate read',
			'src/services/guardrail-log-service.ts handleGuardrailLog — /swarm guardrail-log renders the bounded window (≤200 entries) with render-time re-redaction of legacy records through the CURRENT policy',
		],
		schemaVersion: 'v1 swarm-shell-audit-manifest header + retained window (issue #2040); legacy 5-field shell lines preserved byte-for-byte; typed command entries carry a 16-hex commandHash (sha256 of the redacted command, never rendered)',
		stateClass: 'operational',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'SHELL_AUDIT_LIMITS: activeMaxBytes 1 MiB (manifest+window, sovereign over both classes), securityMaxEntries 4,000 (typed decisions — never age-folded), allowedMaxEntries 2,000 + allowedAgeMaxMs 72 h (legacy allowed shell decisions), compactMaxBytes 256 KiB/pass, checkInterval 25, maxLineBytes 64 KiB (commands truncated to 4,096 chars at line-shaping time)',
			scope: 'global',
			citation: 'src/hooks/guardrails/shell-audit-store.ts SHELL_AUDIT_LIMITS (issue #2040)',
		},
		readBound: {
			pattern: 'manifest+retained-window (tail-bounded)',
			bound: 'readMaxBytes 256 KiB independent of total history; render capped at 200 entries with explicit truncation footer',
			sync: true,
			citation: 'src/hooks/guardrails/shell-audit-store.ts readShellAuditTail; src/services/guardrail-log-service.ts MAX_RENDERED_ENTRIES',
		},
		lockModel: 'exclusive .swarm/session/shell-audit.lock (wx create, 5-min mtime stale-break, bounded brief retry) held by EVERY write — appends, compaction, finalize',
		crashBehavior: 'atomic single-file rewrites (PID-scoped tmp + byte-verified rename; in-memory manifest/framing validation pre-rename); torn trailing line skipped + counted corrupt, re-framed on next append; legacy header-less files migrate in bounded fold passes',
		closePolicy: 'finalizeShellAuditForClose under the store lock (legacy drain to convergence + compaction + validated cut + ARCHIVE-TIME RE-REDACTION of retained lines through the current policy via redactDecisionLineForArchive) BEFORE the plain session/ directory archive copy, then archived (via the session dir copy) and cleaned (session dir lifecycle); the lock file is released (unlinked) by finalize so a stale lock is never archived',
		resetPolicy: '/swarm reset does not touch .swarm/session (state.json parity); /swarm reset-session deletes shell-audit.jsonl with the other session files (state.json excepted)',
		legacyCompatibility: 'header-less files read bounded (newest window); legacy records re-redact at BOTH boundaries through the CURRENT policy — render time (redactShellCommand/redactPath in guardrail-log-service) and archive time (redactDecisionLineForArchive in the close finalize) — so no legacy record bypasses current policy; the live fold pass preserves lines byte-for-byte (only the archived cut re-redacts)',
		healthSignal: 'shell_audit_health (counts-only: accepted/compacted/retained/dropped/corrupt + oldest/newest timestamps + bytes/limit_bytes)',
		owner: '#2040',
		disposition: {
			kind: 'retain-by-design',
			issue: 2040,
			citation:
				'PR 12 shipped the bounded single-file security-audit store (src/hooks/guardrails/shell-audit-store.ts manifest header + retained window under SHELL_AUDIT_LIMITS) with decision-class priority (security transitions never age out; allowed decisions 72 h / 2,000-cap), tail-bounded reads replacing the whole-file guardrail-log read, strengthened caller-independent write-time redaction plus render-time re-redaction, a validated close cut, the shell_audit_health counts-only signal, and the check:shell-audit usage ratchet; verified by tests/unit/hooks/shell-audit-*.test.ts and tests/unit/services/guardrail-log-service-bounded.test.ts.',
			note: 'Guardrail authorization is computed independently of every audit write (fail-open fire-and-forget appends) — retention and sampling can never alter a block/allow decision.',
		},
	},
	{
		id: 'attestations',
		category: 4,
		pathGrammar: '.swarm/evidence/attestations.jsonl (+ attestation_rejected events in events.jsonl)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/guardrails/file-authority.ts'],
		writerCitations: ['src/hooks/guardrails/file-authority.ts:123 recordAttestation — appendFile :130; :136 validateAndRecordAttestation (rejections → events.jsonl :156)'],
		readerCitations: ['write-only in production (no reader found — audit trail)'],
		schemaVersion: 'none',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: { bound: 'one line per attestation decision; evidence/ dir archived+cleaned at close', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:253-269' },
		readBound: { pattern: 'write-only', bound: 'n/a', sync: false, citation: 'no production reader (verified)' },
		lockModel: 'none',
		crashBehavior: 'append propagates errors to caller; torn tail unobserved (no reader)',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Session-scoped audit append under the close-cleaned evidence/ directory; no reader amplification exists.' },
	},
	{
		id: 'scopes-family',
		category: 4,
		pathGrammar: '.swarm/scopes/{scope-{taskId}.json, binding-*.json, *.generation-lock, *.retirement-intent, claim-{digest}.json}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/scope/scope-persistence.ts'],
		writerCitations: [
		'src/scope/scope-persistence.ts:1897 writeScopeToDisk (v1 projection) / :1973 writeScopeBindingToDisk (v2) / :2934 claimScopeBindingForChildDurably / :3209 replaceExistingScopeDeclaration / :2482 tombstoneScopeBinding / :2580 refreshScopeBindingLease / :2812 renewClaimedScopeBindingForDelegation (maintenance lease re-arm through :2607 refreshScopeBindingLeaseAgainst) / :1027 transitionScopeBindingState / :1150 importScopeBindingStateRows',
	],
	readerCitations: [
		'src/scope/scope-persistence.ts:4374 readScopeFromDisk — bounded 2 MiB O_NOFOLLOW v1 compatibility, sync',
		'src/scope/scope-persistence.ts:1511 readAllAuthoritativeScopeBindings — bounded indexed SQLite scan, sync',
		],
		schemaVersion:
			'v1 projection + v2 exact-generation bindings (v1 never authorizes: src/scope/scope-persistence.ts:2130-2131 readScopeBindingFromDisk)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Write-authorization scope bindings are read on every coder write preflight and must answer fail-closed with no DB handle dependency; the bounded constant set (10k files / 2 MiB / 256 tombstones / 7 d TTL) is the durability bound and clearAllScopes at close is the lifecycle.',
			reviewedIssue: 2036,
		},
		writeLimits: {
			bound: 'MAX_FILES_PER_SCOPE 10k (:110); MAX_SCOPE_BYTES 2 MiB (:112); MAX_BINDING_FILES_TO_SCAN 10k (:113); tombstones ≤256 / 7-day TTL (:114-115, scope-binding.ts:14-16); pending ≤256; v2 deny ledger (coordination_state row scope-binding-deny/deny-ledger): terminal entries capped at MAX_DENY_LEDGER_TERMINAL_ENTRIES (2048) — exceeded by entries marked rowLive (the observation is persisted and skipped without recheck, but the terminal sink never marks the generation whose row it deletes in the same transaction, so a dead-row entry follows normal TTL/FIFO eviction; a stale marker can come only from an older plugin version or from an out-of-band row deletion (for example a manual delete of the scope-binding row)), plus a backlog that shrinks by up to MAX_DENY_LEDGER_ROW_READS_PER_PRUNE (256) entries per ledger write — and pruned at DENY_LEDGER_TERMINAL_TTL_MS (24 h), admission-pending entries are never evicted',
			scope: 'global',
			citation: 'src/scope/scope-persistence.ts:110-115',
		},
		readBound: { pattern: 'directory-scan', bound: '≤10k files scanned, ≤2 MiB per scope read', sync: true, citation: 'src/scope/scope-persistence.ts:113,3505-3507' },
		lockModel: 'proper-lockfile per binding with generation-lock sidecars (:546,:786-787); bounded sync retry (:1797-1799)',
		crashBehavior: 'atomic writes; v1 write silent-no-op, v2 returns typed failures with rollback (:948-959)',
		closePolicy: 'cleaned-only — clearAllScopes rmSync, NOT archived ("scope files are ephemeral state", src/commands/close/clean-stage.ts:577-581)',
		resetPolicy: 'reset-session sweeps the authoritative scope-binding coordination rows of the reset sessions (owner/parent/workflow attribution) through the deny-ledger sink and clears their in-memory authority; rows it cannot attribute or read are left in place with an operator warning; the legacy v1 projection files under .swarm/scopes are removed by close only',
		legacyCompatibility: 'v1 disk + plan.json + pending-map fallback chain (:4105)',
		issue2487Legacy: { path: '.swarm/scopes/{scope-{taskId}.json,binding-*.json,claim-{digest}.json}', sourceFile: 'src/scope/scope-persistence.ts', tokens: ['SCOPE_BINDING_COORDINATION_IMPORT_SOURCE', 'collectLegacyScopeBindingsForImport', 'binding-', 'claim-'], readers: ['src/scope/scope-persistence.ts:collectLegacyScopeBindingsForImport', 'src/scope/scope-persistence.ts:readScopeFromDisk'], writers: ['src/scope/scope-persistence.ts:writeScopeToDisk', 'src/scope/scope-persistence.ts:writeScopeBindingToDisk'] },
		healthSignal: 'typed persistence results',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Fully bounded constant set (10k/2 MiB/256/7d) with per-binding locks and deliberate ephemeral close cleanup (src/scope/scope-persistence.ts:110-115; src/commands/close/clean-stage.ts:577-581).' },
	},
	{
		id: 'task-workflow-evidence',
		category: 4,
		pathGrammar: '.swarm/evidence/{taskId}.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/gate-evidence.ts', 'src/council/council-evidence-writer.ts'],
		writerCitations: [
			'src/gate-evidence.ts:2666 transitionTaskWorkflowEvidence / :3022 recordGateEvidence / :3135 recordAgentDispatch — locked read-modify-write, atomic write',
			'src/council/council-evidence-writer.ts:96 writeCouncilEvidence — gates.council section under withTaskEvidenceLock',
		],
		readerCitations: [
			'src/gate-evidence.ts:3179 readTaskEvidence — FULL-FILE fail-open, async; :3255 readTaskEvidenceRaw — strict, sync',
			'src/council/council-evidence-writer.ts:207 hasCouncilEvidenceAttempt',
		],
		schemaVersion: 'workflow WAL states; unrecognized states degrade to null (documented src/gate-evidence.ts:3172-3175)',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'The per-task workflow WAL gates phase transitions and must be readable during recovery before any DB handle is warmed; retryHistory ≤3 and the close-cleaned evidence/ tree bound the direct files.',
			reviewedIssue: 2036,
		},
		writeLimits: {
			bound: 'retryHistory ≤3 (schema src/gate-evidence.ts:825), retryProvenance ≤64 (src/gate-evidence.ts:831), settledTransitionKeys ≤64 (src/gate-evidence.ts:841), supersededCoderDispatchIds ≤32 (src/gate-evidence.ts:845), settledCoderDispatchIds ≤64 with IDs ≤512 characters (src/gate-evidence.ts:849-853); per-task file; evidence/ archived+cleaned at close',
			scope: 'per-key',
			keyspaceBound:
			'FINITE BY REAPER, not by key domain: one key per taskId — a flat .swarm/evidence/{taskId}.json (src/gate-evidence.ts:2428 getEvidencePath) whose taskId is only shape-validated (src/validation/task-id.ts:80-125), so the domain is open. The GLOBAL deleter is the same one the task-evidence-trajectory row cites: "evidence" is in ACTIVE_STATE_DIRS_TO_CLEAN (src/commands/close/constants.ts:253-269) and the close clean loop recursively removes the whole tree (src/commands/close/clean-stage.ts:179-194), taking every {taskId}.json with it. Note the per-file retryHistory ≤3 cap is NOT the keyspace bound — it caps one key\'s history and says nothing about how many keys exist. CAVEAT: archive-first-gated (src/commands/close/clean-stage.ts:179-189) and untouched by /swarm reset and /swarm reset-session, so an unclosed session holds one file per distinct taskId.',
			citation: 'src/gate-evidence.ts:825; src/commands/close/constants.ts:253-269 ACTIVE_STATE_DIRS_TO_CLEAN',
		},
		readBound: { pattern: 'full-file', bound: 'single per-task JSON', sync: true, citation: 'src/gate-evidence.ts:3255-3262 readTaskEvidenceRaw (readFileSync at :3262)' },
		lockModel: 'withTaskEvidenceLock (evidence/{taskId}.json key) — proper-lockfile, 60 s timeout, backoff+jitter',
		crashBehavior: 'atomic write; WAL PREPARED fencing (assertTaskEvidenceWriteAllowed src/gate-evidence.ts:486)',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'unknown workflow states read as null (graceful degrade)',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Per-task bounded artifact (retryHistory ≤3; retryProvenance, settledTransitionKeys ≤64; supersededCoderDispatchIds ≤32) under evidence lock with atomic writes and close-scoped lifecycle.' },
	},
	{
		id: 'evaluation-store',
		category: 4,
		pathGrammar: '.swarm/evolution/** (gate-audit/{runId}/, runs/, decisions/, task-sets/, tasks/, split-registry.json, test-consumption.jsonl, consensus/{reportId}.json, skills/**)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/evaluation/store.ts',
			'src/evaluation/gate-ground-truth.ts',
			'src/evaluation/gate-audit.ts',
			'src/evaluation/runner.ts',
			'src/consensus/store.ts',
			'src/services/skill-optimizer/store.ts',
			'src/services/skill-optimizer/controller.ts',
		],
		writerCitations: [
			'src/evaluation/store.ts:421/442/324/365/396/186 — write-once immutable artifacts (writeImmutable, EvaluationConflictError on divergence); :546 claimHeldOutTest appends test-consumption ledger',
			'src/evaluation/gate-ground-truth.ts:75 saveGateGroundTruth — idempotent merge append',
			'src/consensus/store.ts:109 writeConsensusReport — immutable + integrity hash; :287 pruneConsensusReports (config retention)',
			'skill-optimizer store/controller — see skill-optimizer-evolution row (subset listed here for module coverage)',
		],
		readerCitations: [
			'src/evaluation/store.ts:492 listGateAuditResults — directory scan + per-file reads',
			'src/consensus/store.ts:183 listConsensusReports — ≤1000 listed (:46), corrupt reported not fatal',
			'src/evaluation/gate-ground-truth.ts:144 readGateGroundTruth — full-file per run',
		],
		schemaVersion: 'per-artifact schemas; immutable identity = content',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'immutable write-once (no rewrite, divergent rewrite throws); consensus retention config-driven; list enumerations capped (1000 reports, 2000 corpus entries); test-consumption ledger append-only by integrity requirement',
			scope: 'global',
			citation: 'src/evaluation/store.ts:145-198; src/consensus/store.ts:46,287-319; docs/evaluation-substrate.md (immutable held-out integrity)',
		},
		readBound: { pattern: 'directory-scan', bound: 'enumeration caps (1000/2000); per-artifact full reads', sync: false, citation: 'src/consensus/store.ts:46,203; src/consensus/corpus.ts:265,366,393' },
		lockModel: 'withEvidenceLock via writeImmutableArtifact; consensus actor consensus-store',
		crashBehavior: 'write-once + idempotent merges; integrity hash re-verified on read (ConsensusIntegrityError on tamper)',
		closePolicy: 'untouched — evolution/ is in no close clean list (held-out-test integrity survives sessions by design)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'corrupt artifact reporting (corruptReportIds)',
		owner: 'this-gate',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'docs/evaluation-substrate.md — evaluation artifacts are immutable held-out-test integrity data; the test-consumption ledger MUST persist to prevent held-out reuse; write-once semantics + integrity hashes + enumeration caps + config-driven consensus retention are the bounded-reader/close proof.',
		},
	},
	{
		id: 'harness-evolution-store',
		category: 4,
		pathGrammar:
			'.swarm/evolution/harness/{current.json,candidates/{candidateId}/**,versions/{versionId}.json,ledger/{active-generation.json,generation-*/NNNNNN.jsonl}}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/harness/store.ts'],
		writerCitations: [
			'src/harness/store.ts recordHarnessCandidate / activateHarnessCandidate / rollbackHarnessVersion — locked immutable artifact writes followed by an authenticated ledger commit',
			'src/harness/store.ts reconcileHarnessPhysicalRetentionUnderLock — generation-switch compaction followed by candidate and inactive-ledger pruning',
		],
		readerCitations: [
			'src/harness/store.ts loadHarnessCurrent — pointer-fast read or replay bounded by max_replay_records',
			'src/harness/store.ts loadHarnessHistory / auditHarnessLedger — newest-first bounded history and explicit segment/replay-bounded audit',
		],
		schemaVersion: 'v1 strict candidate/version/current records + hash-chained ledger records; compacted records authenticate the retained state and candidate bindings',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'Hash-chained activation/rollback ledger whose integrity property — compacted records authenticate the retained state — is the #1825 durability contract; physical retention is globally bounded (version/candidate caps + generation-switch ledger compaction).',
			reviewedIssue: 1825,
		},
		writeLimits: {
			bound:
				'max_versions defaults to 100; max_inactive_candidates defaults to 32 (plus the newest activation handoff); candidate records are individually capped at 8 MiB; ledger segments are capped at 256 KiB and compact to one authenticated snapshot generation when max_replay_records is exceeded, with stale generations pruned after the pointer switch',
			scope: 'global',
			citation:
				'src/harness/store.ts MAX_CANDIDATE_ARTIFACT_BYTES, LEDGER_SEGMENT_MAX_BYTES, reconcileHarnessPhysicalRetentionUnderLock; src/config/schema.ts HarnessEvolutionConfigSchema',
		},
		readBound: {
			pattern: 'indexed + line-bounded',
			bound:
				'current and immutable artifacts are single-file reads; ledger replay is capped by max_replay_records (default 10,000), history has an explicit result limit, and audit is bounded by both maxSegments and maxReplayRecords',
			sync: true,
			citation:
				'src/harness/store.ts loadCurrentProjectionFast, readVerifiedLedgerRecords, loadHarnessHistory, auditHarnessLedger',
		},
		lockModel:
			'proper-lockfile on the harness root serializes every mutation, recovery, compaction pointer switch, and post-commit prune',
		crashBehavior:
			'fsynced append is the ordinary commit point; torn final lines are explicitly recoverable; compaction writes and verifies a new immutable generation before atomically switching active-generation.json, and only then best-effort prunes the old generation',
		closePolicy:
			'untouched — harness versions intentionally survive sessions as the durable activation and rollback substrate',
		resetPolicy: 'not reset',
		legacyCompatibility:
			'pre-compaction flat ledger segments remain readable until the first bounded compaction; absent compacted-record fields default to their v1 empty values',
		healthSignal:
			'mutation results report projection, artifact-prune, and physical-retention reconciliation failures separately; integrity and replay-bound failures are typed',
		owner: '#1825',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Issue #1825 requires one durable store for activation and rollback. Physical storage is globally bounded by retained version/candidate caps plus generation-switch ledger compaction, while all replay and query paths have independent record/segment/output bounds; adversarial coverage lives in tests/unit/harness/store-retention.test.ts and store-replay-bounds.test.ts.',
		},
	},
	{
		id: 'harness-opt-store',
		category: 4,
		pathGrammar:
			'.swarm/evolution/harness-opt/{state.json,tasksets/{taskSetHash}/**,rounds/{roundId}/record.json,pilots/{recordId}/record.json}',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/services/harness-optimizer/lineage.ts',
			'src/services/harness-optimizer/controller.ts',
			'src/services/harness-optimizer/execution.ts',
		],
		writerCitations: [
			'src/services/harness-optimizer/lineage.ts recordHarnessOptRound — atomic immutable round-lineage write',
			'src/services/harness-optimizer/controller.ts freezeHarnessOptTaskSet / runHarnessOptRound / evaluatePilotGraduation / stopHarnessOptLoop — locked state, task-set materialization, and pilot-record writes',
			'src/services/harness-optimizer/execution.ts materializeHarnessOptInput — content-addressed task-set input writes pinned by the task-population hash',
		],
		readerCitations: [
			'src/services/harness-optimizer/controller.ts harnessOptStatus / loadState — single-file state read',
			'src/services/harness-optimizer/lineage.ts listHarnessOptLineage / loadHarnessOptLineageRecord — bounded directory listing and single-record reads',
		],
		schemaVersion:
			'v1 strict state, round-lineage, and pilot-graduation records; content-addressed task-set inputs are pinned by their hash',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason:
				'Governed-round lineage and pilot evidence must be content-addressed immutable files whose replay identity is a runId derived from file-content hashes (the #2503 replay contract); a database row cannot provide the substrate runEvaluation identity binding the frozen task-set inputs to their hash-pinned materialization.',
			reviewedIssue: 2503,
		},
		writeLimits: {
			bound:
				'harness_opt.max_rounds bounds governed rounds (default 5, max 50); task-set inputs are content-addressed and immutable; pilot records are content-addressed by criteria plus evidence',
			scope: 'global',
			citation:
				'src/services/harness-optimizer/controller.ts runHarnessOptRound round budget; src/config/schema.ts HarnessOptConfigSchema',
		},
		readBound: {
			pattern: 'directory listing + single-file reads',
			bound:
				'history is bounded to the last 20 round records; status reads one state file; replay reads exactly one lineage record',
			sync: true,
			citation:
				'src/services/harness-optimizer/lineage.ts listHarnessOptLineage; src/commands/harness-opt.ts handleHarnessOptHistory',
		},
		lockModel:
			'proper-lockfile on the harness-opt root serializes freeze, round, and stop mutations',
		crashBehavior:
			'state, round, and pilot records are atomic renames; a round counter consumed just before a crash only skips one round number',
		closePolicy:
			'untouched — governed-round lineage and pilot evidence intentionally survive sessions',
		resetPolicy: 'not reset',
		legacyCompatibility: 'none — v1 is the initial layout',
		healthSignal:
			'typed FROZEN_CONTENT_MISMATCH, substrate TestAlreadyConsumedError pass-through, and REPLAY_DECISION_MISMATCH failures',
		owner: '#2503',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Issue #2503 requires durable governed-round lineage and pilot-graduation evidence. Round records are bounded by harness_opt.max_rounds while task-set inputs are content-addressed and immutable; coverage lives in tests/unit/harness-opt/.',
		},
	},
	{
		id: 'task-gate-evidence',
		category: 4,
		pathGrammar: '.swarm/evidence/task-gate-requirements/{taskId}.jsonl (+ repaired task-gate evidence files + task-gate-quarantine/ sidecars)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/evidence/task-gate-repair.ts', 'src/evidence/task-gate-requirements.ts'],
		writerCitations: [
			'src/evidence/task-gate-requirements.ts:521 appendTaskGateRequirementsReceiptIfNeeded via atomicWriteFile (schemaVersion 1 records); :540 read-back before append',
			'src/evidence/task-gate-repair.ts:499 fileHandle.writeFile repaired evidence under withTaskEvidenceLock; :1006 atomicWriteFile; quarantine moves into task-gate-quarantine/ (:32-35)',
		],
		readerCitations: [
			'src/evidence/task-gate-requirements.ts:245 readTaskGateRequirementsReceipts — bounded read (256 KiB cap enforced :149-175), async',
			'src/tools/repair-gate-evidence.ts + src/gate-evidence.ts consumers of the repaired evidence',
		],
		schemaVersion: 'schemaVersion 1 (z.literal(1), task-gate-requirements.ts:17)',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'Task-gate requirement receipts and repair quarantine preserve pre-repair originals as evidence under the evidence lock; per-task 256 KiB hard caps plus the shared quarantine admission cap (32 files / 12 MiB global, enforced by refusal) bound the direct files.',
			reviewedIssue: 2036,
		},
		writeLimits: {
			bound: 'MAX_TASK_GATE_REQUIREMENTS_BYTES 256 KiB per task file (:13, hard-fails OVERSIZED); repaired evidence MAX_TASK_GATE_EVIDENCE_BYTES 256 KiB (:36); quarantine caps 32 files / 12 MiB / 128 entries / 768 KiB per record (:37-40)',
			scope: 'per-key',
			keyspaceBound:
				'Two sub-streams, each finite for a different reason. (1) Requirements files, one key per taskId at .swarm/evidence/task-gate-requirements/{taskId}.jsonl (src/evidence/task-gate-requirements.ts:44) — a true SUBPATH of .swarm/evidence/, so the close-time recursive removal of the whole evidence tree (ACTIVE_STATE_DIRS_TO_CLEAN contains "evidence", src/commands/close/constants.ts:253-269; fs.rm recursive at src/commands/close/clean-stage.ts:179-194) is a global deleter over this keyspace too. (2) Quarantine sidecars carry a genuine GLOBAL count cap independent of the close lifecycle: TASK_GATE_EVIDENCE_QUARANTINE_DIR is a single shared directory with NO {taskId} path component (src/evidence/task-gate-repair.ts:32-35), and the admission check opendirs it and sums count/bytes across ALL tasks before admitting a write (src/evidence/task-gate-repair.ts:450-482), so total quarantine files can never exceed 32 / 12 MiB however many taskIds appear. CAVEAT: cap (2) bounds by REFUSAL, not eviction — at the ceiling it throws TASK_GATE_EVIDENCE_QUARANTINE_FULL and admits nothing new rather than making room; and sub-stream (1) inherits the evidence-tree caveat (archive-first-gated, untouched by /swarm reset and /swarm reset-session).',
			citation: 'src/evidence/task-gate-requirements.ts:13,149-175; src/evidence/task-gate-repair.ts:36-40',
		},
		readBound: { pattern: 'line-bounded', bound: 'reads reject files over 256 KiB (typed error)', sync: false, citation: 'src/evidence/task-gate-requirements.ts:149-175' },
		lockModel: 'withTaskEvidenceLock (same evidence/{taskId} key domain as the task-workflow-evidence row)',
		crashBehavior: 'atomic writes (atomicWriteFile / fsynced fileHandle.write); torn repair quarantined with digest',
		closePolicy: 'cleaned — evidence/ dir archived+cleaned at close',
		resetPolicy: 'not reset',
		legacyCompatibility: 'quarantine sidecars preserve pre-repair originals',
		healthSignal: 'quarantine counts',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof: 'Per-task hard byte caps (256 KiB each, typed OVERSIZED errors), locked atomic writes, bounded quarantine sidecars, and the close-cleaned evidence/ directory lifecycle (registered 2026-08-23 when the task-gate-repair work merged from main (#2301 family) introduced the writers).',
		},
	},

	{
		id: 'sast-baseline',
		category: 4,
		pathGrammar: '.swarm/evidence/{phase}/sast-baseline.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/tools/sast-baseline.ts'],
		writerCitations: ['src/tools/sast-baseline.ts:483 captureOrMergeBaseline — temp+rename :754-759,813-818; full prune of rescanned fingerprints :569-585'],
		readerCitations: ['src/tools/sast-baseline.ts:846 loadBaseline — full-file readFileSync :866, typed result, sync'],
		schemaVersion:
			'baseline schema 1.1.0 (truncation-aware; #2302 added reflow_keys[] + triage_log[] audit fields — a 1.0.0 file has no reflow_keys because they cannot be reconstructed after capture, loads exact-only, and upgrades to 1.1.0 at its next capture)',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_BASELINE_FINDINGS 2000 (:65); MAX_BASELINE_BYTES 2 MiB (:68) with truncation :690-712,777-795',
			scope: 'per-key',
			keyspaceBound:
					'FINITE BY REAPER ONLY — the key domain is open. `phase` is a positive integer with no upper limit: the tool schema is z.number().int().min(1) with no .max() (src/tools/sast-scan.ts:1016-1023, duplicated at src/tools/pre-check-batch.ts:3464-3471), validatePhase rejects only phase < 1 (src/tools/sast-baseline.ts:447-452), and PlanSchema.phases is z.array(PhaseSchema).min(1) with no cap on phase count (src/config/plan-schema.ts:110) — there is no closed phase enum anywhere on this path. What bounds it is the close-time evidence wipe: baselineRelPath resolves through validateSwarmPath (src/tools/sast-baseline.ts:191,512) to .swarm/evidence/{phase}/sast-baseline.json, a true subpath of the tree that ACTIVE_STATE_DIRS_TO_CLEAN removes recursively at /swarm close (src/commands/close/constants.ts:253-269; src/commands/close/clean-stage.ts:179-194). CAVEAT (verified): the taskId-keyed archiveEvidence retention does NOT reach these directories — it looks for evidence/{taskId}/evidence.json and silently skips a phase directory that has none (src/evidence/manager.ts:689-751) — so /swarm close is the ONLY reclaim path here, and one directory accumulates per distinct phase number until it runs.',
			citation: 'src/tools/sast-baseline.ts:65-68',
		},
		readBound: { pattern: 'full-file', bound: '≤2 MiB by write-side cap', sync: true, citation: 'src/tools/sast-baseline.ts:68,861' },
		lockModel: 'O_EXCL advisory lock with backoff, degrades to no-lock after retries (:74,403-443)',
		crashBehavior: 'temp+rename; lock released in finally',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'typed load results (not_found/invalid_schema/found); 1.0.0 baselines load exact-only (#2302) and upgrade at next capture',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Hard caps 2000 findings / 2 MiB with write-side truncation (src/tools/sast-baseline.ts:65-68,690-712).' },
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 5 — plan durability, evidence bundles, council
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'plan-ledger',
		category: 5,
		pathGrammar: '.swarm/plan-ledger.jsonl portable shadow/export + project DB plan_ledger_* tables (+ content-addressed legacy archives, reconcile archives, quarantine suffixes)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/plan/ledger.ts', 'src/plan/ledger-sqlite.ts'],
		writerCitations: [
			'src/plan/ledger.ts:1015 initLedger / :1321 appendLedgerEvent — authority-mode coordinator under LEDGER_LOCK; SQLite event+state uses FULL transactions and JSONL is the exact portable stream',
			'src/plan/ledger.ts:1628 takeSnapshotEvent; :1695 replaceTruncatedLedgerWithRecoveryRoot (corruption recovery ONLY, original content-addressed before replacement)',
			'src/plan/ledger-sqlite.ts — registry-backed SQLite event/state/import mutations; every transaction uses synchronous=FULL through the project DB durability policy',
		],
		readerCitations: [
			'src/plan/ledger.ts:998 readLedgerEvents / :2377 readLedgerEventsWithIntegrity — authority-mode coordinator; JSONL full-file replay in file-shadow mode, ordered SQLite rows after cutover',
			'src/plan/ledger.ts:984 getLatestLedgerSeq / loadLastApprovedPlan — coordinated authority reads',
		],
		schemaVersion: 'versioned plan events (docs/plan-durability.md)',
		stateClass: 'authoritative',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'The exact JSONL stream is retained without truncation as the authority during the one-release file-shadow rollout and as the portable rollback/export surface after SQLite cutover; corruption recovery content-addresses the original. SQLite plan-ledger rows share the bounded project-DB lifecycle.',
			reviewedIssue: 2484,
		},
		writeLimits: {
			bound: 'append-only by contract — NO cap, NO sampling, NO truncation; only managed re-root/corruption recovery replaces the stream after content-addressing the original',
			scope: 'global',
			citation: 'docs/plan-durability.md; src/plan/ledger.ts:1268,1629,1793',
		},
		readBound: { pattern: 'full-file', bound: 'JSONL is read fully only while it is the file-shadow authority; after cutover, ordered SQLite rows are authoritative and JSONL is repaired as a portable export', sync: true, citation: 'src/plan/ledger.ts:623-774,2278-2317' },
		lockModel: 'withEvidenceLock on the ledger path + optimistic CAS retry (appendLedgerEventWithRetry :1463); SQLite mutations also use BEGIN IMMEDIATE FULL transactions',
		crashBehavior: 'file-shadow writes use fsync-then-rename and repair SQLite by exact prefix; SQLite-authority writes commit event+state atomically and repair export failures on a later read; the marker plan-ledger.resetting of a reset that died is removed by the next plan load, save, ledger append or close that gets the ledger lock (src/plan/reset-marker.ts, #4204)',
		closePolicy: 'archived + terminal-state REMOVED unconditionally so a closed plan cannot resurrect (src/commands/close/clean-stage.ts:543-576), and the plan_ledger_* rows cleared when close keeps swarm.db for the background delegations (#4204); if they changed after the archive, or the clear fails, they stay with a close warning; when swarm.db stays for another reason, they stay; transient ledger siblings removed, but content-addressed legacy archives remain for retention (src/commands/close/clean-stage.ts:417-440)',
		closeArrayMembership: {
			'plan-ledger.jsonl': 'archive+clean',
		},
		resetPolicy: 'close/finalize is the lifecycle boundary',
		legacyCompatibility: 'checkpoints read 3 legacy locations with deprecation warnings (plan/checkpoint.ts:95-119); plan-ledger legacy archives are content-addressed and retention-bounded to newest 16 after a 30 d horizon (src/retention/sweep.ts)',
		issue2487Legacy: { path: '.swarm/plan-ledger.jsonl', sourceFile: 'src/plan/ledger.ts', tokens: ['plan-ledger.jsonl', 'LEDGER_FILENAME', 'importSqliteLedger'], readers: ['src/plan/ledger-sqlite.ts:importSqliteLedger'], writers: ['src/plan/ledger.ts:LEDGER_FILENAME'] },
		healthSignal: 'authority_mode + parity_status/replay hashes in plan_ledger_state; truncated flag + quarantine file presence during file-shadow recovery',
		owner: 'this-gate',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'docs/plan-durability.md + AGENTS.md invariant 5: authority is persisted in plan_ledger_state; JSONL remains an exact no-truncation shadow/export and close archives then removes the whole project-DB lifecycle.',
		},
	},
	{
		id: 'plan-projections',
		category: 5,
		pathGrammar: '.swarm/plan.json + .swarm/plan.md',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/plan/manager.ts',
			'src/commands/rollback.ts',
			'src/commands/reset.ts',
		],
		writerCitations: [
			'src/plan/manager.ts:1721 savePlan — plan.json temp+rename; :1761 plan.md; :1901 rebuildPlan; :2090 closePlanTerminalState',
			'src/commands/rollback.ts — lifecycle-locked checkpoint projection publication with prior-byte compensation after authoritative re-root',
			'src/commands/reset.ts — lifecycle-locked critical projection deletion with prior-byte compensation when authority cleanup aborts',
		],
		readerCitations: ['src/plan/manager.ts:837 loadPlan — full-file with auto-heal + ledger-replay fallback, async; :413 loadPlanJsonOnly'],
		schemaVersion: 'plan schema (projections of the ledger)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'content',
		writeLimits: { bound: 'single rewritten files derived from the ledger (rebuildable by replay)', scope: 'global', citation: 'src/plan/manager.ts:1942-2062' },
		readBound: { pattern: 'full-file', bound: 'single plan document', sync: false, citation: 'src/plan/manager.ts:657-727' },
		lockModel: 'tryAcquireLock on plan.json (manager.ts:1244-1248) + plan lock for mutations',
		crashBehavior: 'atomic writes; torn projection refused overwriting by truncated-ledger guard (:726-754)',
		closePolicy: 'archived+cleaned (plan.json/plan.md in both close lists; terminal-state removal)',
		closeArrayMembership: {
			'plan.json': 'archive+clean',
			'plan.md': 'archive+clean',
		},
		resetPolicy: 'close is the boundary',
		legacyCompatibility: 'auto-migrate from plan.md when plan.json missing/invalid (:1005-1042)',
		healthSignal: 'stale-projection reconciliation',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Derived projections of the authoritative ledger — rebuildable by replay, atomically written, close-scoped (src/plan/manager.ts:1942-2062).' },
	},
	{
		id: 'plan-checkpoints-exports',
		category: 5,
		pathGrammar: '.swarm/plan-export/SWARM_PLAN.{json,md} (+ legacy .swarm/SWARM_PLAN.* and <root>/SWARM_PLAN.*)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/plan/checkpoint.ts', 'src/tools/checkpoint.ts'],
		writerCitations: [
			'src/plan/checkpoint.ts:39 writeCheckpoint / :90 importCheckpoint (re-persist + plan_rebuilt event :137-141)',
			'src/tools/checkpoint.ts:230 writeCheckpointLog (checkpoints.json, FIFO max_retention default 20 :256,293,326) + :241 appendRetentionEvent',
		],
		readerCitations: ['src/plan/checkpoint.ts:95-119 — 3-location legacy reads with advisoryWarn deprecations; src/tools/checkpoint.ts:213 readCheckpointLog'],
		schemaVersion: 'checkpoint/export artifacts (issue #852 scoping)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'bounded export set; checkpoints.json FIFO 20 default (checkpoint.max_retention)', scope: 'global', citation: 'src/tools/checkpoint.ts:256,293,326' },
		readBound: { pattern: 'full-file', bound: 'single checkpoint document / ≤20-entry log', sync: true, citation: 'src/tools/checkpoint.ts:213; src/plan/checkpoint.ts:90-119' },
		lockModel: 'withCheckpointMutationLock (proper-lockfile on checkpoints.json, tools/checkpoint.ts:901-926)',
		crashBehavior: 'temp+rename; git commit precedes checkpoint recording',
		closePolicy: 'archived + removed from all three locations (src/commands/close/clean-stage.ts:450-477)',
		resetPolicy: 'close removes',
		legacyCompatibility: 'three-location reads with deprecation warnings; cleanup removes all three',
		healthSignal: 'retention events (checkpoint_retention_applied)',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Scoped export artifacts (issue #852) with FIFO-bounded checkpoint log and three-location close cleanup (src/tools/checkpoint.ts:256; src/commands/close/clean-stage.ts:450-477).' },
	},
	{
		id: 'evidence-bundles',
		category: 5,
		pathGrammar: '.swarm/evidence/{taskId}/evidence.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/evidence/manager.ts', 'src/tools/write-retro.ts', 'src/tools/sbom-generate.ts', 'src/summaries/manager.ts'],
		writerCitations: [
			'src/evidence/manager.ts:212 saveEvidence — withEvidenceLock, bundle trim MAX_BUNDLE_ENTRIES 100 (:300-304), EVIDENCE_MAX_JSON_BYTES 500 KiB, temp+rename :362-372',
			'src/evidence/manager.ts:837 archiveEvidence — retention maxAgeDays 30 / maxBundles 10 defaults (src/commands/close/archive-stage.ts:507-564)',
			'src/summaries/manager.ts:101 storeSummary — atomic (summaries row below owns lifecycle)',
		],
		readerCitations: ['src/evidence/manager.ts:522 loadEvidence — full-file Zod-validated with legacy migration, async; :654 listEvidenceTaskIds — directory list'],
		schemaVersion: 'EvidenceBundle schema_version; legacy flat retrospective migrated in place (src/evidence/manager.ts:522-651)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: '≤100 entries + ≤500 KiB per bundle; retention 30 d / 10 bundles; evidence/ close-scoped',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY A REAL GLOBAL REAPER: one key per taskId bundle directory, and archiveEvidence enumerates the ENTIRE keyspace via listEvidenceTaskIds(directory) and deletes across it (src/evidence/manager.ts:837-903) — the maxAgeDays/maxBundles retention selects victims by comparing every remaining bundle against a global count (src/evidence/manager.ts:880-897), so unlike the ≤100-entry/≤500-KiB per-bundle cap in this row\'s `bound` field, that retention IS a keyspace bound. Belt-and-braces, "evidence" is also in ACTIVE_STATE_DIRS_TO_CLEAN and the whole tree is recursively removed at close (src/commands/close/constants.ts:253-269; src/commands/close/clean-stage.ts:179-194). CAVEAT: archiveEvidence has exactly two callers — /swarm close (src/commands/close/archive-stage.ts:543-548, 30 d / 10 bundles), where the subsequent full-tree removal makes it largely redundant, and the operator-invoked /swarm archive (src/commands/archive.ts:99, 90 d / 1000 bundles). It is not wired to any automatic interval, so mid-session reclamation requires one of those two commands to run.',
			citation: 'src/evidence/manager.ts:300-356; src/commands/close/archive-stage.ts:507-564',
		},
		readBound: { pattern: 'full-file', bound: '≤500 KiB per bundle by write-side enforcement', sync: false, citation: 'src/evidence/manager.ts:333-348,543-554' },
		lockModel: 'withEvidenceLock per bundle',
		crashBehavior: 'atomic write + cache invalidation after rename (src/evidence/manager.ts:362-385)',
		closePolicy: 'cleaned — evidence/ dir lifecycle (after retention archiving)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'one-time in-place legacy migration under lock',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Hard per-bundle caps (100 entries / 500 KiB) + age/count retention + close lifecycle (src/evidence/manager.ts:300-356,837-903; src/commands/close/archive-stage.ts:507-564).' },
	},
	{
		id: 'verification-receipts',
		category: 5,
		pathGrammar:
			'.swarm/evidence/receipts/{receipt-<task|phase>-<unitId>-<12hex>.json,.md | phase-<N>-<64hex>.json} + staged export bundles .swarm/plan-export/receipt-<kind>-<unitId>-<shorthash>/{receipt.json,receipt.md,artifacts/**}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/evidence/receipt-store.ts', 'src/services/receipt-service.ts'],
		writerCitations: [
			'src/evidence/receipt-store.ts capturePhaseGateReport — writeImmutableArtifact content-addressed write-once of the bounded PhaseGateReport at the phase-commit boundary, fail-open to phase completion',
			'src/evidence/receipt-store.ts writeReceiptArtifact — per-unit withEvidenceLock serialization, idempotent-return for unchanged content signature, newest-8 exact-grammar retention',
			'src/evidence/receipt-store.ts writeExportBundle — staged .tmp dir, per-copy digest verification, atomic rename publication, full cleanup on any failure',
		],
		readerCitations: [
			'src/evidence/receipt.ts readNewestPhaseReport — bounded directory scan, exact filename grammar, sync',
			'src/evidence/receipt.ts hashReceiptArtifact — O_NOFOLLOW + fstat identity/mutation checks, sync',
			'src/evidence/receipt-verify.ts verifyReceiptBundle — pure two-root read (receipt.json + artifacts/), zero writes, sync',
		],
		schemaVersion: 'VerificationReceipt format_version 1.0.0 (receipt.ts); PhaseGateReport schemaVersion 1 (captured verbatim)',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound:
				'receipts ≤256 KiB JSON, ≤512 artifact refs, ≤64 gate records; captured reports newest-8/phase; emitted receipts newest-8/unit; per-artifact re-hash ≤16 MiB',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY THE PARENT-TREE GLOBAL LIFECYCLE, NOT by the 8-per-unit cap: keys are (kind, unitId) pairs drawn from plan tasks/phases, and .swarm/evidence (incl. receipts/) is recursively removed at close via the evidence-tree lifecycle while .swarm/plan-export bundles AND crashed-export .receipt-….tmp-* staging trees are removed by the close plan-export receipt-bundle grammar sweep (src/commands/close/clean-stage.ts, FB-003) — the same global reapers that bound the sibling evidence-bundles row. Mid-session reclamation requires /swarm close — the plan-export receipt-bundle sweep runs ONLY in the close clean stage (/swarm archive reaps the evidence tree, not plan-export).',
			citation:
				'src/evidence/receipt.ts MAX_RECEIPT_* constants; src/evidence/receipt-store.ts pruneRetention (MAX_RETAINED_PER_UNIT 8); src/commands/close/clean-stage.ts',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'receipt ≤1 MiB read cap in verify; artifacts ≤16 MiB re-hash cap; directory scans exact-grammar filtered',
			sync: true,
			citation: 'src/evidence/receipt-verify.ts MAX_VERIFY_* constants; src/evidence/receipt.ts hashReceiptArtifact',
		},
		lockModel: 'per-unit withEvidenceLock around lookup→write→prune; writeImmutableArtifact evidence lock per artifact',
		crashBehavior:
			'content-addressed write-once (byte-identical re-run idempotent); export bundles staged then atomically renamed — a crashed export leaves only a .tmp-* staging dir, never a partial final bundle',
		closePolicy: 'cleaned — rides the evidence/ tree removal (receipts subtree) and the plan-export clean stage (bundles)',
		resetPolicy: 'not reset',
		legacyCompatibility:
			'none — pre-feature phases have no captured report and emit a clear no-backfill error (#2968 documented limitation)',
		healthSignal: 'fail-open capture logs via logger.log at the phase-commit boundary',
		owner: '#2968',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Portable verification artifacts are the #2968/#2970 deliverable: newest-8 per unit + 256 KiB/512-ref/64-gate caps + staged atomic export, reclaimed at close by the evidence-tree lifecycle and the close plan-export receipt-bundle sweep (src/evidence/receipt-store.ts; src/evidence/receipt.ts; src/commands/close/clean-stage.ts).',
		},
	},
	{
		id: 'phase-participation',
		category: 5,
		pathGrammar: '.swarm/evidence/phase-participation.json (+ phase-participation-quarantine/{sha}.bin)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/evidence/phase-participation.ts'],
		writerCitations: ['src/evidence/phase-participation.ts:497 writeStore — byte-limit trim evicting oldest pending/receipts; quarantine on corruption :379-449'],
		readerCitations: ['src/evidence/phase-participation.ts:845 readPhaseParticipation — bounded raw read (:215, ≤256 KiB, symlink guards), sync'],
		schemaVersion: 'store schema with workspace freshness validation',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Workspace-fresh phase-participation receipts are validated against the workspace on every read and byte-trimmed on write under the evidence lock — a self-contained authority (256 KiB, ≤128 pending/receipts, bounded quarantine) with no DB-mediated equivalent.',
			reviewedIssue: 2036,
		},
		writeLimits: { bound: 'MAX_PHASE_PARTICIPATION_BYTES 256 KiB (:36); PENDING ≤128; RECEIPTS ≤128 (:37-38); quarantine ≤16 files / 1 MiB / 64 entries (:39-41)', scope: 'global', citation: 'src/evidence/phase-participation.ts:36-43' },
		readBound: { pattern: 'full-file', bound: '≤256 KiB by write-side trim', sync: true, citation: 'src/evidence/phase-participation.ts:215,36' },
		lockModel: 'withEvidenceLock on the store path (:159-165,643-652,733-738)',
		crashBehavior: 'atomic write; corrupt store quarantined then reset empty',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'workspace freshness check rejects stale stores',
		healthSignal: 'quarantine presence',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Hard byte/entry caps (256 KiB/128/128) with eviction and corruption quarantine (src/evidence/phase-participation.ts:36-43).' },
	},
	{
		id: 'council-round-state-attempts',
		category: 5,
		pathGrammar: '.swarm/council/round-state/{token}.json + .swarm/council/attempts/{token}.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/council/council-round-state.ts',
			'src/tools/submit-phase-council-verdicts.ts',
			'src/tools/write-final-council-evidence.ts',
			'src/tools/convene-general-council.ts',
		],
		writerCitations: [
			'src/council/council-round-state.ts:726 writeState (atomic) + :552-560 audit append with fsync; recoverAuditHistory :305-392 replays audit tail',
			'submit-phase-council-verdicts.ts / write-final-council-evidence.ts — recordUnscopedCouncilAttempt paths',
		],
		readerCitations: ['src/council/council-round-state.ts:568 readAuditTail — LINE-BOUNDED last 256 KiB (MAX_AUDIT_TAIL :19); :761 loadState with audit recovery'],
		schemaVersion: 'round state + audit trail (implicit quorumSize default)',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'Durable-every-attempt council semantics (#2046) require the fsynced round-state/attempts files to outlive any single verdict path; growth is bounded at close (council/ in the clean dirs), the audit reader is tail-bounded (≤256 KiB), and the per-token round domain is finite (MAX_ROUND 10).',
			reviewedIssue: 2046,
		},
		writeLimits: {
			bound: 'MAX_ROUND 10 (:18); audit-tail read ≤256 KiB; council/ dir archived+cleaned at close (src/commands/close/constants.ts:255)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY CLOSE plus a bounded token domain: council/ is in ACTIVE_STATE_DIRS_TO_CLEAN (src/commands/close/constants.ts:255), so every round-state/{token}.json and attempts/{token}.jsonl is removed at /swarm close on one global trigger; within a session the per-token round domain is finite (MAX_ROUND 10, src/council/council-round-state.ts:18) and the audit reader is tail-bounded (readAuditTail ≤256 KiB, src/council/council-round-state.ts:19,568).',
			citation: 'src/council/council-round-state.ts:18-19; src/commands/close/constants.ts:255',
		},
		readBound: { pattern: 'line-bounded', bound: '≤256 KiB audit tail', sync: true, citation: 'src/council/council-round-state.ts:19,568' },
		lockModel: 'withEvidenceLock on round-state path',
		crashBehavior: 'fsynced audit append before state; state recoverable from bounded audit tail',
		closePolicy: 'cleaned — council/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'maxRoundsExhausted transitions',
		owner: '#2046 (durable-every-attempt semantics); #2483 (bounded-at-close review)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Issue #2046 durable-every-attempt semantics require the round-state/attempts authority to persist every attempted round before a verdict path can return; growth is bounded at close (council/ in ACTIVE_STATE_DIRS_TO_CLEAN, src/commands/close/constants.ts:255), the audit reader is tail-bounded (readAuditTail ≤256 KiB, src/council/council-round-state.ts:19,568), and the per-token round domain is finite (MAX_ROUND 10, src/council/council-round-state.ts:18).',
		},
	},
	{
		id: 'council-criteria',
		category: 5,
		pathGrammar: '.swarm/council/{safeId(taskId)}.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/council/criteria-store.ts'],
		writerCitations: ['src/council/criteria-store.ts:33 writeCriteria — atomic'],
		readerCitations: ['src/council/criteria-store.ts:53 readCriteria — single file, sync'],
		schemaVersion: 'criteria schema (safeId dots→underscores :71-73)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'one criteria file per task; council/ dir close-scoped',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER, not by key domain: one key per safeId(taskId) flat file under .swarm/council/ (src/council/criteria-store.ts:39,48), and safeId only sanitizes characters for filesystem safety (:71-73) — it constrains the SHAPE of a key, never how many keys exist. The GLOBAL deleter is the close clean loop: "council" is in ACTIVE_STATE_DIRS_TO_CLEAN (src/commands/close/constants.ts:253-269) and the loop recursively removes .swarm/council/ entire (src/commands/close/clean-stage.ts:179-194), taking every criteria file (and the sibling round-state/ and attempts/ subtrees) in one pass. CAVEAT: archive-first-gated (src/commands/close/clean-stage.ts:179-189); /swarm reset and /swarm reset-session leave council/ alone, so a session that never closes retains one file per distinct taskId passed to declare_council_criteria.',
			citation: 'src/commands/close/constants.ts:255',
		},
		readBound: { pattern: 'indexed', bound: 'single JSON per task', sync: true, citation: 'src/council/criteria-store.ts:53' },
		lockModel: 'atomic write (single writer per task)',
		crashBehavior: 'temp+rename',
		closePolicy: 'cleaned — council/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Per-task single artifact under the close-cleaned council/ directory (close.ts ACTIVE_STATE_DIRS_TO_CLEAN).' },
	},
	{
		id: 'council-evidence-files',
		category: 5,
		pathGrammar: '.swarm/evidence/{phase}/phase-council.json + .swarm/evidence/final-council.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/tools/submit-phase-council-verdicts.ts', 'src/tools/write-final-council-evidence.ts'],
		writerCitations: [
			'src/tools/submit-phase-council-verdicts.ts:407 writePhaseCouncilEvidence — EvidenceBundle-shaped',
			'src/tools/write-final-council-evidence.ts:141 executeWriteFinalCouncilEvidence — generation-locked to plan hash, withEvidenceLock',
		],
		readerCitations: ['hasPhaseEvidenceAttempt :378 / hasFinalEvidenceAttempt :414 — attempt checks'],
		schemaVersion: 'EvidenceBundle-shaped entries',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'per-phase/per-final single artifacts; evidence/ close-scoped', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:256' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: false, citation: 'src/tools/write-final-council-evidence.ts:414' },
		lockModel: 'withEvidenceLock; final council generation-locked',
		crashBehavior: 'atomic writes',
		closePolicy: 'cleaned — evidence/ dir lifecycle',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Session-scoped single artifacts under the close-cleaned evidence/ directory; attempt durability semantics owned separately by #2046.' },
	},
	{
		id: 'record-receipt-artifacts',
		category: 5,
		pathGrammar: '.swarm/{implementation-review,issue-publication,reproduction,recurrence-sweep,branch-freshness,trace-validation,merge-approval}.json + .swarm/{issue-trace-state,issue-reference}.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/tools/record-implementation-review.ts',
			'src/tools/record-issue-publication.ts',
			'src/tools/record-issue-reproduction.ts',
			'src/tools/record-recurrence-sweep.ts',
			'src/tools/record-branch-freshness.ts',
			'src/tools/record-trace-validation.ts',
			'src/tools/record-merge-approval.ts',
			'src/hooks/issue-trace-state.ts',
			'src/commands/issue.ts',
		],
		writerCitations: [
			'record-implementation-review.ts:85 / record-issue-publication.ts:115 / record-issue-reproduction.ts:84 / record-recurrence-sweep.ts:202 — atomic single JSONs with Zod-bounded fields, persisted via atomicWriteSwarmFile (issue #2788)',
			'record-branch-freshness.ts:109 / record-trace-validation.ts:159 / record-merge-approval.ts:82 — issue #2564 v3 receipts: atomic single JSONs via atomicWriteSwarmFile (issue #2788); trace-validation upserts one bounded entry per phase under the per-file receipt lock (tryAcquireLock, src/parallel/file-locks.ts:713)',
			'issue-trace-state.ts:459 writeTraceState + issue.ts:361-419 — transactional trace-gated write with rollback (:375-419)',
		],
		readerCitations: ['issue-trace-state.ts:420,438 — full-file reads with legacy completed→status normalization (:374-393); v3 readers branch-freshness/trace-validation/merge-approval co-located'],
		schemaVersion: 'per-artifact Zod schemas (commands ≤200, text ≤4000 chars; v3 receipts ≤10 upserted entries, SHAs 40-hex)',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten receipt files; bounded fields', scope: 'global', citation: 'record-issue-reproduction.ts:28-31; record-recurrence-sweep.ts:47-74; record-trace-validation.ts:50-63' },
		readBound: { pattern: 'indexed', bound: 'single small JSONs', sync: true, citation: 'src/hooks/issue-trace-state.ts:420-436' },
		lockModel: 'atomic writes via the canonical helper; trace-validation upserts serialize under a per-file receipt lock (issue #2788); issue pair is transactional with rollback',
		crashBehavior: 'canonical temp+rename everywhere with own-temp cleanup and bounded rename retry (issue #2788); fail-open reads',
		closePolicy: 'untouched (cross-run receipts by design — issue-tracer gates read them)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy completed field normalized',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten bounded receipt files (Zod-capped fields); no growth dimension (record-* tool schemas; trace-validation capped at one entry per v3 phase enum value).' },
	},
	{
		id: 'pr-feedback-loop-state',
		category: 5,
		pathGrammar: '.swarm/pr-feedback-loop-state.json (+ .lock) + .swarm/pr-feedback-evidence/{seq}-{uuid}.json + .swarm/pr-feedback-loop-cleanups/',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/pr-feedback-loop.ts'],
		writerCitations: [
			'src/background/pr-feedback-loop.ts writeLoopState (writePrWorkflowAtomicJson rewrite, schemaVersion 1) / oversight evidence fsSync.writeFileSync / cleanup receipts',
		],
		readerCitations: [
			'src/background/pr-feedback-loop.ts readLoopState (Zod-validated, bounded by MAX_TRACKED_SESSIONS 200 FIFO)',
		],
		schemaVersion: 'schemaVersion:1 (LoopStateV1, zod-validated read)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Autonomous-loop coordination state: budgets/digests/circuit/terminals keyed by correlation; the digest ledger is the idempotency basis that prevents double actions, so it must persist across sessions like the issue-tracer receipts.',
			reviewedIssue: 2502,
		},
		writeLimits: { bound: 'one rewritten state JSON (200-correlation FIFO) + one evidence JSON per oversight dispatch (durable seq; age-pruned at 30 d by the sweep pr-feedback-evidence family, src/retention/sweep.ts:195) + one receipt per cancellation', scope: 'per-trigger', citation: 'src/background/pr-feedback-loop.ts MAX_TRACKED_SESSIONS/MAX_PROCESSED_DIGESTS/MAX_IN_FLIGHT_SESSIONS bounds' },
		readBound: { pattern: 'full-file', bound: 'state JSON full-file (Zod-validated); evidence/receipts read-only by operators', sync: true, citation: 'src/background/pr-feedback-loop.ts readLoopState' },
		lockModel: 'per-session settlement lock (withSettlementLock) + queue withQueueMutation for claims/clears',
		crashBehavior: 'atomic rewrites; an interrupted settlement leaves the processed digest recorded and re-records a truthful terminal on next run (no re-perform)',
		closeArrayMembership: { 'pr-feedback-loop-state.json': 'neither', 'pr-feedback-evidence': 'neither', 'pr-feedback-loop-cleanups': 'neither' },
		closePolicy: 'state retained — cross-run loop state (budgets/digests are the idempotency basis); evidence JSONs age-pruned at 30 d (sweep family pr-feedback-evidence); /swarm close does not remove',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Bounded rewritten state + append-once evidence/receipts (one per settlement/cancellation, durable seq); FIFO bounds cap growth; the 30 d evidence reaper (sweep family pr-feedback-evidence, src/retention/sweep.ts:195) bounds the evidence keyspace, and the transient .lock mutex is reclaimed by dead-PID/alive-age on the next mutation.' },
	},
	{
		id: 'speckit-checkoff-ledger',
		category: 5,
		pathGrammar: '.swarm/speckit-checkoff-ledger.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/sdd/speckit-checkoff.ts'],
		writerCitations: [
			'src/sdd/speckit-checkoff.ts writeLedger (atomicWriteSwarmFileSync rewrite of SPECKIT_CHECKOFF_LEDGER_REL :41-44)',
		],
		readerCitations: [
			'src/sdd/speckit-checkoff.ts readLedger (readBounded, MAX_TASKS_FILE_BYTES 512 KiB)',
		],
		schemaVersion: 'version:1 (SpeckitCheckoffLedger shape check)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'Derived projection state keyed by repo artifacts; never a phase-gate input; rebuildable at any time from specs/<feature>/tasks.md.',
			reviewedIssue: 2501,
		},
		writeLimits: { bound: 'single rewritten JSON, one entry per projected feature (MAX_SPEC_FILES 100) with bounded task entries', scope: 'per-trigger', citation: 'src/sdd/speckit-checkoff.ts writeSpeckitCheckoffLedger + MAX_TASKS_FILE_BYTES (one bounded ledger per projection)' },
		readBound: { pattern: 'full-file', bound: '512 KiB bounded read', sync: true, citation: 'src/sdd/speckit-checkoff.ts readBounded' },
		lockModel: 'single-process sync rewrite via the canonical atomic-write grammar',
		crashBehavior: 'temp+rename atomic; a torn write is impossible, a stale ledger self-heals on next projection',
		closeArrayMembership: { 'speckit-checkoff-ledger.json': 'neither' },
		closePolicy: 'retained (derived state; harmless across runs, rebuilt on next /swarm sdd project)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten bounded JSON derived from user-owned artifacts; no append growth dimension.' },
	},
	{
		id: 'spec-drift-artifacts',
		category: 5,
		pathGrammar: '.swarm/spec.md + .swarm/spec-staleness.json + .swarm/spec-snapshot.md (+ spec WAL) + .swarm/spec-archive/',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/services/spec-drift-recovery.ts',
			'src/plan/manager.ts',
			'src/hooks/system-enhancer.ts',
			'src/sdd/effective-spec.ts',
			'src/tools/save-plan.ts',
			'src/tools/spec-write.ts',
		],
		writerCitations: [
				'src/services/spec-drift-recovery.ts:242 writeWal (atomic) / :289 ensureSnapshotEvent / :309 appendEvent (verify-presence readback)',
			'src/plan/manager.ts:894-922 — spec-staleness marker write',
		],
		readerCitations: ['spec-drift-recovery.ts:124 parseMarker / :161 parseWal / :334 verifyEventPresence; sdd/effective-spec.ts read-only (bounded reads 256 KiB/512 KiB/100 files :15-17)'],
		schemaVersion: 'marker + WAL + ledger snapshots (source: spec_drift_recovery)',
		stateClass: 'authoritative',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'The spec WAL/staleness marker is the drift-gate input that must hard-block save_plan in a NEXT session with no DB handle open; single-session state, unconditionally archived+cleaned at close so the next session starts drift-free.',
			reviewedIssue: 2036,
		},
		writeLimits: { bound: 'single-session drift state; spec-archive/ + spec.md + staleness + snapshot all in close clean sets', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:16-195; src/commands/close/constants.ts:253-269 (spec.md, spec-staleness.json, spec-snapshot.md, spec-archive)' },
		readBound: { pattern: 'full-file', bound: 'bounded spec reads (effective-spec.ts:15-17)', sync: true, citation: 'src/sdd/effective-spec.ts:15-17' },
		lockModel: 'tryAcquireLock on the staleness marker + plan lock via savePlan',
		crashBehavior: 'WAL atomic; audit append verified by readback',
		closePolicy: 'archived+cleaned — unconditional removal so next session starts drift-free (src/commands/close/constants.ts:67-78 docblock)',
		closeArrayMembership: {
			'spec.md': 'archive+clean',
			'spec-staleness.json': 'archive+clean',
			'spec-snapshot.md': 'archive+clean',
		},
		resetPolicy: 'close is the boundary',
		legacyCompatibility: 'n/a',
		healthSignal: 'SPEC_DRIFT_BLOCK gate',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single-session drift state with atomic WAL, verified appends, and unconditional close cleanup (src/commands/close/constants.ts:67-78).' },
	},
	{
		id: 'workflow-wal-dirs',
		category: 5,
		pathGrammar: '.swarm/coder-settlements/{taskId}.json + .swarm/task-repairs/{taskId}.json + .swarm/task-terminals/ + .swarm/spec-archive/',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/workflow/coder-settlement.ts', 'src/workflow/task-repair.ts'],
		writerCitations: [
			'src/workflow/coder-settlement.ts:802 writeWal — per-task lock (withSettlementLock), atomic, state machine DISPATCHED→PREPARED→COMMITTED/ABORTED; MAX_LIVE_DISPATCHES 512 in-process (:102)',
			'src/workflow/task-repair.ts:161 writeWal — plan-lock-scoped recovery, verified audit append (:165-209)',
		],
		readerCitations: ['coder-settlement.ts:772 readWal / task-repair.ts:154 readWal — single-file per task'],
		schemaVersion: 'WAL state machines',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Crash-recovery WALs (coder-settlement/task-repair/task-terminals/spec-archive) must be readable before and independently of swarm.db during recovery — recovery is the one path that cannot depend on the DB being healthy; terminal states and the close-cleaned directories bound them.',
			reviewedIssue: 2036,
		},
		writeLimits: { bound: 'per-task WAL files; all four dirs in ACTIVE_STATE_DIRS_TO_CLEAN', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:253-269' },
		readBound: { pattern: 'indexed', bound: 'single JSON per task', sync: true, citation: 'src/workflow/coder-settlement.ts:772' },
		lockModel: 'per-task evidence locks; task-repair under plan lock',
		crashBehavior: 'atomic temp+rename; terminal states survive crash; recovery resumes from WAL',
		closePolicy: 'cleaned — all four dirs archived+cleaned',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'recovery outcomes',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Per-task crash-recovery WALs with locks and close-scoped directory lifecycle (close.ts ACTIVE_STATE_DIRS_TO_CLEAN).' },
	},
	{
		id: 'summaries',
		category: 5,
		pathGrammar: '.swarm/summaries/{S*}.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/summaries/manager.ts'],
		writerCitations: [
			'src/summaries/manager.ts:101 storeSummary — bunWrite+exclusive link install (atomic, no-overwrite; issue #2576); cleanupSummaries (:433) age-based delete is now wired — the retention sweep is its first production caller (src/retention/sweep.ts:248)',
		],
		readerCitations: ['src/summaries/manager.ts:210 loadFullOutput — full-file; :349 listSummaries — directory list, newest-first capped at MAX_SUMMARIES_LISTED 500 (:243,:356)'],
		schemaVersion: 'summary schema',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'summaries.retention_days (default 7) enforced by the retention sweep\'s summaries-retention pass via cleanupSummaries (src/retention/sweep.ts:243-249; src/summaries/manager.ts:455); listSummaries newest-first capped at MAX_SUMMARIES_LISTED 500 (src/summaries/manager.ts:243,356)',
			scope: 'global',
			citation: 'src/summaries/manager.ts:455; src/retention/sweep.ts:248',
		},
		readBound: { pattern: 'indexed', bound: 'per-file reads; directory listing newest-first capped at MAX_SUMMARIES_LISTED 500', sync: false, citation: 'src/summaries/manager.ts:201,340' },
		lockModel: 'atomic exclusive-install writes; no cross-process lock (allocation collision fails typed and reallocates)',
		crashBehavior: 'temp+link atomic install, no-overwrite',
		closePolicy: 'untouched — the sweep owns the retention_days horizon',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 retention sweep runs the summaries-retention pass on every sweep trigger, calling cleanupSummaries with summaries.retention_days (default 7 — src/retention/sweep.ts:243-249; src/summaries/manager.ts:455): the previously-dead setting is live and files no longer accumulate; reads are newest-first capped at MAX_SUMMARIES_LISTED 500 (src/summaries/manager.ts:243,356).',
		},
	},
	{
		id: 'architecture-summaries',
		category: 5,
		pathGrammar: '.swarm/evidence/{taskId}.json agent-summary notes + .swarm/evidence/{phase}/{phase-architecture-summary.json,architecture-supervisor.json}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/summaries/store.ts'],
		writerCitations: [
			'src/summaries/store.ts:101 writeAgentSummary — delegates to locked evidence storage',
			'src/summaries/store.ts:170 writePhaseArchitectureSummary — atomic sidecar replacement',
			'src/summaries/store.ts:208 writeSupervisorReport — atomic sidecar replacement',
		],
		readerCitations: [
			'src/summaries/store.ts:132 listAgentSummaries — evidence inventory',
			'src/summaries/store.ts:180 readPhaseArchitectureSummary — single-file read',
			'src/summaries/store.ts:255 readSupervisorReportRaw — single-file read',
		],
		schemaVersion: 'AgentWorkSummarySchema + phase/supervisor summary payloads',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'per-task/per-phase artifacts under the close-scoped evidence tree', scope: 'session-scoped', citation: 'src/commands/close.ts ACTIVE_STATE_DIRS_TO_CLEAN evidence entry' },
			readBound: { pattern: 'indexed', bound: 'single-file sidecars; agent summaries traverse the bounded evidence inventory', sync: false, citation: 'src/summaries/store.ts:132,180,255' },
		lockModel: 'agent summaries use evidence locks; sidecars use atomic replacement',
		crashBehavior: 'canonical atomic writes; malformed reads fail open',
		closePolicy: 'archived+cleaned as part of the evidence/ directory lifecycle',
		resetPolicy: 'close is the boundary',
		legacyCompatibility: 'n/a',
		healthSignal: 'malformed summary entries are skipped with warnings',
		owner: '#893',
		disposition: { kind: 'not-a-defect', proof: 'All artifacts are session-scoped beneath .swarm/evidence/, which is archived and recursively cleaned on close.' },
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 6 — knowledge family
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'knowledge-store',
		category: 6,
		pathGrammar: '.swarm/knowledge.jsonl (+ linked/hive store roots via link.json)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/hooks/knowledge-store.ts',
			'src/commands/dark-matter.ts',
			'src/hooks/knowledge-migrator.ts',
			'src/knowledge/scan-cursor.ts',
			'src/hooks/knowledge-curator.ts',
		],
		writerCitations: [
			'src/hooks/knowledge-store.ts:622 appendKnowledge / :656 rewriteKnowledge / :742 transactKnowledge / :783 transactKnowledgeWithCas — directory proper-lockfile (retries 5, stale 5000 :574-577)',
			'src/hooks/knowledge-store.ts:937 enforceKnowledgeCap (priority-aware, promoted entries protected :918-942); :1019 sweepAgedEntries (in-place archive)',
			'src/commands/dark-matter.ts:58 appendKnowledge',
		],
		readerCitations: ['src/hooks/knowledge-store.ts:144 readKnowledge — FULL-FILE (uncapped reads cached; capped reads bypass), sync/async'],
		schemaVersion: 'knowledge entry schema (revision + content_hash via CAS)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'caller-configured maxEntries (swarm_max_entries default 100) enforced by enforceKnowledgeCap; aged entries archived in place; TODO sweep removes stale',
			scope: 'global',
			citation: 'src/hooks/knowledge-store.ts:885-942,967-1015,1034-1050',
		},
			readBound: { pattern: 'full-file', bound: 'bounded transitively by the configured entry cap', sync: true, citation: 'src/hooks/knowledge-store.ts:144-169,885' },
		lockModel: 'single directory lock serializing all .swarm JSONL knowledge writes (documented trade-off :736-741)',
		crashBehavior: 'atomic rewrites (temp+rename); append path fsync-free but single-line',
		closePolicy: 'archived-only — ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:28-34), deliberately NOT cleaned (cross-session knowledge)',
		closeArrayMembership: {
			'knowledge.jsonl': 'archive-only',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'hive/link resolution via link.json; cohort stores resolved through identity',
		healthSignal: 'cap eviction + archive sweeps',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Configured entry cap with priority-aware eviction, in-place archival, and deliberate cross-session retention (src/hooks/knowledge-store.ts:885-1015; src/commands/close/constants.ts:28-34).' },
	},
	{
		id: 'knowledge-events',
		category: 6,
		pathGrammar: '.swarm/knowledge-events.jsonl + .swarm/knowledge-counter-baseline.json (+ hive shared-learnings-events.jsonl)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/knowledge-events.ts'],
		writerCitations: [
			'src/hooks/knowledge-events.ts:376 appendKnowledgeEvent / :396 appendKnowledgeEventsBatch — ONE lock + ONE trim pass (:406-439); :490 appendHiveKnowledgeEvent (FIFO 5000, no baseline folding)',
		],
		readerCitations: [
			'src/hooks/knowledge-events.ts:564 readKnowledgeEvents — full-file with optional cap, skips corrupt lines',
			'curator-postmortem / knowledge-escalator / knowledge-diagnostics / learning-metrics — diagnostic consumers; NO correctness consumer post-#2031',
		],
		schemaVersion: 'schema_version 1',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_EVENT_LOG_ENTRIES 5000 GLOBAL FIFO; evicted rows folded into knowledge-counter-baseline.json so counters survive rotation (:58,418-436,863-875)',
			scope: 'global',
			citation: 'src/hooks/knowledge-events.ts:58,406-439,863-875',
		},
		readBound: { pattern: 'full-file', bound: '≤5000 lines by FIFO + baseline folding', sync: true, citation: 'src/hooks/knowledge-events.ts:58' },
		lockModel: 'directory proper-lockfile retries 200 (batch) / stale 5000 (hive)',
		crashBehavior: 'trim best-effort after durable append; fail-open hot paths',
		closePolicy: 'untouched (bounded diagnostic stream)',
		closeArrayMembership: {
			'knowledge-events.jsonl': 'neither',
			'knowledge-counter-baseline.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy application records folded into recompute (:983-1011)',
		healthSignal: 'baseline fold counters',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Global 5000-entry FIFO with counter-baseline folding; post-#2031 diagnostic-only (no correctness consumer) — src/hooks/knowledge-events.ts:58,406-439.' },
	},
	{
		id: 'knowledge-application-legacy',
		category: 6,
		pathGrammar: '.swarm/knowledge-application.jsonl + .swarm/.knowledge-shown.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/hooks/knowledge-application.ts',
			'src/hooks/knowledge-application-gate.ts',
			'src/hooks/knowledge-reader.ts',
		],
		writerCitations: [
			'src/hooks/knowledge-application.ts:121 appendAudit — locked append, FIFO cap enforced after append (:143-147)',
			'src/hooks/knowledge-application-gate.ts:418 knowledgeApplicationTransformScan — commits via receipt ledger + legacy audit; warn events → events.jsonl :406',
		],
		readerCitations: ['src/hooks/knowledge-application.ts:404 getShownButNotAcknowledged — full-file; knowledge-events.ts:606 readLegacyApplicationRecords (counter rollups)'],
		schemaVersion: 'legacy v2 audit (n_a stored as acknowledged — documented lossiness)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'MAX_LEGACY_APPLICATION_LOG_ENTRIES 5000 FIFO (:40,143-147)', scope: 'global', citation: 'src/hooks/knowledge-application.ts:40,143-147' },
		readBound: { pattern: 'full-file', bound: '≤5000 lines by FIFO', sync: true, citation: 'src/hooks/knowledge-application.ts:404-440' },
		lockModel: 'directory proper-lockfile retries 50 / stale 5000',
		crashBehavior: 'cap best-effort after append; record failures warn only',
		closePolicy: 'untouched (bounded compatibility stream)',
		closeArrayMembership: {
			'knowledge-application.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'IS the legacy stream — post-#2031 correctness lives in receipts-v2; retirement owned by #2051',
		issue2487Legacy: { path: '.swarm/knowledge-application.jsonl', sourceFile: 'src/hooks/knowledge-application.ts', tokens: ['knowledge-application.jsonl', 'appendAudit'], readers: ['src/hooks/knowledge-application.ts:getShownButNotAcknowledged', 'src/hooks/knowledge-events.ts:readLegacyApplicationRecords'], writers: ['src/hooks/knowledge-application.ts:appendAudit'] },
		healthSignal: 'n/a',
		owner: '#2051 (retirement owner)',
		disposition: { kind: 'not-a-defect', proof: 'Bounded 5000-entry FIFO compatibility stream; authoritative correctness partitioned to receipts-v2 by #2031 (src/hooks/knowledge-application.ts:40; docs/engineering-invariants.md #2031).' },
	},
	{
		id: 'knowledge-receipts-v2',
		category: 6,
		pathGrammar: '.swarm/knowledge-receipts-v2.jsonl (+ .snapshot.json + -archive.jsonl + -archive.N.jsonl for N ≥ 2 + -quarantine.json + -quarantine.<sha256>.jsonl + .lock + .lock-recovery.db + .lock.<uuid>.recovering)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/knowledge-receipt-ledger-storage.ts', 'src/hooks/knowledge-receipt-archive.ts', 'src/hooks/knowledge-receipt-quarantine.ts'],
		writerCitations: [
			'src/hooks/knowledge-receipt-ledger-storage.ts:1000 appendFsynced (dev/ino identity checks)',
			'src/hooks/knowledge-receipt-ledger-storage.ts:1057 atomicWriteFsynced (snapshot, checkpoint, newest archive file, quarantine index and capture file)',
			'src/hooks/knowledge-receipt-archive.ts:667 writeArchivePlan (archive files, through an injected atomic writer)',
			'src/hooks/knowledge-receipt-quarantine.ts:219 captureCorruptJournal (capture file, then the index)',
			'src/hooks/knowledge-receipt-ledger.ts:3918 commitDisplayedMembership',
			'src/hooks/knowledge-receipt-ledger.ts:4214 validateAndCommitTerminalBatch',
			'src/hooks/knowledge-receipt-ledger.ts:5501 commitPhaseClosed',
			'src/hooks/knowledge-receipt-ledger.ts:5787 compactIfNeeded',
			'src/hooks/knowledge-receipt-ledger.ts:5830 recoverOversizedJournal (repair of a journal over its read limit)',
			'src/hooks/knowledge-receipt-ledger.ts:5861 ensureLegacyCutover',
			'src/hooks/knowledge-receipt-ledger.ts:3517 replaceCorruptJournal (salvage of a corrupt journal after its capture)',
		],
		readerCitations: [
			'src/hooks/knowledge-receipt-ledger.ts:5001 queryLiveMemberships',
			'src/hooks/knowledge-receipt-ledger.ts:5116 queryHistoricalOutcomes (live + every archive file)',
			'promotion-evidence-store / application gates / destructive-policy checks — authority consumers',
		],
		schemaVersion: 'V2 journal + explicit cutover version',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'The #2031 authoritative correctness ledger: fsynced append with dev/ino identity checks, quarantine-on-corruption, and phase-close+grace compaction under a custom stale-recovering lock — journal under its 32 MiB read limit, each archive file ≤10000 records / 16 MiB; a swarm.db table cannot reproduce the same one-process lock/quarantine discipline.',
			reviewedIssue: 2031,
		},
		writeLimits: {
			bound: 'Journal: hard 32 MiB write and read limit, new receipts refused above 28 MiB; compaction starts above MAX_JOURNAL_RECORDS 2000 or 3 MiB and moves rows to the archive by age, or oldest first down to 1.5 MiB; rows that can still block a gate stay live; the repair of a corrupt journal can first write up to 128 MiB. Archive: MAX_ARCHIVE_RECORDS 10000 / 16 MiB for EACH file. Quarantine: 8 captures of at most 128 MiB each, index 10 MiB; a repair refuses above that and deletes none. The NUMBER of archive files grows with use and has no cap, by owner decision (#4328): keep every receipt, drop and summarize nothing',
			scope: 'global',
			citation: 'src/hooks/knowledge-receipt-ledger.ts:419-446; src/hooks/knowledge-receipt-quarantine.ts:27-28; src/hooks/knowledge-receipt-retention.ts:120 planRetention',
		},
		readBound: { pattern: 'indexed', bound: 'journal ≤32 MiB; each archive file ≤10000 records / 16 MiB, full files parsed once per process; repair reads a journal ≤128 MiB', sync: true, citation: 'src/hooks/knowledge-receipt-ledger.ts:419-446' },
		lockModel: 'custom receipt lock with stale-owner recovery (LOCK_TIMEOUT 500 ms, uninitialized-lock reclamation 30 s). Only the holder of an open SQLite write transaction on .lock-recovery.db may recover (#4388); nobody deletes that empty file, and without SQLite the recovery has no such protection',
		crashBehavior: 'a process killed during a lock recovery can leave one .lock.<uuid>.recovering file; a later receipt call deletes it after 30 s, at most 16 for each call, when its owner is dead and .lock-recovery.db can give the recovery right, otherwise it stays (#4388); fsynced append + identity checks; partial tail quarantined + truncated; snapshot failure never fails the commit; a killed write can leave one <target>.<pid>.<uuid>.tmp file, up to 128 MiB for a capture, which the capture limit does not count and /swarm close moves to .swarm/quarantine/ only when it is stale, its target file exists and git confirms that it is not tracked; otherwise it stays and is reported',
		closePolicy: 'close may copy for forensics but NEVER deletes live or archived receipts, numbered archive files included (#2031, #4328)',
		closeArrayMembership: {
			'knowledge-receipts-v2.jsonl': 'archive-only',
			'knowledge-receipts-v2.snapshot.json': 'archive-only',
			'knowledge-receipts-v2-archive.jsonl': 'archive-only',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy_unverifiable typed state for missing/evicted/linked membership — never inferred',
		healthSignal: 'receipt completion metrics (#2044 consumer)',
		owner: '#2031 (merged)',
		disposition: { kind: 'retain-by-design', citation: 'Issue #4328, owner decision: every receipt is kept and history continues in further archive files. The journal and each file are bounded; total disk use is not (src/hooks/knowledge-receipt-ledger.ts:419-446; docs/knowledge.md).' },
	},
	{
		id: 'mcp-write-receipts',
		category: 6,
		pathGrammar: '.swarm/mcp-write-receipts.jsonl + .swarm/mcp-write-receipts-archive.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/mcp/write-receipts.ts'],
		writerCitations: [
			'src/mcp/write-receipts.ts:756-865 writeReceiptStorage — bounded active/archive JSONL rewrites via atomicWriteSwarmFile',
			'src/mcp/write-receipts.ts:866-906 withReceiptLock — locked receipt transition persistence',
		],
		readerCitations: [
			'src/mcp/write-receipts.ts:599-755 readJournal/readReceiptStorage — lstat-guarded fixed-buffer reads and schema validation',
			'src/mcp/write-receipts.ts:907-1032 prepareReceipt — bounded lifecycle lookup under the receipt lock',
			'src/mcp/write-receipts.ts:538-585 readWriteReceiptStatus — bounded status probe without writes',
		],
		schemaVersion: 'receipt record version 1 (Zod-validated JSONL records)',
		stateClass: 'authoritative',
		privacyClass: 'mixed',
		directFileExemption: {
			reason: 'MCP write settlement is intentionally a separate direct-file authority: PREPARED is durable before knowledge mutation, the receipt-only lock is released before production execution, and the bounded active journal plus terminal archive preserves uncertainty without nesting the knowledge-store transaction lock.',
			reviewedIssue: 2500,
		},
		writeLimits: {
			bound: 'active MAX_RECEIPT_RECORDS 500 / MAX_RECEIPT_JOURNAL_BYTES 512 KiB; terminal archive MAX_RECEIPT_ARCHIVE_RECORDS 10000 / MAX_RECEIPT_ARCHIVE_BYTES 16 MiB; MAX_RECEIPT_LINE_BYTES 16 KiB; archive pressure fails closed (:37-45,684-760)',
			scope: 'global',
			citation: 'src/mcp/write-receipts.ts:37-45,684-760',
		},
		readBound: {
			pattern: 'line-bounded',
			bound: 'active ≤512 KiB/500 records plus archive ≤16 MiB/10000 records; fixed-buffer reads before parsing',
			sync: false,
			citation: 'src/mcp/write-receipts.ts:587-684',
		},
		lockModel: 'dedicated proper-lockfile receipt lock around bounded lookup and transitions; released before knowledge_add production mutation (:866-900)',
		crashBehavior: 'PREPARED is atomically durable before mutation; final failures remain PREPARED or become IN_DOUBT; malformed/truncated history fails closed (:907-1158)',
		closePolicy: 'untouched — terminal history is archived automatically for reconciliation; unresolved records remain in the active journal; archive exhaustion refuses new writes',
		closeArrayMembership: {
			'mcp-write-receipts.jsonl': 'neither',
			'mcp-write-receipts-archive.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a — new issue #2500 MCP-only receipt surface',
		healthSignal: 'receipt state, replay/conflict outcomes, and bounded journal failures are surfaced in MCP responses',
		owner: '#2500',
		disposition: {
			kind: 'not-a-defect',
			proof: 'The active journal and terminal archive have independent hard record/byte caps with a 16 KiB per-line cap; terminal records move to the bounded archive automatically while PREPARED and IN_DOUBT records remain active, and both stores are read with fixed bounds (src/mcp/write-receipts.ts:37-45,587-760).',
		},
	},
	{
		id: 'knowledge-aux-lists',
		category: 6,
		pathGrammar: '.swarm/knowledge-{rejected,quarantined,unactionable,rewrites}.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/knowledge-validator.ts'],
		writerCitations: [
			'src/hooks/knowledge-validator.ts:881 quarantineEntry (cap 100, lock, atomic store rewrite + sidecar append) / :788 appendUnactionable (cap 200, Jaccard dedupe) / :1048 restoreEntry / :1203 unarchiveEntry',
			'rejected + rewrites written via knowledge-store.ts:1059 (cap 20) / :373 (MAX_REWRITE_HISTORY 2000)',
		],
		readerCitations: ['readKnowledge delegates (knowledge-store.ts:292-357); curator-postmortem reads unactionable ≤1000 (curator-postmortem.ts:43,1213)'],
		schemaVersion: 'per-list schemas',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'rejected FIFO 20 (default); quarantined FIFO 100; unactionable FIFO 200 (deduped); rewrites FIFO 2000',
			scope: 'global',
			citation: 'src/hooks/knowledge-store.ts:1062,378; src/hooks/knowledge-validator.ts:810,1024-1035',
		},
		readBound: { pattern: 'full-file', bound: '≤ cap per list (20/100/200/2000)', sync: true, citation: 'citations above' },
		lockModel: 'directory proper-lockfile (retries 5, stale 5000) — same knowledge lock domain',
		crashBehavior: 'atomic store rewrites under lock; quarantine moves are single-lock two-file operations',
		closePolicy: 'knowledge-rejected.jsonl archived+cleaned (ACTIVE_STATE_TO_CLEAN src/commands/close/constants.ts:160); others untouched (bounded)',
		closeArrayMembership: {
			'knowledge-rejected.jsonl': 'archive+clean',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'restore/unarchive paths return quarantined/archived entries',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Every list has a hard FIFO cap (20/100/200/2000) enforced under the knowledge lock (knowledge-store.ts:1062,378; knowledge-validator.ts:810,1024-1035).' },
	},
	{
		id: 'knowledge-retractions',
		category: 6,
		pathGrammar: '.swarm/knowledge-retractions.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/knowledge-store.ts'],
		writerCitations: ['src/hooks/knowledge-store.ts:333 appendRetractionRecord — appendCappedJsonl under the knowledge directory lock, MAX_RETRACTION_RECORDS 500 FIFO compaction (:352-356)'],
		readerCitations: ['src/hooks/knowledge-store.ts:319 readRetractionRecords — TAIL-BOUNDED readTailJsonl at the same 500-entry cap (:325-327)'],
		schemaVersion: 'retraction record schema',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_RETRACTION_RECORDS 500 FIFO enforced on every append (appendCappedJsonl, crash-atomic compaction) and the same cap bounds the tail reader',
			scope: 'global',
			citation: 'src/hooks/knowledge-store.ts:316,352',
		},
		readBound: { pattern: 'tail', bound: '≤500 newest records (readTailJsonl at the MAX_RETRACTION_RECORDS cap)', sync: true, citation: 'src/hooks/knowledge-store.ts:319' },
		lockModel: 'knowledge directory proper-lockfile around the capped append (retries 5, stale 5000)',
		crashBehavior: 'append + crash-atomic FIFO compaction (temp+rename)',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'knowledge-retractions.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'MAX_RETRACTION_RECORDS 500 (src/hooks/knowledge-store.ts:316) is enforced on EVERY append via appendCappedJsonl\'s crash-atomic FIFO compaction (:332,352-356) and the reader is tail-bounded at the same cap (readTailJsonl, :318-327) — the uncapped-append gap behind the #2309 row is closed by the #2483 §2 cap.',
		},
	},
	{
		id: 'hive-stores',
		category: 6,
		pathGrammar: '<hive-data-dir>/shared-learnings.jsonl (+ -rejected.jsonl, -events.jsonl, -quarantined.jsonl)',
		canonicalRoot: 'platform-config',
		writerModules: [
			'src/hooks/hive-transaction.ts',
			'src/knowledge/identity.ts',
			'src/knowledge/family-migration.ts',
			'src/knowledge/hive-quarantine.ts',
			'src/knowledge/worktree-identity.ts',
		],
		writerCitations: [
			'src/hooks/hive-transaction.ts:165 transactHiveStore — single cross-process lock spanning read/validate/cap/staged-appends/atomic-persist (:206-326)',
			'src/knowledge/identity.ts:201 writeProjectIdentity — platform config identity.json',
			'src/knowledge/family-migration.ts — staged directory migration writes',
		],
		readerCitations: ['readKnowledge over hive paths (inside transactHiveStore); knowledge-events hive readers'],
		schemaVersion: 'knowledge entry schema; events FIFO 5000',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'store cap via HiveMutationOutcome.maxEntries under the same transaction; events FIFO 5000; rejected/quarantined sidecars deliberately NEVER trimmed (#2033 quarantine preservation :125-127)',
			scope: 'global',
			citation: 'src/hooks/hive-transaction.ts:116,125-127,245-253,410-423',
		},
		readBound: { pattern: 'full-file', bound: 'store capped by configured maxEntries; events ≤5000; rejected/quarantined preserved by invariant', sync: true, citation: 'src/hooks/hive-transaction.ts:245-253' },
		lockModel: 'proper-lockfile on hive dir stale 5000 — all writers share it',
		crashBehavior: 'atomic store persist; HiveStagedAppendError after rewrite requires caller compensation; quarantine rollback per #2033',
		closePolicy: 'untouched (cross-project hive)',
		resetPolicy: 'exact-ID quarantine with rollback (#2033) — never bulk delete',
		legacyCompatibility: 'family migration from legacy stores',
		healthSignal: 'staged-append compensation events',
		owner: '#2033 (merged)',
		disposition: {
			kind: 'retain-by-design',
			citation: '#2033 hive containment/quarantine contract: quarantined sidecars are evidence and must never be FIFO-trimmed (hive-transaction.ts:125-127); the store itself is capped inside the transaction; exact-ID quarantine with rollback is the sanctioned lifecycle.',
		},
	},
	{
		id: 'review-route-receipt-key',
		category: 6,
		pathGrammar: '<hive-data-dir>/review-route-receipts.key',
		canonicalRoot: 'platform-config',
		writerModules: ['src/review/routing-enforcement.ts'],
		writerCitations: [
			'src/review/routing-enforcement.ts:376-412 readRouteReceiptSecret — user-scoped key read/creation; exclusive wx write with 0o600 mode (:397-401)',
		],
		readerCitations: [
			'src/review/routing-enforcement.ts:376-390 readRouteReceiptSecret — regular-file check and exact 64-hex parse',
			'src/review/routing-enforcement.ts:415-430 readRouteReceiptSecretSync — synchronous regular-file check and parse',
		],
		schemaVersion: 'v1 route-receipt MAC key: exactly 32 random bytes stored as 64 lowercase hex characters',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: {
			bound: 'single fixed-size 64-byte ASCII secret; first-use creation is exclusive (flag wx) and never appends or grows',
			scope: 'global',
			citation: 'src/review/routing-enforcement.ts:351-368,392-412',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'single key file parsed only when it is a regular file and matches exactly 64 lowercase hex characters',
			sync: true,
			citation: 'src/review/routing-enforcement.ts:371-390,415-430',
		},
		lockModel:
			'exclusive first-use creation (wx) plus platform user-profile ACLs; concurrent losers re-read the winner key',
		crashBehavior:
			'partial or malformed files fail closed as ROUTE_RECEIPT_SECRET_INVALID; an EEXIST race re-reads the complete winner file',
		closePolicy: 'untouched — cross-project user-scoped authentication material must outlive any single project close',
		resetPolicy:
			'not reset — deleting or replacing the key invalidates existing receipt MACs and causes fail-closed regeneration on next first use; no bulk reset path is provided',
		legacyCompatibility:
			'n/a for the key file; unsigned or legacy receipts remain rejected and are regenerated under the current key on routed dispatch',
		healthSignal: 'ROUTE_RECEIPT_SECRET_INVALID and ROUTE_RECEIPT_AUTH_INVALID fail-closed diagnostics',
		owner: '#2491',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'The key is deliberate platform-config authentication state, bounded to one fixed-size file and protected by exclusive creation plus user-profile permissions; retaining it across projects is required for receipt verification and its lifecycle is fail-closed on corruption.',
		},
	},
	{
		id: 'synonym-map',
		category: 6,
		pathGrammar: '.swarm/synonym-map.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/synonym-map.ts'],
		writerCitations: ['src/services/synonym-map.ts:381 writeSynonymMapAtomic — dir lock + temp+rename'],
		readerCitations: ['src/services/synonym-map.ts:354 readSynonymMap — bounded read ceiling (maxPairs×512 B, floor 64 KiB :288-290)'],
		schemaVersion: 'none',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'DEFAULT_MAX_PAIRS 500 LRU (:40); MAX_TOKEN_LENGTH 64 (:38)', scope: 'global', citation: 'src/services/synonym-map.ts:38-40' },
		readBound: { pattern: 'indexed', bound: 'read ceiling ≈ maxPairs×512 B', sync: true, citation: 'src/services/synonym-map.ts:288-290,365-379' },
		lockModel: 'directory proper-lockfile',
		crashBehavior: 'atomic with temp cleanup in finally',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'synonym-map.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'rebuildable from knowledge',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Bounded LRU map (500 pairs) with bounded reads and atomic locked writes (src/services/synonym-map.ts:38-40,288-290).' },
	},
	{
		id: 'recommendation-ledger',
		category: 6,
		pathGrammar: '<knowledgeStore>/learning/recommendation-ledger.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/recommendation-ledger.ts'],
		writerCitations: ['src/services/recommendation-ledger.ts:623 recordEmittedRecommendations — transactFile locked RMW, atomic persist, fail-open'],
		readerCitations: ['src/services/recommendation-ledger.ts:523 checkRecommendations / :383 readLedgerStrict — full-file'],
		schemaVersion: 'ledger schema (dedup fingerprints)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'MAX_RECOMMENDATION_LEDGER_ENTRIES 500 FIFO; MAX_ENTRY_BYTES 4096; ceiling ≈2 MiB (:131,140)', scope: 'global', citation: 'src/services/recommendation-ledger.ts:131,140' },
		readBound: { pattern: 'full-file', bound: '≤500 entries × 4 KiB', sync: true, citation: 'src/services/recommendation-ledger.ts:131-140' },
		lockModel: 'learning/ directory lock (disjoint from .swarm root)',
		crashBehavior: 'atomic; fail-open degrades to emitting all candidates',
		closePolicy: 'untouched (bounded)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'link-aware location',
		healthSignal: 'degraded flag',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Hard FIFO (500 × 4 KiB) with locked atomic persistence (src/services/recommendation-ledger.ts:131,140).' },
	},
	{
		id: 'link-pointers',
		category: 6,
		pathGrammar: '.swarm/link.json + .swarm/memory-link.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/knowledge-link.ts', 'src/memory/memory-link.ts', 'src/commands/link.ts', 'src/commands/memory-link.ts'],
		writerCitations: ['knowledge-link.ts writeLinkPointer / memory-link.ts:139 writeMemoryLinkPointer — atomic pointer writes; :151 removeMemoryLinkPointer rmSync'],
		readerCitations: ['memory-link.ts:94 readMemoryLinkPointer — full-file pointer read with cross-process revalidation cache (:179-187)'],
		schemaVersion: 'pointer schema',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Single pointer files routing the knowledge/memory stores to operator-chosen external roots — a pointer must be readable before any store, including swarm.db, can even be located; explicit link/unlink commands are the lifecycle.',
			reviewedIssue: 2036,
		},
		writeLimits: { bound: 'single pointer files', scope: 'global', citation: 'src/memory/memory-link.ts:138-159' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: true, citation: 'src/memory/memory-link.ts:93-135' },
		lockModel: 'none (atomic writes + stat-based revalidation)',
		crashBehavior: 'atomic; fail-open reads',
		closePolicy: 'untouched (cross-session link state)',
		closeArrayMembership: {
			'link.json': 'neither',
			'memory-link.json': 'neither',
		},
		resetPolicy: 'explicit unlink commands',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single atomic pointer files with explicit link/unlink lifecycle (src/memory/memory-link.ts:138-159).' },
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 7 — SQLite, memory stores, caches, repo graph
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'project-db',
		category: 7,
		pathGrammar: '.swarm/swarm.db (+ transient -wal/-shm sidecars)',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/db/project-db.ts',
			'src/db/coordination-store.ts',
			'src/db/qa-gate-profile.ts',
			'src/db/qa-gate-session-override.ts',
			'src/db/task-checkpoint-receipt.ts',
			'src/db/group-commit-writer.ts',
			'src/db/legacy-import.ts',
			'src/db/health.ts',
			'src/commands/archive-sqlite.ts',
			'src/db/closed-session-state.ts',
		],
		writerCitations: [
			'src/db/project-db.ts getProjectDb — canonical-identity cache key, WAL + synchronous NORMAL default + busy_timeout 5000 + foreign_keys; versioned migrations v1-v40 with failed-migration recovery (migration_failures + marker fallback); closeProjectDb runs a best-effort TRUNCATE→PASSIVE WAL checkpoint',
			'src/db/coordination-store.ts transitionCoordinationState — FULL-durability event+state CAS, events capped at 2,048/stream and pruned toward 100,000 globally, idempotency fences capped at 8,192/stream and 400,000 globally, leases, and one-time imports (#2481)',
			'src/db/group-commit-writer.ts — queue → one BEGIN IMMEDIATE txn per flush with per-batch durability escalation (#2480)',
			'src/db/legacy-import.ts — one-txn idempotent legacy .jsonl/.json import + .imported cold-archive rename (#2480)',
			'src/commands/archive-sqlite.ts — WAL-consistent archive participant (#2030)',
			'src/db/closed-session-state.ts clearArchivedSessionState — one FULL transaction that deletes the closed session state, only rows that the archived copy also has, from a database that close keeps for the background delegations (#4204)',
		],
		readerCitations: ['qa-gate profile/session-override/constraint/checkpoint-receipt/insight-candidate/phase-report consumers — indexed SQL via the canonical cached handle'],
		schemaVersion: 'schema_migrations versioned (40; independently exercised by scripts/repro-2487-parity-entry.ts)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		writeLimits: { bound: 'bounded stores per DURABILITY_CLASSES; coordination events retain ≤2,048/stream and prune toward 100,000 globally; idempotency fences retain ≤8,192/stream and ≤400,000 globally; DB archived (WAL-consistent, #2030) + cleaned at close', scope: 'session-scoped', citation: 'src/db/coordination-store.ts; src/db/durability.ts; close.ts (swarm.db; -shm/-wal deliberately survive)' },
		readBound: { pattern: 'indexed', bound: 'SQL queries', sync: true, citation: 'src/db/project-db.ts' },
		lockModel: 'SQLite WAL + busy_timeout; ONE cached connection per canonical project identity (#2480: case/symlink variants share the handle)',
		crashBehavior: 'WAL auto-recovery on open; failed migrations recorded and retried',
		closePolicy: 'archived+cleaned — closeProjectDb checkpoints and releases Windows locks first; when it is kept for the background delegations (#4204) it stays without the plan-ledger, session, turbo, scope, workflow, QA, receipt and phase-report rows that the archived copy also has (src/commands/close/db-helpers.ts clearKeptDatabase), but all of them stay if another session changed the plan after the archive; when it cannot be removed for another reason it stays unchanged',
		closeArrayMembership: {
			'swarm.db': 'archive+clean',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'forward migrations only; legacy store files imported by src/db/legacy-import.ts',
		healthSignal: 'diagnose swarm-db quick_check (#2480)',
		owner: '#2030 (merged)',
		disposition: { kind: 'not-a-defect', proof: 'WAL-mode DB with versioned migrations, per-table durability classes, canonical connection identity, and the #2030 WAL-consistent close archive+clean lifecycle (src/db/project-db.ts, src/db/durability.ts; close.ts).' },
	},
	{
		id: 'repo-memory-index',
		category: 7,
		pathGrammar: '.swarm/repo-memory.sqlite (+ transient -wal/-shm sidecars)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/tools/repo-graph/indexed-storage.ts'],
		writerCitations: [
			'src/tools/repo-graph/indexed-storage.ts:586 syncIndexFromGraph — full-replace transaction: DELETE FROM edges/files/graph_meta then re-INSERT every node/edge',
			'src/tools/repo-graph/storage.ts:709 syncIndexFromGraph — invoked from saveGraph only when the indexed-mode save lock was acquired, inside the lock span',
		],
		readerCitations: [
			'src/tools/repo-graph/indexed-storage.ts:952 queryNodeByFile — indexed single-row SELECT by path/module_name (resolveTargetRow), sync',
			'src/tools/repo-graph/indexed-storage.ts:1000 loadSubgraphForFiles — bounded-neighbourhood closure via idx_edges_source/idx_edges_target, sync',
		],
		schemaVersion: 'schema_migrations versioned (6, indexed-storage.ts:91-136)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'full replace per save, not append-only (indexed-storage.ts:560-627 DELETE-then-reinsert); row count equals the live graph node/edge count, itself bounded by `repo_graph.max_files` (default 10,000, max 100,000 — src/config/schema.ts:1321)',
			scope: 'global',
			citation: 'src/tools/repo-graph/indexed-storage.ts:560-627; src/config/schema.ts:1321',
		},
		readBound: {
			pattern: 'indexed',
			bound: 'primary-key / indexed-column lookups (idx_files_module_name, idx_edges_source, idx_edges_target) over a bounded neighbourhood closure, never a full scan',
			sync: true,
			citation: 'src/tools/repo-graph/indexed-storage.ts:775-794 (resolveTargetRow), :796-818 (distinctSourcesOf/distinctTargetsOf)',
		},
		lockModel:
			'writes serialized by tryAcquireLock/_release on .swarm/locks/ (src/parallel/file-locks.ts), acquired in saveGraph (src/tools/repo-graph/storage.ts:504, released :670; helpers defined at acquireGraphSaveLock storage.ts:377-399, releaseGraphSaveLock :412-419) spanning rename -> stamp -> sync; plus SQLite WAL + busy_timeout=5000 (indexed-storage.ts:347)',
		crashBehavior:
			'a crash between the JSON rename and the index sync leaves the persisted stamp mismatched against a live stat of repo-graph.json; every reader falls back to the JSON path (openFreshIndex freshness check, indexed-storage.ts:685-745) and the next successful saveGraph repairs the index in one transaction — nothing is lost because repo-graph.json stays authoritative (indexed-storage.ts:4-19)',
		closePolicy:
			'archived+cleaned — same treatment as swarm.db: archived via archiveSqliteSnapshot (VACUUM INTO, src/commands/close/archive-stage.ts:255-313), with closeRepoMemory releasing the cached connection first to avoid Windows EBUSY on unlink (src/commands/close/clean-stage.ts:121-133); -wal/-shm sidecars deliberately neither archived nor cleaned (transient, recreated on next open — src/commands/close/constants.ts:55-64; src/commands/close/constants.ts:180-186)',
		closeArrayMembership: {
			'repo-memory.sqlite': 'archive+clean',
		},
		resetPolicy:
			'not reset — grep confirms neither src/commands/reset.ts nor src/commands/reset-session.ts reference repo-memory.sqlite, REPO_MEMORY_FILENAME, repo-graph.json, or repo_graph; the index is left on disk and self-heals via the stamp-mismatch fallback above',
		legacyCompatibility: 'forward migrations only; a store with a newer schema than this build resets itself (openForWrite, indexed-storage.ts:399-441)',
		healthSignal: 'n/a',
		owner: '#1534',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'a derived, wholesale-rebuilt accelerator over repo-graph.json: every write is a full DELETE+reinsert bounded by the same repo_graph.max_files ceiling that bounds the source graph (indexed-storage.ts:550-617; src/config/schema.ts:1321), never an unbounded append; corruption/staleness/budget-overrun/config-flip-to-json all delete it outright (indexed-storage.ts syncIndexFromGraph catch :618-624, openForRead corruption path :461-505, storage.ts:657) and the next save rebuilds it — there is no unbounded-growth or unreachable-cleanup failure mode.',
		},
	},
	{
		id: 'global-db',
		category: 7,
		pathGrammar: '<platformConfigDir>/global-rules.db',
		canonicalRoot: 'platform-config',
		writerModules: ['src/db/global-db.ts'],
		writerCitations: ['src/db/global-db.ts:91-103 getGlobalDb — WAL singleton + migrations'],
		readerCitations: ['global rules / prompt-section consumers — indexed SQL'],
		schemaVersion: 'schema_migrations versioned',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'user-authored global rules content (bounded by user input, not traffic)', scope: 'global', citation: 'src/db/global-db.ts:30-50' },
		readBound: { pattern: 'indexed', bound: 'SQL queries', sync: true, citation: 'src/db/global-db.ts:91-103' },
		lockModel: 'SQLite WAL + busy_timeout; process-wide singleton',
		crashBehavior: 'WAL auto-recovery',
		closePolicy: 'untouched (cross-project user content)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'forward migrations',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'retain-by-design', citation: 'User-authored global rules are governed content, not telemetry: retention is the user\'s own edit lifecycle; WAL + migrations provide durability.' },
	},
	{
		id: 'memory-sqlite',
		category: 7,
		pathGrammar: '.swarm/memory/memory.db (+ cohort roots)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/sqlite-provider.ts', 'src/memory/memory-family-migration.ts'],
		writerCitations: [
			'src/memory/sqlite-provider.ts:615 upsert / :696 appendOutcome / :1106 recordRecallUsage / :1221 appendRewardEvent — BEGIN IMMEDIATE + WAL (:527-534); migrations :1817-1848; legacy JSONL import :2620-2727',
			'src/memory/memory-family-migration.ts — cohort family migration',
		],
		readerCitations: ['list/listRecallUsage/listRewardEvents — indexed SQL with LIMIT; loadMemories/loadProposals — full-table ordered scans (init path)'],
		schemaVersion: '11-step migration-versioned schema (_meta)',
		stateClass: 'authoritative',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'memory.db is its own SQLite database — a separate cross-session memory store distinct from the project swarm.db by design; the reflection-service asserts the whole store ≤16 MiB fail-closed and eviction is explicit-only.',
			reviewedIssue: 2036,
		},
		writeLimits: {
			bound: 'no auto-eviction (explicit delete/compactMaintenance); reflection-service asserts total store ≤ MAX_STORE_BYTES 16 MiB (assertBoundedMemoryStore, memory/reflection-service.ts:43,335-373)',
			scope: 'global',
			citation: 'src/memory/reflection-service.ts:42-44,335-373',
		},
		readBound: { pattern: 'indexed', bound: 'SQL LIMIT queries; 16 MiB store assertion', sync: true, citation: 'src/memory/sqlite-provider.ts:1299-1373' },
		lockModel: 'BEGIN IMMEDIATE transactions + WAL busy_timeout',
		crashBehavior: 'WAL replay; checkpointCloseSnapshot truncates WAL for migration copies (:1468-1508)',
		closePolicy: 'untouched (cross-session memory; close does not archive memory/)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy JSONL auto-import on first init (LEGACY_JSONL_MIGRATION_VERSION 2)',
		healthSignal: 'reflection bounded-store assertion',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Store-size assertion ≤16 MiB (fail-closed health check) + WAL durability + explicit-only eviction (src/memory/reflection-service.ts:335-373).' },
	},
	{
		id: 'memory-jsonl-provider',
		category: 7,
		pathGrammar: '.swarm/memory/{memories,proposals,audit,reward-events,outcome-events}.jsonl (+ cohort roots)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/local-jsonl-provider.ts'],
		writerCitations: ['src/memory/local-jsonl-provider.ts:226 upsert / :313 appendOutcome / :584 applyCuratorDecision / :937 rewriteMemoryFamilyUnlocked — dir lock + torn-tail repair (:1326) + atomic rewrites (:1313-1324)'],
		readerCitations: ['initialize (:176-220) / refreshMemoriesUnlocked (:826-840) — full-file loads; listRecallUsage/listRewardEvents — full-file filtered'],
		schemaVersion: 'legacy provider (migration source for SQLite)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'content',
		writeLimits: { bound: 'outcome events ≤1000 per memory (:271-279,344-352); memory entries capped by configured maxEntries (same cap as store)', scope: 'global', citation: 'src/memory/local-jsonl-provider.ts:271-279' },
		readBound: { pattern: 'full-file', bound: 'in-memory store bounded by configured cap', sync: true, citation: 'src/memory/local-jsonl-provider.ts:176-220' },
		lockModel: 'proper-lockfile stale 10 s, retries 20 (:809-824)',
		crashBehavior: 'torn-tail repair before append; atomic rewrites',
		closePolicy: 'untouched (legacy store; migrated forward)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'importJsonl/exportJsonl interop with SQLite provider',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Legacy provider retained as migration source with outcome caps, torn-tail repair, and configured entry cap parity with the SQLite store (src/memory/local-jsonl-provider.ts:271-279,1326).' },
	},
	{
		id: 'consolidation-log',
		category: 7,
		pathGrammar: '.swarm/memory/consolidation-log.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/consolidation-log.ts'],
		writerCitations: ['src/memory/consolidation-log.ts:75 appendConsolidationLog — appendCappedJsonl with MAX_CONSOLIDATION_LOG_ENTRIES 500 FIFO (:81-84)'],
		readerCitations: ['src/memory/consolidation-log.ts:64 readConsolidationLog — TAIL-BOUNDED readTailJsonl at the same 500-entry cap (last-N CLI semantics kept)'],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_CONSOLIDATION_LOG_ENTRIES 500 FIFO enforced on every append; reader tail-bounded at the same cap',
			scope: 'global',
			citation: 'src/memory/consolidation-log.ts:51,81',
		},
		readBound: { pattern: 'tail', bound: '≤500 newest records (readTailJsonl at the MAX_CONSOLIDATION_LOG_ENTRIES cap)', sync: true, citation: 'src/memory/consolidation-log.ts:64' },
		lockModel: 'none (appendCappedJsonl append+compaction)',
		crashBehavior: 'append + crash-atomic FIFO compaction (temp+rename); malformed lines skipped by the tail reader',
		closePolicy: 'untouched',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'MAX_CONSOLIDATION_LOG_ENTRIES 500 (src/memory/consolidation-log.ts:51) is enforced on every append via appendCappedJsonl (:75,81-84) and the reader is tail-bounded at the same cap (:64-72) — the uncapped-append + full-file-reader gap behind the #2309 row is closed by the #2483 §2 cap.',
		},
	},
	{
		id: 'memory-run-logs',
		category: 7,
		pathGrammar: '.swarm/runs/{runId}/memory.jsonl + .swarm/memory/unitid-probe.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/run-log.ts', 'src/memory/injector.ts'],
		writerCitations: [
			'src/memory/run-log.ts:53 appendMemoryRunLog — appendCappedJsonl with MAX_RUN_LOG_ENTRIES 2000 FIFO per run file (:70-72)',
			'src/memory/injector.ts:520 maybeWriteUnitIdProbe — env-gated diagnostic (OPENCODE_SWARM_MEMORY_UNITID_PROBE=1); MAX_UNITID_PROBE_ENTRIES 2000 FIFO (:518,:546-548)',
		],
		readerCitations: ['consumers read JSONL directly (injector/reflection paths); each file ≤2000 entries by the write-side cap'],
		schemaVersion: 'run-log event shapes',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'per-run memory.jsonl capped at MAX_RUN_LOG_ENTRIES 2000 FIFO via appendCappedJsonl (src/memory/run-log.ts:51,70-72); unitid-probe.jsonl capped at MAX_UNITID_PROBE_ENTRIES 2000 (src/memory/injector.ts:518,546-548); runs/ dir archived+cleaned at close (src/commands/close/constants.ts:267) and age-pruned at 30 d by the retention sweep (src/retention/sweep.ts:99)',
			scope: 'global',
			citation: 'src/memory/run-log.ts:51; src/memory/injector.ts:518; src/commands/close/constants.ts:267',
		},
		readBound: { pattern: 'full-file', bound: 'per-run reads bounded transitively by the 2000-entry cap', sync: true, citation: 'src/memory/run-log.ts:53' },
		lockModel: 'none',
		crashBehavior: 'append + crash-atomic FIFO compaction (temp+rename)',
		closePolicy: 'runs/ dir archived+cleaned (ACTIVE_STATE_DIRS_TO_CLEAN src/commands/close/constants.ts:267) + 30 d sweep (src/retention/sweep.ts:99); unitid-probe is env-gated diagnostics',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Every run file is FIFO-capped at MAX_RUN_LOG_ENTRIES 2000 (src/memory/run-log.ts:51,70-72), the env-gated probe at MAX_UNITID_PROBE_ENTRIES 2000 (src/memory/injector.ts:518,546-548), and the runs/ directory now has a close lifecycle (ACTIVE_STATE_DIRS_TO_CLEAN, src/commands/close/constants.ts:267) plus the 30 d sweep family (src/retention/sweep.ts:99) — the #2309 accumulation gap is closed by #2483.',
		},
	},
	{
		id: 'reflections',
		category: 7,
		pathGrammar: '.swarm/reflections/lessons.{json,md}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/reflection-service.ts'],
		writerCitations: ['src/memory/reflection-service.ts:532 persistDigest — single atomicWriteSwarmFile under the reflection lock (:609)'],
		readerCitations: ['src/memory/reflection-service.ts:151 readReflectionDigest — bounded ≤256 KiB (MAX_INJECTION_READ_BYTES :41)'],
		schemaVersion: 'digest schema',
		stateClass: 'derived-rebuildable',
		privacyClass: 'content',
		writeLimits: { bound: 'MAX_REFLECTION_ENTRIES 2000 (:39); artifacts ≤256 KiB (:40); graph read ≤16 MiB (:42)', scope: 'global', citation: 'src/memory/reflection-service.ts:39-44' },
		readBound: { pattern: 'indexed', bound: '≤256 KiB read bound', sync: true, citation: 'src/memory/reflection-service.ts:41,154-160' },
		lockModel: 'proper-lockfile on reflections/ (stale 10 s, retries 20)',
		crashBehavior: 'atomic fsynced writes',
		closePolicy: 'untouched',
		resetPolicy: 'not reset',
		legacyCompatibility: 'regenerable digest',
		healthSignal: 'bounded-store assertion feeds health',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Entry cap 2000 + artifact byte caps + bounded reads (src/memory/reflection-service.ts:39-44).' },
	},
	{
		id: 'run-memory',
		category: 7,
		pathGrammar: '.swarm/run-memory.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/run-memory.ts'],
		writerCitations: ['src/services/run-memory.ts:100 recordOutcome — appendFile :101-104; recordTaskAttempt :176-232'],
		readerCitations: ['src/services/run-memory.ts:119 getTaskHistory / :321 getRunMemorySummary — FULL-FILE, line-parsed (summary capped 500 tokens :68)'],
		schemaVersion: 'none',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'no per-file cap; bounded by session — archived+cleaned at close (ACTIVE_STATE_TO_CLEAN src/commands/close/constants.ts:163)', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:35-38; src/commands/close/constants.ts:161-163 ("Plan-scoped per-attempt outcomes — archived first, then cleaned")' },
		readBound: { pattern: 'full-file', bound: 'session-scoped (close-cleaned)', sync: true, citation: 'src/services/run-memory.ts:114-140' },
		lockModel: 'none',
		crashBehavior: 'append; parse failures skipped',
		closePolicy: 'archived+cleaned',
		closeArrayMembership: {
			'run-memory.jsonl': 'archive+clean',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Session-scoped stream with explicit close archive+clean semantics documented in the clean list itself (src/commands/close/constants.ts:160-163).' },
	},
	{
		id: 'instruction-pairing-report',
		category: 7,
		pathGrammar: '.swarm/memory/instruction-pairing-report.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/memory/instruction-pairing.ts'],
		writerCitations: [
			'src/memory/instruction-pairing.ts runInstructionSelectionPairing — whole-file writeFileSync of the finished report (single JSON object, one file per project)',
		],
		readerCitations: [
			'operator/agent reads the report file on demand after /swarm memory evaluate --instruction-pairing; no runtime reader (write-only surface for the plugin)',
		],
		schemaVersion: 'instruction-pairing report v1 (schema_version: 1)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single file, overwritten whole on each run — bounded by the paired task corpus (deterministic default corpus or caller-supplied task set); no history accumulates', scope: 'per-trigger', citation: 'src/memory/instruction-pairing.ts runInstructionSelectionPairing — writeFileSync replaces the previous report atomically-per-call; no append path' },
		readBound: { pattern: 'write-only', bound: 'n/a (operator-facing output artifact; re-generated by re-running the command)', sync: true, citation: 'src/memory/instruction-pairing.ts report write path' },
		lockModel: 'none (single whole-file overwrite per command invocation)',
		crashBehavior: 'a failed run leaves the previous report untouched (write happens once, after all measurement completes)',
		closePolicy: 'untouched (disposable derived output; safe to delete at any time — re-generated on demand)',
		closeArrayMembership: {},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Derived-rebuildable single-file report overwritten whole per invocation (no append, no history); bounded by the caller-controlled task corpus and fully regenerable by re-running the command.' },
	},
	{
		id: 'documents-cache',
		category: 7,
		pathGrammar: '.swarm/evidence-cache/documents.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/evidence/documents.ts', 'src/evidence/documents-retention.ts', 'src/commands/archive.ts'],
		writerCitations: [
			'src/evidence/documents.ts:48 writeEvidenceDocuments — appendFile, per-record text ≤4000 chars (:9,122-136)',
			'src/evidence/documents-retention.ts:512 pruneEvidenceDocuments — two-pass prune (row index, then copy), atomic rewrite, invoked by /swarm archive + close (:8-9, src/commands/close/archive-stage.ts:507-564)',
		],
		readerCitations: ['src/evidence/documents-retention.ts:295 scanRows — STREAMED in 256 KiB reads, any file size; rows above 16 MiB dropped as corrupt (:59)'],
		schemaVersion: 'document record schema',
		stateClass: 'derived-rebuildable',
		privacyClass: 'content',
		writeLimits: { bound: 'config cache_max_bytes (512 B–50 MiB) / cache_max_records (10–100k); no-op when unset (documented contract)', scope: 'per-trigger', citation: 'src/evidence/documents-retention.ts:99-107; docs/evidence-and-telemetry.md:68-88' },
		readBound: { pattern: 'line-bounded', bound: '256 KiB reads, rows ≤16 MiB; index ≤500k rows after a trim (abort above)', sync: false, citation: 'src/evidence/documents-retention.ts:52-62,214-269,295-343' },
		lockModel: 'none during prune (append-vs-rewrite race accepted + documented :21-31)',
		crashBehavior: 'atomic rewrite with temp cleanup',
		closePolicy: 'pruned via close retention forwarding',
		resetPolicy: 'not reset',
		legacyCompatibility: 'redaction at write',
		healthSignal: 'prune counts',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Config-driven byte/record caps with streamed bounded reads and close-anchored prune; the append-vs-rewrite race is documented and accepted (documents-retention.ts:21-31).' },
	},
	{
		id: 'repo-graph',
		category: 7,
		pathGrammar: '.swarm/repo-graph.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/tools/repo-graph/storage.ts'],
		writerCitations: [
			'src/tools/repo-graph/storage.ts:480 saveGraph — atomic temp+rename with 5×100 ms Windows retry; :755 loadOrCreateGraph (COPYFILE_EXCL)',
		],
		readerCitations: [
			'src/tools/repo-graph/storage.ts:277 loadGraph / :375 loadGraphSync — FULL-FILE with validation behind a 16-workspace mtime-invalidated cache (cache.ts:13)',
			'src/memory/reflection-service.ts:386 loadBoundedGraph — ≤16 MiB',
		],
		schemaVersion: 'graph schema with workspaceRoot identity validation (:360-386)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'rebuildable from source (buildImpactMap/graph builder); archived+cleaned at close (ACTIVE_STATE_TO_CLEAN src/commands/close/constants.ts:164)', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:16-195; storage.ts:339-496' },
		readBound: { pattern: 'full-file', bound: 'cached + validated; reflection reader hard-bounded 16 MiB', sync: true, citation: 'src/memory/reflection-service.ts:42-43,375-395' },
		lockModel: 'no lockfile — atomic rename + mtime cache invalidation',
		crashBehavior: 'atomic writes; corrupt graph rejected and rebuilt',
		closePolicy: 'archived+cleaned',
		closeArrayMembership: {
			'repo-graph.json': 'archive+clean',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'workspace identity check prevents cross-root reuse',
		healthSignal: 'cache invalidation on mtime change',
		owner: 'this-gate',
		disposition: {
			kind: 'retain-by-design',
			citation: 'Rebuildable derived cache: proven rebuildable from source, read-bounded (16 MiB reflection cap + 16-workspace cache), and session-scoped (close archives+cleans repo-graph.json). Duplication/cost is an observation only — size alone authorizes no deletion (issue #2036 repo-graph clause).',
		},
	},
	{
		id: 'repo-graph-fingerprint',
		category: 7,
		pathGrammar: '.swarm/repo-graph.fingerprint.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/tools/repo-graph/freshness.ts'],
		writerCitations: ['src/tools/repo-graph/freshness.ts:520 writeFingerprint — temp+rename (:162-204)'],
		readerCitations: ['src/tools/repo-graph/freshness.ts:322 readFingerprint/probeFreshness — bounded ≤24 MiB / 100,256 entries (:43-44,322-351)'],
		schemaVersion: 'fingerprint schema',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'bounded read (24 MiB); the sidecar is archived+cleaned at close with its sibling repo-graph.json (#2483: src/commands/close/constants.ts:42; src/commands/close/constants.ts:166)', scope: 'session-scoped', citation: 'freshness.ts:43-44; src/commands/close/constants.ts:42; src/commands/close/constants.ts:166' },
		readBound: { pattern: 'indexed', bound: '≤24 MiB / ≤100,256 entries', sync: true, citation: 'src/tools/repo-graph/freshness.ts:43-44' },
		lockModel: 'none (atomic rename + probe cache TTL 30 s)',
		crashBehavior: 'atomic',
		closePolicy: 'archived+cleaned with its sibling repo-graph.json (#2483: ARCHIVE_ARTIFACTS src/commands/close/constants.ts:42, ACTIVE_STATE_TO_CLEAN src/commands/close/constants.ts:166)',
		closeArrayMembership: {
			'repo-graph.fingerprint.json': 'archive+clean',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The close orphan is closed: repo-graph.fingerprint.json is now in BOTH ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:42) and ACTIVE_STATE_TO_CLEAN (src/commands/close/constants.ts:166), riding with its sibling repo-graph.json; reads stay bounded ≤24 MiB / ≤100,256 entries (src/tools/repo-graph/freshness.ts:43-44).',
		},
	},
	{
		id: 'test-history',
		category: 7,
		pathGrammar: '.swarm/cache/test-history.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/test-impact/history-store.ts'],
		writerCitations: ['src/test-impact/history-store.ts:202 batchAppendTestRuns / :314 appendTestRun — locked read-prune-write pass; the GLOBAL caps run in the same pass on EVERY append (:70-101)'],
		readerCitations: ['src/test-impact/history-store.ts:735 getTestHistory / :757 getAllHistory — full-file, sync'],
		schemaVersion: 'run record schema (bounded fields :27-29)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_HISTORY_PER_TEST 20 FIFO per (file,test) key (:26); GLOBAL MAX_TEST_HISTORY_ENTRIES 5000 entries + MAX_TEST_HISTORY_KEYS 1000 keys enforced in the read-prune-write pass on EVERY append (:44,:52,:70-101); bounded error/stack/changed-files fields',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY GLOBAL CAP, not by the key domain: MAX_TEST_HISTORY_KEYS 1000 caps the number of distinct (file,test) keys and MAX_TEST_HISTORY_ENTRIES 5000 caps total records — both enforced in the same read-prune-write pass on EVERY append (src/test-impact/history-store.ts:52,70-101,202), evicting least-recently-active keys outright once the caps bind. This closes the #2038-class keyspace gap this row recorded under #2309.',
			citation: 'src/test-impact/history-store.ts:26-34,70-101',
		},
		readBound: { pattern: 'full-file', bound: 'full-file reads bounded transitively by the GLOBAL 5000-entry cap enforced on every append', sync: true, citation: 'src/test-impact/history-store.ts:698,735' },
		lockModel: 'mkdir-based write lock with 60 s stale recovery (:592-668)',
		crashBehavior: 'atomic temp+rename rewrite; one temp per writer; a temp orphaned by a crash is removed by a later write when it is 30 min old (residue scanner also covers)',
		closePolicy: 'untouched (cache/)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 §2 caps close the #2038-class gap this row recorded under #2309: MAX_TEST_HISTORY_ENTRIES 5000 global entries + MAX_TEST_HISTORY_KEYS 1000 global keys are enforced in the read-prune-write pass on EVERY append (src/test-impact/history-store.ts:44,52,70-101,202), so renamed/deleted-test keys are dropped once the global caps bind; the per-key FIFO 20 (:26) remains the inner bound.',
		},
	},
	{
		id: 'impact-map',
		category: 7,
		pathGrammar: '.swarm/cache/impact-map.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/test-impact/analyzer.ts'],
		writerCitations: ['src/test-impact/analyzer.ts:1109 saveImpactMap — atomic cache write (rebuildable derived cache)'],
		readerCitations: ['src/test-impact/analyzer.ts:1102 loadImpactMap — map-only API; authoritative identity validation/rebuild, with unverified skipRebuild envelope reads'],
		schemaVersion: 'impact map schema with generatedAt staleness',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'rebuildable via buildImpactMap (:449-455); size bounded by repository file population', scope: 'session-scoped', citation: 'src/test-impact/analyzer.ts:449-455' },
		readBound: { pattern: 'full-file', bound: 'rebuildable cache; stale entries rejected by mtime check', sync: true, citation: 'src/test-impact/analyzer.ts:49-65,469-515' },
		lockModel: 'none (rebuild-on-corruption)',
		crashBehavior: 'non-atomic write noted as observation — torn cache is detected by staleness/parse and rebuilt',
		closePolicy: 'untouched (cache/)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'isCacheStale',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Derived rebuildable cache with staleness detection; any torn write self-heals on rebuild (analyzer.ts:49-65,449-455).' },
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 8 — close/reset, worktree, doctor, session, warnings/automation
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'close-archive-bundles',
		category: 8,
		pathGrammar: '.swarm/archive/swarm-{timestamp}-{suffix}/',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/commands/close/archive-stage.ts'],
		writerCitations: ['src/commands/close/archive-stage.ts runArchiveStage — bundle swarm-{ts}-{suffix}; archive-first guard'],
		readerCitations: [
			'src/commands/close/orchestrator.ts:336-338 finalize idempotency — readdir + startsWith(swarm-) (filename-only)',
			'session-reflection.ts:424 — filename-only scan for reflection signals',
			'no production reader of bundle CONTENTS (verified)',
		],
		schemaVersion: 'preserves archived bytes verbatim',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'one bundle per finalize; each bundle bounded by the per-session caps of its contents; NO count/age prune across bundles',
			scope: 'per-trigger',
			citation: 'src/commands/close/archive-stage.ts:143-497 (no prune path — verified against source)',
		},
		readBound: { pattern: 'directory-scan', bound: 'filename-only scans; contents never re-read', sync: false, citation: 'src/commands/close/orchestrator.ts:336-338; session-reflection.ts:424' },
		lockModel: 'finalize.lock cross-process (src/commands/close/orchestrator.ts:727-740)',
		crashBehavior: 'archive-before-clean guard: active files unlinked only if archived (:1637-1671); archiveStageFailed prevents truthful-looking empty results',
		closePolicy: 'IS the close archive',
		resetPolicy: 'not reset; operator-managed',
		legacyCompatibility: 'WAL-consistent DB archive since #2030',
		healthSignal: 'close_archive_result telemetry + archive_valid flag',
		owner: '#2030 (merged)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Archives are the only durable copy of closed-session state after the clean stage (#2030 made them WAL-consistent and results truthful); the archive-first guard is the safety proof; reads are filename-only. No size-based deletion is authorized (issue #2036: "no cleanup authorization based on size alone"); bundle retention remains operator-owned.',
		},
	},
	{
		id: 'reset-backups',
		category: 8,
		pathGrammar: '.swarm/reset-backups/{kind}-{timestamp}/',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/commands/reset-backup.ts'],
		writerCitations: ['src/commands/reset-backup.ts:43 backupSwarmStateBeforeReset — cpSync fail-open; :155 pruneOldResetBackups'],
		readerCitations: ['restore is operator-driven (path reported to user, reset-session.ts:70)'],
		schemaVersion: 'verbatim copies',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: { bound: 'RESET_BACKUP_RETENTION 5 GLOBAL (:20, prune :125)', scope: 'global', citation: 'src/commands/reset-backup.ts:20,117-125' },
		readBound: { pattern: 'write-only', bound: 'n/a', sync: true, citation: 'no automated reader' },
		lockModel: 'none (synchronous cpSync)',
		crashBehavior: 'per-entry failures recorded as warnings, never thrown (:89-93)',
		closePolicy: 'untouched',
		resetPolicy: 'IS the reset safety mechanism (created before deletion)',
		legacyCompatibility: 'n/a',
		healthSignal: 'backup warnings',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Bounded retention (5) with automatic pruning (reset-backup.ts:20,117-125).' },
	},
	{
		id: 'worktree-status-owners',
		category: 8,
		pathGrammar:
			'.swarm/worktree-merge-status.json + .swarm/worktree-provisioning-owners/{sha256}.json + .swarm/worktree-provisioning-lifecycle.json + .swarm/worktree-merge-recovery-v2.json + .swarm/worktree-merge-recovery-v2-journal.json + .swarm/worktree-recovery-claims/{sha256}.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/hooks/delegation-gate/worktree-merge-status.ts',
			'src/hooks/delegation-gate/worktree-provisioning-owner.ts',
			'src/hooks/delegation-gate/worktree-recovery-authority.ts',
		],
		writerCitations: [
			'src/hooks/delegation-gate/worktree-merge-status.ts:281 recordWorktreeMergeFailure / :295 clearWorktreeMergeStatus — in-memory authority + atomic durable save (:103-147; vanished-root guard skips the write rather than recreating the lane root, #3448)',
			'src/hooks/delegation-gate/worktree-provisioning-owner.ts recordWorktreeProvisioningOwner/removeWorktreeProvisioningOwner — atomic per-owner files plus bounded lifecycle journal',
			'src/hooks/delegation-gate/worktree-recovery-authority.ts publish/claim/renew/release/finalize/replay — atomic authority, journal, and credential writes under one cross-process lock',
		],
		readerCitations: [
			'worktree-merge-status.ts:188 scanWorktreeMergeFailuresForRecovery — bounded 2 MiB / 512 entries (:59-60)',
			'worktree-provisioning-owner.ts scanWorktreeProvisioningOwnersForRecovery/scanWorktreeProvisioningLifecycleJournalForRecovery — ≤512 files / 16 KiB per file plus ≤256 KiB / 512-entry journal, fail-closed uncertain',
			'worktree-recovery-authority.ts bounded store/journal/credential readers and recovery scans — ≤2 MiB / 512 authority or journal entries and ≤16 KiB per credential',
		],
		schemaVersion: 'typed merge records; provisioning owners v1-v3/journal v1; recovery authority store v2/journal+credential v1',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Cross-session worktree recovery authority with hard byte/entry/file caps on every store and fail-closed recovery scans; recovery must not depend on a project DB that the orphaned worktree\'s session may never open again.',
			reviewedIssue: 2036,
		},
		writeLimits: {
			bound:
				'merge-status ≤2 MiB / ≤512 entries; owners ≤512 files / ≤16 KiB each; provisioning journal ≤256 KiB / 512 entries; recovery authority store+journal ≤2 MiB / 512 entries each; credentials ≤512 files / ≤16 KiB each',
			scope: 'global',
			citation:
				'worktree-merge-status.ts bounds; worktree-provisioning-owner.ts MAX_* constants; worktree-recovery-authority.ts MAX_* constants',
		},
		readBound: { pattern: 'directory-scan', bound: 'hard scan caps above', sync: true, citation: 'scan functions cited' },
		lockModel:
			'merge-status retains its legacy in-memory/atomic model; provisioning mutations hold the shared lifecycle lock at callers; all recovery-authority mutations use one stale-bounded cross-process lock',
		crashBehavior:
			'strict recovery scans fail closed; claim/provisioning journals replay bounded interrupted transitions; terminal recovery state repairs the store-write/journal-append crash window',
		closePolicy: 'untouched (cross-session recovery state)',
		closeArrayMembership: {
			'worktree-merge-status.json': 'neither',
			// Verified absent from both close.ts arrays (grep: no occurrence of
			// any of these three filenames in src/commands/close.ts), which is
			// what this row's `closePolicy: 'untouched'` already asserts.
			'worktree-provisioning-lifecycle.json': 'neither',
			'worktree-merge-recovery-v2.json': 'neither',
			'worktree-merge-recovery-v2-journal.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'recovery scan results',
		owner: 'this-gate',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Hard byte/entry/file caps on every store, bounded journals, exact teardown, and fail-closed recovery scans prevent unbounded retention or unsafe omission.',
		},
	},
	{
		id: 'landed-lane-state',
		category: 8,
		pathGrammar: '.swarm/landed-lane-state/{sha256}/{manifest.json, state, state-2..state-20}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/worktree/core.ts'],
		writerCitations: ['src/worktree/core.ts preserveLandedSwarmState — moves (or, across devices, copies and verifies) a landed lane .swarm into its identity slot; pruneLandedStateSlots'],
		readerCitations: ['operator recovery only (docs/coder-settlement-recovery.md); no plugin reader of the preserved state'],
		schemaVersion: 'manifest schema 1',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'LANDED_STATE_SLOT_RETENTION 20 newest slots by mtime, pruned after each preservation, never the one just written; at most 20 state directories per slot',
			scope: 'global',
			citation: 'src/worktree/core.ts pruneLandedStateSlots',
		},
		readBound: { pattern: 'directory-scan', bound: 'one listing of the slot directory per preservation; manifest ≤4 KiB', sync: true, citation: 'src/worktree/core.ts matchesLandedStateManifest' },
		lockModel: 'settlement artifact lifecycle lock held by removeLandedWorktree',
		crashBehavior: 'manifest published by temp+rename; a missing or truncated manifest is rewritten; an existing state directory is never overwritten',
		closePolicy: 'untouched — preserved lane state survives close',
		resetPolicy: 'not named by reset',
		legacyCompatibility: 'none — introduced by issue #4239',
		healthSignal: 'retention failure is logged; preservation failure surfaces as LANDED_WORKTREE_REMOVAL_REFUSED',
		owner: 'this-gate',
		disposition: { kind: 'retain-by-design', citation: 'Issue #4239: lane state must survive landed-lane removal; bounded to the newest 20 slots.' },
	},
	{
		id: 'landed-cleanup-siblings',
		category: 8,
		pathGrammar: '<worktree base>/{sessionId}/.swarm-landed-{stage,cleanup,files}-{uuid}/',
		canonicalRoot: 'worktree',
		writerModules: ['src/worktree/core.ts'],
		writerCitations: ['src/worktree/core.ts removeLandedWorktreeDirectorySafely and removeLandedTreeByCheckedUnlinks — removed on success, retained only when cleanup fails'],
		readerCitations: ['operator recovery only; skipped by src/hooks/init-orphan-recovery.ts enumeration'],
		schemaVersion: 'n/a',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'LANDED_CLEANUP_SIBLING_LIMIT 20 retained siblings per session directory; further landed cleanup refuses instead of deleting preserved work',
			scope: 'session-scoped',
			citation: 'src/worktree/core.ts removeLandedWorktreeDirectorySafely',
		},
		readBound: { pattern: 'directory-scan', bound: 'one listing of the session directory per landed cleanup', sync: true, citation: 'src/worktree/core.ts removeLandedWorktreeDirectorySafely' },
		lockModel: 'settlement artifact lifecycle lock held by removeLandedWorktree',
		crashBehavior: 'a crash leaves the sibling in place for operator recovery',
		closePolicy: 'untouched',
		resetPolicy: 'operator-managed; orphan recovery skips them',
		legacyCompatibility: 'none — introduced by issue #4239',
		healthSignal: 'the refusal message names the retained path',
		owner: 'this-gate',
		disposition: { kind: 'retain-by-design', citation: 'Issue #4239: these hold lane work that could not be verified as disposable; admission is capped rather than reaped.' },
	},
	{
		id: 'worktree-lane-profiles',
		category: 8,
		pathGrammar: '<worktree>/.swarm/lanes/{laneIndex}.env',
		canonicalRoot: 'worktree',
		writerModules: ['src/worktree/core.ts'],
		writerCitations: ['src/worktree/core.ts:230 writeLaneProfileToDiskReal (fs.promises.writeFile :259); :275 removeLaneProfileFromDiskReal'],
		readerCitations: ['consumed by child processes (no plugin reader)'],
		schemaVersion: 'env key=value',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'one bounded env file per lane per worktree; removed at lane teardown (:275)',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY CONCURRENCY PLUS TEARDOWN — but NOT by the constant one would reach for: MAX_LANES=8 (src/tools/dispatch-lanes.ts:144) governs the unrelated dispatch_lanes fan-out tool and is not on this path (it is used only in that file). allocateStandardLaneIndex is monotonic per session with no clamp and no recycling (src/hooks/delegation-gate/worktree-isolation.ts:202), so the set of index VALUES ever issued grows with dispatch count — that is not the bound. The bound is that each {laneIndex}.env lives INSIDE its own worktree (src/worktree/core.ts:252-256, provisioned per session/task at :743-747): concurrently live worktrees sit under MAX_TRACKED_STANDARD_WORKTREE_CALLS=256 above a max_concurrent_tasks ceiling clamped to <=64 (src/hooks/delegation-gate/worktree-isolation.ts:208-215), each file is unlinked at lane teardown (src/worktree/core.ts:273-293), and re-dispatching the same taskId removes the prior worktree wholesale before recreating it (src/worktree/core.ts:959-981). Crash-orphaned worktrees are swept by a global reaper, runInitOrphanRecovery (src/hooks/init-orphan-recovery.ts:383, wired at src/index.ts:1946-1952). CAVEAT: that sweep runs only after plugin init, is time-bounded and non-fatal, and enumerates the default .swarm-worktrees base plus the worktree_dir overrides that are configured at that time (resolveWorktreeEnumerationBases, src/hooks/init-orphan-recovery.ts:223-245); a worktree under a worktree_dir that is no longer configured is not enumerated.',
			citation: 'src/worktree/core.ts:182-238',
		},
		readBound: { pattern: 'write-only', bound: 'n/a', sync: false, citation: 'no plugin reader' },
		lockModel: 'none',
		crashBehavior: 'write failures swallowed at provisioning (:1100-1110)',
		closePolicy: 'worktree-scoped — removed with the worktree',
		resetPolicy: 'reset-session removes worktrees',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Worktree-scoped lane profile removed at teardown (worktree/core.ts:274).' },
	},
	{
		id: 'config-doctor-artifacts',
		category: 8,
		pathGrammar: '.swarm/config-doctor.json + .swarm/config-backup-{timestamp}.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/config-doctor.ts'],
		writerCitations: ['src/services/config-doctor.ts:2253 writeDoctorArtifact (rewritten per run, atomic :673); :737 writeBackupArtifact (pre-fix backups)'],
		readerCitations: ['src/services/config-doctor.ts:2194 readDoctorArtifact — fail-open; commands/doctor.ts:230 "Last run" trailer'],
		schemaVersion: 'doctor result schema',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten artifact + timestamped backups deleted by close (src/commands/close/clean-stage.ts:196-221)', scope: 'global', citation: 'src/commands/close/clean-stage.ts:196-221' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: true, citation: 'src/services/config-doctor.ts:2194-2248' },
		lockModel: 'atomic writes with Windows retry',
		crashBehavior: 'fail-open write/read',
		closePolicy: 'doctor artifact untouched; config backups cleaned at close',
		closeArrayMembership: {
			'config-doctor.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy numeric-hash restore support (:811-821)',
		healthSignal: 'doctor checks themselves',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Rewritten-per-run artifact; backups batch-deleted at close (config-doctor.ts:737; src/commands/close/clean-stage.ts:196-221).' },
	},
	{
		id: 'session-state-snapshot',
		category: 8,
		pathGrammar: '.swarm/session/{state.json, budget-state.json, session-start.jsonl, state.json.quarantine}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/session/snapshot-writer.ts', 'src/session/snapshot-store.ts', 'src/session/session-start-store.ts', 'src/services/context-budget-service.ts'],
		writerCitations: [
			'src/session/snapshot-writer.ts:628 writeSnapshot — per-key SQLite snapshot authority via snapshot-store with serialized post-commit projection',
			'src/session/snapshot-store.ts writeSnapshotRows — FULL transaction with per-session tombstones and cross-process-safe disjoint updates',
			'src/session/session-start-store.ts:19 recordSessionStart — append flag a, fail-open',
			'src/services/context-budget-service.ts:218 writeBudgetState — bunWrite + cache invalidation',
		],
		readerCitations: ['src/session/snapshot-reader.ts:320 readSnapshot — full-file, version-validated (1-3), incompatible quarantined (:334-347); session-start-store.ts:34 readEarliestSessionStart — full-file min-scan'],
		schemaVersion: 'snapshot versions 1-3 (others quarantined)',
		stateClass: 'authoritative',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'Per-session snapshot authority (versions 1-3, incompatible quarantined) under the close/reset-cleaned session/ tree; the snapshot must load before any DB-backed service warms up.',
			reviewedIssue: 2036,
		},
		writeLimits: { bound: 'single snapshot per session; session/ dir archived+cleaned at close; session-start.jsonl appends bounded by session length', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:257; reset-session.ts:93-135' },
		readBound: { pattern: 'full-file', bound: 'session-scoped files', sync: false, citation: 'src/session/snapshot-reader.ts:320-347' },
		lockModel: 'SQLite BEGIN IMMEDIATE across processes plus in-flight projection serialization',
		crashBehavior: 'SQLite WAL recovery; strict one-time legacy import fails closed; projection/archive repair is replayable',
		closePolicy: 'cleaned — session/ dir lifecycle',
		resetPolicy: 'reset-session deletes session/ contents (state.json explicitly :91-94)',
		legacyCompatibility: 'snapshot version migration 1→3',
		issue2487Legacy: { path: '.swarm/session/state.json', sourceFile: 'src/session/snapshot-store.ts', tokens: ['SNAPSHOT_PROJECTION_SOURCE', 'importSnapshotRowsOnce', 'session/state.json'], readers: ['src/session/snapshot-reader.ts:readSnapshot'], writers: ['src/session/snapshot-store.ts:importSnapshotRowsOnce'] },
		healthSignal: 'quarantine presence',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Session-scoped snapshot family under the close/reset-cleaned session/ directory with version-quarantine safety (src/commands/close/constants.ts:257; snapshot-reader.ts:334-347).' },
	},
	{
		id: 'full-auto-state',
		category: 8,
		pathGrammar: '.swarm/full-auto-state.json (+ .bak, .lock)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/full-auto/state.ts'],
		writerCitations: [
			'src/full-auto/state.ts:writePersisted — atomic tmp/fsync/rename with .bak recovery',
			'src/full-auto/state.ts:saveFullAutoRunState, startFullAutoRun, pauseFullAutoRun, disarmFullAutoRun, terminateFullAutoRun, incrementFullAutoCounter, incrementOversightFailureCounter, resetOversightFailureCounter, recordFullAutoDenial, resetFullAutoDenials, nextFullAutoOversightSequence, recordFullAutoOversight, recordFullAutoEscalation, recordFullAutoRecoveryProbe — all route their read-modify-write callbacks through withStateLock',
		],
		readerCitations: [
			'src/full-auto/state.ts:readPersisted — full-file mtime-cached parser with .bak recovery and unreadable fail-closed marker',
			'src/full-auto/state.ts:loadFullAutoRunState, isFullAutoRunActive — session readers',
			'src/full-auto/state.ts:maxPersistedOversightEvidenceSequence — allocation-time catch-up readdir over .swarm/evidence/<numeric-phase> full-auto-N.json names (bounded by phase count; PR #3024 review F3)',
		],
		schemaVersion: 'state schema with unreadable fail-closed marker',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Cross-session automation state is a direct JSON projection guarded by proper-lockfile lockSync with realpath:false and caller-owned bounded ELOCKED backoff; acquisition/configuration/storage failures are typed non-successes with no unlocked fallback, while .bak recovery and denialHistory ≤100 keep the single-file rewrite bounded.',
			reviewedIssue: 2575,
		},
		writeLimits: { bound: 'single rewritten state; denialHistory capped 100; bounded by run lifecycle', scope: 'global', citation: 'src/full-auto/state.ts:124,621-695' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: true, citation: 'src/full-auto/state.ts:494-598' },
		lockModel: 'proper-lockfile lockSync(realpath:false, stale 5 s) with caller-owned bounded ELOCKED backoff [25,50,75,100] ms; no unlocked fallback',
		crashBehavior: '.bak recovery on corrupt canonical; stateUnreadable fail-closed permission hook; lock acquisition/release failures are typed and never run the callback',
		closePolicy: 'untouched (cross-session automation state)',
		closeArrayMembership: {
			'full-auto-state.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'fail-closed marker',
		owner: '#2575',
		disposition: { kind: 'not-a-defect', proof: 'Focused state-locking tests cover single-process creation, two independent workers retaining both updates, held-lock bounded contention, and configuration/storage taxonomy; production lockSync has no positive retries or proceeding-unlocked fallback.' },
	},
	{
		id: 'restart-reconciliation',
		category: 8,
		pathGrammar: '.swarm/session/restart-reconciliation.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/session/restart-reconciliation.ts'],
		writerCitations: [
			'src/session/restart-reconciliation.ts recordInterruptedExecution — bunWrite atomic temp+rename rewrite of the whole bounded list, called only from the rehydrateState populate loop (#2668)',
		],
		readerCitations: [
			'src/session/restart-reconciliation.ts readRestartReconciliation — full-file fail-closed parser (absent/corrupt/partial reads as empty; schema-validated entries only)',
			'operator inspection — documented read-only surface in docs/restart-reconciliation.md (restart/inspect runbook)',
		],
		schemaVersion: 'version 1 (foreign/invalid entries skipped)',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Owner-named restart reconciliation (#2668): a bounded operator-visible record of executions interrupted by a process boundary. The whole bounded list is atomically rewritten per append (50-entry FIFO, deduped by sessionId+taskId), so there is no unbounded stream and no torn-read surface; the file is fail-open on write and fail-closed on read.',
			reviewedIssue: 2668,
		},
		writeLimits: { bound: '≤50 entries, FIFO overflow drops the oldest; deduped by (sessionId, taskId) so repeated restarts refresh rather than append', scope: 'global', citation: 'src/session/restart-reconciliation.ts MAX_RESTART_RECONCILIATION_ENTRIES; recordInterruptedExecution' },
		readBound: { pattern: 'full-file', bound: 'single bounded JSON list (≤50 entries)', sync: true, citation: 'src/session/restart-reconciliation.ts readRestartReconciliation' },
		lockModel: 'no lock — single atomic temp+rename rewrite per append; last-writer-wins is safe because every rehydrate re-derives the same owner-named entries and dedupe collapses repeats',
		crashBehavior: 'atomic rename leaves either the previous or the new complete list; corrupt/partial bytes read as empty and the next append heals the file',
		closePolicy: 'cleaned — session/ dir lifecycle (lives under .swarm/session/)',
		closeArrayMembership: {
			'restart-reconciliation.json': 'neither',
		},
		resetPolicy: 'reset-session deletes session/ contents',
		legacyCompatibility: 'n/a (introduced by #2668)',
		healthSignal: 'entries present after an unplanned restart',
		owner: '#2668',
		disposition: { kind: 'not-a-defect', proof: 'Bounded by construction (50-entry FIFO, dedupe) with atomic writes and fail-open/fail-closed error paths pinned by tests/unit/session/restart-policy-reconciliation.test.ts (cap, dedupe, corrupt-read, fail-open-write).' },
	},
	{
		id: 'write-approval-ledger',
		category: 8,
		pathGrammar: '.swarm/authority/write-approvals.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/security/write-authority.ts'],
		writerCitations: [
			'src/security/write-authority.ts issueWriteApprovalFact / consumeWriteApprovalFact — transactFile serializes the read-modify-write cycle; ledgerWrite atomically rewrites the bounded tail',
		],
		readerCitations: [
			'src/security/write-authority.ts ledgerRead — full-file parse followed by a MAX_LEDGER_ENTRIES tail bound; writer keeps the durable file at the same bound',
		],
		schemaVersion: 'v1 issued/consumed discriminated JSONL entries',
		stateClass: 'authoritative',
		privacyClass: 'metadata',
		directFileExemption: {
			reason: 'Short-TTL one-shot write approval facts must be answerable by the security preflight with no DB dependency; the ledger is atomically rewritten under transactFile and hard-capped at MAX_LEDGER_ENTRIES 512.',
			reviewedIssue: 1824,
		},
		writeLimits: {
			bound: 'single rewritten ledger capped at MAX_LEDGER_ENTRIES=512',
			scope: 'global',
			citation: 'src/security/write-authority.ts MAX_LEDGER_ENTRIES, ledgerWrite',
		},
		readBound: {
			pattern: 'full-file',
			bound: 'at most 512 bounded-schema JSONL entries by write-side enforcement',
			sync: true,
			citation: 'src/security/write-authority.ts ledgerRead/ledgerWrite',
		},
		lockModel: 'transactFile per-path cross-process lock with atomic replacement',
		crashBehavior: 'atomic rewrite; malformed JSONL fails closed and issues no authority',
		closePolicy: 'untouched (cross-session, short-TTL approval authority; bounded compaction is retention)',
		resetPolicy: 'not reset; expired facts are ineligible and bounded tail compaction removes old entries',
		legacyCompatibility: 'absent ledger is an empty authority set',
		healthSignal: 'approval issue/consume result; malformed ledger surfaces a hard error',
		owner: '#1824',
		disposition: {
			kind: 'not-a-defect',
			proof: 'The authoritative ledger is atomically rewritten under transactFile, capped to 512 entries, and every grant expires and is one-shot (src/security/write-authority.ts).',
		},
	},
	{
		id: 'version-check-cache',
		category: 8,
		pathGrammar: '<XDG_CACHE_HOME>/opencode-swarm/version-check.json',
		canonicalRoot: 'xdg-cache',
		writerModules: ['src/services/version-check.ts'],
		writerCitations: ['src/services/version-check.ts:86 writeVersionCache — 24 h throttle (:23), fail-open'],
		readerCitations: ['src/services/version-check.ts:71 readVersionCache — fail-open; diagnose-service.ts:939 Version health'],
		schemaVersion: 'cache schema',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten cache; 24 h interval; HTTP response ≤256 KiB (:35)', scope: 'global', citation: 'src/services/version-check.ts:23,35' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: true, citation: 'src/services/version-check.ts:71-84' },
		lockModel: 'none (non-fatal races)',
		crashBehavior: 'fail-open both directions',
		closePolicy: 'outside project .swarm — unaffected',
		resetPolicy: 'n/a',
		legacyCompatibility: 'n/a',
		healthSignal: 'diagnose Version check',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single throttled cache file outside project state (version-check.ts:23,35,86).' },
	},
	{
		id: 'unacknowledged-criticals',
		category: 8,
		pathGrammar: '.swarm/unacknowledged-criticals.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/delegate-ack-collector.ts'],
		writerCitations: ['src/hooks/delegate-ack-collector.ts:124 appendUnacknowledgedCritical — appendCappedJsonl with MAX_UNACKNOWLEDGED_CRITICALS 500 FIFO (:134-146)'],
		readerCitations: ['write-only in production (escalator reads knowledge events, not this file — verified)'],
		schemaVersion: 'none',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'MAX_UNACKNOWLEDGED_CRITICALS 500 FIFO enforced on every append (appendCappedJsonl, crash-atomic compaction)',
			scope: 'global',
			citation: 'src/hooks/delegate-ack-collector.ts:112,130',
		},
		readBound: { pattern: 'write-only', bound: 'n/a', sync: false, citation: 'no production reader (verified)' },
		lockModel: 'none',
		crashBehavior: 'append + crash-atomic FIFO compaction (temp+rename); failures swallowed',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'unacknowledged-criticals.jsonl': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'MAX_UNACKNOWLEDGED_CRITICALS 500 (src/hooks/delegate-ack-collector.ts:112) is enforced on every append via appendCappedJsonl\'s crash-atomic FIFO compaction (:120,130-133) — the uncapped-audit gap behind the #2309 row is closed by the #2483 §2 cap.',
		},
	},
	{
		id: 'curation-proposals',
		category: 8,
		pathGrammar: '<knowledgeStore>/curation-proposals.jsonl (default .swarm/)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/knowledge/curation-policy.ts'],
		writerCitations: ['src/knowledge/curation-policy.ts:148 persistProposal — fire-and-forget appendCappedJsonl into the resolved knowledge store dir, MAX_CURATION_PROPOSALS 200 FIFO (:157-160)'],
		readerCitations: [
			'src/services/knowledge-diagnostics.ts:687 countPendingProposals — TAIL-BOUNDED readTailJsonl read of pending-status records (:699-705), async; reached via checkKnowledgeHealth (:658) from diagnose/knowledge-recall (PRR-008)',
		],
		schemaVersion: 'CurationProposal schema (status: pending is the only written value)',
		stateClass: 'operational',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'MAX_CURATION_PROPOSALS 200 FIFO enforced on every append; the diagnostics reader is tail-bounded at the same cap',
			scope: 'global',
			citation: 'src/knowledge/curation-policy.ts:120,157; src/services/knowledge-diagnostics.ts:699',
		},
		readBound: { pattern: 'tail', bound: '≤200 newest records (readTailJsonl at the MAX_CURATION_PROPOSALS cap)', sync: false, citation: 'src/services/knowledge-diagnostics.ts:687' },
		lockModel: 'none',
		crashBehavior: 'best-effort capped append + crash-atomic FIFO compaction; never blocks curation',
		closePolicy: 'untouched',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'pending-proposal count (knowledge health)',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'MAX_CURATION_PROPOSALS 200 (src/knowledge/curation-policy.ts:120) is enforced on every append (:148,157-160) and the countPendingProposals diagnostics reader is tail-bounded via readTailJsonl (src/services/knowledge-diagnostics.ts:687,699) — the uncapped-append + unbounded-reader gap behind the #2309 row is closed by the #2483 §2 cap.',
		},
	},
	{
		id: 'context-snapshot',
		category: 8,
		pathGrammar: '.swarm/context-snapshot.md',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/compaction-service.ts'],
		writerCitations: ['src/services/compaction-service.ts:99 appendSnapshot — appendCappedJsonl with MAX_CONTEXT_SNAPSHOT_BYTES 65536 whole-record-floor compaction (:117-125)'],
		readerCitations: ['none in production (on-demand inspection only — verified)'],
		schemaVersion: 'markdown entries',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: {
			bound: 'MAX_CONTEXT_SNAPSHOT_BYTES 65536 (64 KiB) whole-record-floor compaction on every append — the newest whole records that fit are kept and a non-empty snapshot is never emptied',
			scope: 'global',
			citation: 'src/services/compaction-service.ts:89,107',
		},
		readBound: { pattern: 'write-only', bound: 'n/a', sync: true, citation: 'no production reader (verified)' },
		lockModel: 'none',
		crashBehavior: 'append + crash-atomic byte-cap compaction; failures swallowed',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'context-snapshot.md': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'MAX_CONTEXT_SNAPSHOT_BYTES 65536 (src/services/compaction-service.ts:89) is enforced on every append via appendCappedJsonl with a whole-record floor — compaction keeps the newest records that fit and never empties a non-empty snapshot (:91,107-110) — the uncapped-append gap behind the #2309 row is closed by the #2483 §2 cap.',
		},
	},
	{
		id: 'swarm-communication-debug-log',
		category: 8,
		pathGrammar: '.swarm/swarm_communication_debug.md',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/maintenance/communication-log.ts'],
		writerCitations: [
			'src/maintenance/communication-log.ts:102 writeFileSync seam — delegates to atomicWriteSwarmFileSync (temp+rename); prune call sites :353 (auto-prune) and :451 (AI-released)',
		],
		readerCitations: [
			'src/maintenance/communication-log.ts:101 readFileSync seam — full-file utf8 read, hard-capped at MAX_LOG_BYTES 1000000 (:46); call sites :303, :420, :494; mtime guard :248',
		],
		schemaVersion: 'curated markdown incident log (Status/Task-ID line grammar in the file header; no schema version)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'prune-only rewrites — every write removes resolved incidents via spliceOutAll and never grows the file; reads above MAX_LOG_BYTES 1000000 (:46) fail closed to the empty pass',
			scope: 'global',
			citation: 'src/maintenance/communication-log.ts:46,353,451',
		},
		readBound: { pattern: 'full-file', bound: 'single markdown file, MAX_LOG_BYTES 1000000 read cap', sync: true, citation: 'src/maintenance/communication-log.ts:46,101' },
		lockModel: 'withEvidenceLock around the prune/release pass; bounded mtime memo (MAX_MEMO_DIRECTORIES 32) between passes',
		crashBehavior: 'atomicWriteSwarmFileSync (temp+rename) — a torn prune cannot half-apply; the pass is fail-open by contract (module docblock)',
		closePolicy: 'untouched — the consumer Swarm-Communication-Debug policy owns the file; close/reset do not delete it',
		closeArrayMembership: {
			'swarm_communication_debug.md': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'communication_log_pruned core events (auto-prune and AI-released)',
		owner: '#3939',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Bounded prune-only rewrite under the consumer Swarm-Communication-Debug policy: every write removes resolved incidents (spliceOutAll) so the file only shrinks, reads hard-fail above MAX_LOG_BYTES 1000000 (src/maintenance/communication-log.ts:46), and the pass is fail-open by contract (module docblock).',
		},
	},
	{
		id: 'capsules',
		category: 8,
		pathGrammar: '.swarm/capsules/{task_id}.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/context-map/capsule-persistence.ts'],
		writerCitations: ['src/context-map/capsule-persistence.ts:91 saveCapsule — temp+rename'],
		readerCitations: ['src/context-map/capsule-persistence.ts:155 loadCapsule — per-task full read; :207 listCapsules — newest-first capped at MAX_CAPSULES_LISTED 500 (:195,:229)'],
		schemaVersion: 'capsule schema (task-id regex validated :48)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'one file per task; the retention sweep\'s capsules family age-prunes at 30 d (src/retention/sweep.ts:98); listCapsules newest-first capped at MAX_CAPSULES_LISTED 500 (src/context-map/capsule-persistence.ts:195,229)',
			scope: 'global',
			citation: 'src/retention/sweep.ts:98; src/context-map/capsule-persistence.ts:195',
		},
		readBound: { pattern: 'indexed', bound: 'per-task reads; directory listing newest-first capped at MAX_CAPSULES_LISTED 500', sync: true, citation: 'src/context-map/capsule-persistence.ts:155,207' },
		lockModel: 'none (atomic writes)',
		crashBehavior: 'temp+rename; previous capsule preserved',
		closePolicy: 'untouched by close — the 30 d sweep owns the reap',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 retention sweep\'s capsules family age-prunes capsule files at 30 d (src/retention/sweep.ts:98) and listCapsules is capped newest-first at MAX_CAPSULES_LISTED 500 (src/context-map/capsule-persistence.ts:195,229) — the no-aggregate-prune gap behind the #2309 row is closed by the sweep.',
		},
	},
	{
		id: 'context-map',
		category: 8,
		pathGrammar: '.swarm/context-map.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/context-map/persistence.ts'],
		writerCitations: ['src/context-map/persistence.ts:132 saveContextMap — temp+rename (no lock)'],
		readerCitations: ['src/context-map/persistence.ts:92 loadContextMap — full-file'],
		schemaVersion: 'map schema',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten map derived from repository structure (rebuildable)', scope: 'global', citation: 'src/context-map/persistence.ts:92-133' },
		readBound: { pattern: 'full-file', bound: 'single derived map proportional to working set', sync: true, citation: 'src/context-map/persistence.ts:92' },
		lockModel: 'none (atomic rename)',
		crashBehavior: 'previous map intact; temp orphaned (residue scanner covers)',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'context-map.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'rebuildable',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single atomically-rewritten derived map with no append dimension (persistence.ts:132-133).' },
	},
	{
		id: 'curator-summary',
		category: 8,
		pathGrammar: '.swarm/curator-summary.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/curator.ts'],
		writerCitations: ['src/hooks/curator.ts:858 writeCuratorSummaryState — bunWrite atomic + cache invalidation :867; transactCuratorSummary :877-897'],
		readerCitations: ['src/hooks/curator.ts:907 readCuratorSummary — full-file; curator-postmortem.ts:1193 consumer'],
		schemaVersion: 'summary schema (recommendations array deduped + capped)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'single rewritten summary; embedded recommendations deduped/capped', scope: 'global', citation: 'src/hooks/curator.ts:858-897' },
		readBound: { pattern: 'indexed', bound: 'single JSON', sync: false, citation: 'src/hooks/curator.ts:907' },
		lockModel: 'transactFile directory lock',
		crashBehavior: 'atomic (temp+rename+fsync via bunWrite)',
		closePolicy: 'untouched',
		closeArrayMembership: {
			'curator-summary.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy spam capped in recommendations array',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten state file with capped embedded arrays (curator.ts:858-897).' },
	},
	{
		id: 'close-session-outputs',
		category: 8,
		pathGrammar: '.swarm/{close-summary.md, context.md, session-reflection.md, handoff.md, handoff-prompt.md, handoff-consumed.md, escalation-report.md, dark-matter.md, doc-manifest.json}',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/commands/close/clean-stage.ts',
			'src/commands/close/orchestrator.ts',
			'src/services/session-reflection.ts',
			'src/commands/handoff.ts',
			'src/hooks/agent-activity.ts',
			'src/hooks/phase-monitor.ts',
			'src/tools/doc-scan.ts',
			'src/hooks/full-auto-intercept.ts',
			'src/hooks/skill-propagation-gate.ts',
		],
		writerCitations: [
			'src/commands/close/orchestrator.ts close-summary (written AFTER clean, survives into next session); src/commands/close/clean-stage.ts context.md reset stub',
			'session-reflection.ts:1299 writeSessionReflection — fs.writeFile',
			'handoff.ts:53/63 — atomic handoff briefs',
			'agent-activity.ts:456 doFlush — context.md section rewrite (automatic flush batch ≥20 events :272)',
		],
		readerCitations: ['system-enhancer + context-budget read handoff.md; agent-activity reads context.md before rewrite'],
		schemaVersion: 'markdown/json session documents',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'single rewritten session documents (close-summary/handoff atomic; context.md sectioned)', scope: 'session-scoped', citation: 'src/commands/close/constants.ts:16-195 (all but close-summary archived+cleaned)' },
		readBound: { pattern: 'full-file', bound: 'single documents', sync: false, citation: 'handoff.ts:45-46 consumers' },
		lockModel: 'atomic writes; snapshot in-flight serialization',
		crashBehavior: 'atomic rewrites; failures logged',
		closePolicy: 'archived+cleaned (close-summary.md deliberately written post-clean); context.md archived + rewritten to stub',
		closeArrayMembership: {
			'close-summary.md': 'archive-only',
			'context.md': 'archive-only',
			'session-reflection.md': 'archive+clean',
			'handoff.md': 'archive+clean',
			'handoff-prompt.md': 'archive+clean',
			'handoff-consumed.md': 'archive+clean',
			'escalation-report.md': 'archive+clean',
			'dark-matter.md': 'archive+clean',
			'doc-manifest.json': 'archive+clean',
		},
		resetPolicy: 'reset-session does not touch these; close does',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single-session documents with explicit archive/clean/stub semantics in the close lists themselves (src/commands/close/constants.ts:16-95; src/commands/close/clean-stage.ts:583-604; src/commands/close/orchestrator.ts:589-598).' },
	},
	{
		id: 'command-reports',
		category: 8,
		pathGrammar: '.swarm/simulate-report.{json,md} + .swarm/handoff-continuation.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/commands/simulate.ts', 'src/commands/handoff.ts'],
		writerCitations: ['src/commands/simulate.ts:77 — atomic single report; handoff.ts continuation pointer'],
		readerCitations: ['simulate-report: no production reader (operator artifact); handoff-continuation read on next-session resume'],
		schemaVersion: 'report schemas',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'single rewritten report files', scope: 'global', citation: 'src/commands/simulate.ts:77' },
		readBound: { pattern: 'indexed', bound: 'single files', sync: true, citation: 'as cited' },
		lockModel: 'atomic writes',
		crashBehavior: 'previous file intact',
		closePolicy: 'untouched (operator artifacts / continuation pointers)',
		closeArrayMembership: {
			'handoff-continuation.json': 'neither',
		},
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Single rewritten operator-facing report files (simulate.ts:77).' },
	},
	{
		id: 'project-init-configs',
		category: 8,
		pathGrammar: '.swarm/config.example.json + operator-authored .opencode/opencode-swarm.json (+ CLI-managed configs)',
		canonicalRoot: 'outside-swarm',
		writerModules: [
			'src/config/project-init.ts',
			'src/cli/index.ts',
			'src/utils/gitignore-warning.ts',
		],
		writerCitations: [
			'src/config/project-init.ts:25 writeSwarmConfigExampleIfNew (first-run .swarm/config.example.json write incl. $schema ref; errors non-fatal)',
			'src/cli/index.ts:891 saveJson — CLI-managed global/plugin config saves (outside .swarm)',
		],
		readerCitations: ['config loader; CLI loadJson (:853)'],
		schemaVersion: 'config schema',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: { bound: 'first-run example artifact + operator-edited config', scope: 'global', citation: 'src/config/project-init.ts:25-52' },
		readBound: { pattern: 'indexed', bound: 'single config files', sync: true, citation: 'src/cli/index.ts:853' },
		lockModel: 'exists-check-then-write init writes (single-threaded init; non-atomic, pre-existing)',
		crashBehavior: 'fail-open init writes',
		closePolicy: 'unaffected (outside close scope by design)',
		resetPolicy: 'operator-owned',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'First-run example artifact and operator-owned config files outside swarm runtime state (project-init.ts:25-52).' },
	},
	{
		id: 'bundled-skills',
		category: 8,
		pathGrammar: '.swarm/bundled-skills/{slug}/SKILL.md',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/config/bundled-skills.ts'],
		writerCitations: ['src/config/bundled-skills.ts — plugin-shipped protocol sync into BUNDLED_PROJECT_SKILL_ROOT (.swarm/bundled-skills, :56); registered-bespoke per #2035'],
		readerCitations: ['bundled-skill path helper (:60); architect MODE stub resolution'],
		schemaVersion: 'plugin-shipped skill content (fixed set)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'fixed slug set from BUNDLED_PROJECT_SKILLS (:6-50) — no growth dimension', scope: 'global', citation: 'src/config/bundled-skills.ts:6-56' },
		readBound: { pattern: 'indexed', bound: 'fixed set of small files', sync: false, citation: 'src/config/bundled-skills.ts:60' },
		lockModel: 'sync with coexistence/concurrency tests (invariant docs)',
		crashBehavior: 'fail-open sync',
		closePolicy: 'untouched (plugin-owned runtime root)',
		resetPolicy: 're-synced on init',
		legacyCompatibility: 'repository-native same-slug skills never overwritten (invariant 4 bundled-skill ownership)',
		healthSignal: 'drift-check bundled-skill completeness (issue #1496 class)',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Fixed plugin-owned slug set with drift-check completeness enforcement (bundled-skills.ts:6-56; drift-check.yml).' },
	},
	{
		id: 'skills-proposals',
		category: 8,
		pathGrammar: '.swarm/skills/proposals/{slug}.md + .swarm/skills/evals/{slug}/auto-stub.json + .swarm/skills/candidates/{uuid}.json',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/services/skill-generator.ts',
			'src/services/trajectory-cluster.ts',
			'src/services/external-skill-store.ts',
		],
		writerCitations: [
			'src/services/skill-generator.ts:834 generateSkills (atomic per proposal); :162 writeEvalStub; :1566 autoApplyProposals deletes rejected (unlinkSync)',
			'src/services/trajectory-cluster.ts:311,612 — motif/workflow proposals into skills/proposals',
		],
		readerCitations: ['skill-generator.ts:1213 activateProposal / :1618 inspectSkill; skill-evaluator.ts:190-303 loadEvalSet (≤50 files, ≤64 KiB)'],
		schemaVersion: 'proposal markdown + eval stub JSON',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'evals bounded (MAX_EVAL_FILES 50 / 64 KiB / 100 cases, skill-evaluator.ts:26-31); pending proposals age-pruned at 14 d by the retention sweep (src/retention/sweep.ts:100) — the documented pending-review expiry horizon; rejected ones still deleted on auto-apply',
			scope: 'per-key',
			keyspaceBound:
				'FINITE BY REAPER: the retention sweep\'s skills-proposals family age-prunes .swarm/skills/proposals/ at 14 d (src/retention/sweep.ts:100) — pending-review expiry is the global trigger that deletes proposal keys; rejected proposals continue to be deleted on auto-apply (src/services/skill-generator.ts:1566).',
			citation: 'src/services/skill-generator.ts:1566; src/services/skill-evaluator.ts:26-31; src/retention/sweep.ts:100',
		},
		readBound: { pattern: 'directory-scan', bound: 'eval loads capped; proposal listing bounded by the 14 d sweep horizon', sync: false, citation: 'src/services/skill-evaluator.ts:190-303' },
		lockModel: 'atomic writes; no cross-process lock',
		crashBehavior: 'atomic; temp orphans covered by residue scanner',
		closePolicy: 'untouched by close — the 14 d sweep owns pending-review expiry',
		resetPolicy: 'not reset',
		legacyCompatibility: 'stale/retired markers preserved in skill dirs',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Pending-proposal accumulation is closed by the #2483 retention sweep\'s skills-proposals family: 14 d age-prune (src/retention/sweep.ts:100) plus the existing rejected-on-auto-apply deletion (src/services/skill-generator.ts:1566); evals were already bounded (src/services/skill-evaluator.ts:26-31).',
		},
	},
	{
		id: 'skill-changelogs',
		category: 8,
		pathGrammar: '.swarm/skill-changelogs/{slug}.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/skill-changelog.ts'],
		writerCitations: ['src/services/skill-changelog.ts:137 appendSkillChangelog — appendCappedJsonl per-skill FIFO (MAX_SKILL_CHANGELOG_ENTRIES_PER_SKILL 200, :146-149) then enforceGlobalEntryCap on EVERY append (:77-80)'],
		readerCitations: ['src/services/skill-changelog.ts:162 readSkillChangelog — full-file per skill (each file ≤200 lines by the per-skill cap)'],
		schemaVersion: 'changelog entry schema',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'MAX_SKILL_CHANGELOG_ENTRIES_PER_SKILL 200 FIFO per skill (crash-atomic trim) PLUS the GLOBAL entry ceiling MAX_SKILL_CHANGELOG_GLOBAL_ENTRIES 10000 enforced on EVERY append with crash-atomic whole-file trims (:30,:77-136) — the former missing global ceiling was the #2309/#2038 verify item',
			scope: 'per-key',
			keyspaceBound:
				'≤ MAX_SKILL_CHANGELOG_GLOBAL_ENTRIES slugs (10000) enforced on every append (src/services/skill-changelog.ts:79)',
			citation: 'src/services/skill-changelog.ts:14,30,79',
		},
		readBound: { pattern: 'full-file', bound: '≤200 lines per skill file', sync: true, citation: 'src/services/skill-changelog.ts:14,162' },
		lockModel: 'none (trim race possible, best-effort non-fatal)',
		crashBehavior: 'append atomic; global and per-skill trims are crash-atomic temp+rename',
		closePolicy: 'untouched',
		resetPolicy: 'not reset',
		legacyCompatibility: 'corrupt lines skipped',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The global-across-skills ceiling exists and is enforced on every append: MAX_SKILL_CHANGELOG_GLOBAL_ENTRIES 10000 total entries with crash-atomic per-file trims (enforceGlobalEntryCap, src/services/skill-changelog.ts:30,77-136), layered on the per-skill 200 FIFO (MAX_SKILL_CHANGELOG_ENTRIES_PER_SKILL, :14) — the #2309/#2038 verify item is closed by #2483 §2.',
		},
	},
	{
		id: 'skills-rejected-edits',
		category: 8,
		pathGrammar: '.swarm/skills/rejected-edits.jsonl',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/skill-evaluator.ts'],
		writerCitations: ['src/services/skill-evaluator.ts:537 appendRejectedSkillEdit — atomic rewrite with FIFO trim'],
		readerCitations: ['src/services/skill-evaluator.ts:549 isRejectedSkillContent — full-file exact+normalized hash check'],
		schemaVersion: 'record schema (preview ≤800 B)',
		stateClass: 'operational',
		privacyClass: 'content',
		writeLimits: { bound: 'MAX_REJECTED_EDIT_RECORDS 200 FIFO (:31-32)', scope: 'global', citation: 'src/services/skill-evaluator.ts:31-32' },
		readBound: { pattern: 'full-file', bound: '≤200 records', sync: true, citation: 'src/services/skill-evaluator.ts:31,549' },
		lockModel: 'none (trim best-effort)',
		crashBehavior: 'atomic rewrite',
		closePolicy: 'untouched',
		resetPolicy: 'not reset',
		legacyCompatibility: 'corrupt lines skipped',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Global FIFO 200 with bounded previews (skill-evaluator.ts:31-32).' },
	},
	{
		id: 'skill-improver-proposals',
		category: 8,
		pathGrammar: '.swarm/skill-improver/proposals/{timestamp}.md + .swarm/skill-improver/{consolidation-state.json} + .swarm/skill-improver-quota.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/skill-improver.ts', 'src/services/skill-improver-quota.ts', 'src/services/skill-consolidation.ts'],
		writerCitations: [
			'src/services/skill-improver.ts:725 runSkillImprover — atomic proposal per run, NO count cap',
			'src/services/skill-improver-quota.ts:115 writeState — dir-locked daily quota state (logical max_calls cap)',
			'src/services/skill-consolidation.ts:88 writeState — atomic single state file',
		],
		readerCitations: ['skill-generator.ts:1543-1552 listSkills proposal scan; quota readState :96'],
		schemaVersion: 'proposal/state schemas',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: {
			bound: 'quota + consolidation: single bounded state files (daily quota caps write rate); proposals age-pruned at 30 d by the retention sweep (src/retention/sweep.ts:101)',
			scope: 'global',
			citation: 'src/services/skill-improver.ts:725; src/retention/sweep.ts:101',
		},
		readBound: { pattern: 'directory-scan', bound: 'proposal listing bounded by the 30 d sweep horizon; states single files', sync: false, citation: 'skill-generator.ts:1543-1552' },
		lockModel: 'quota dir proper-lockfile (10 s timeout, 30 retries :40-58); consolidation in-memory dedup',
		crashBehavior: 'atomic writes; proposal failure returns ran:false',
		closePolicy: 'untouched by close — the 30 d sweep owns proposal expiry',
		closeArrayMembership: {
			'skill-improver-quota.json': 'neither',
		},
		resetPolicy: 'daily quota rollover re-initializes',
		legacyCompatibility: 'enrichment-quota variant path',
		healthSignal: 'quota pressure',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Proposal accumulation is closed by the #2483 retention sweep\'s skill-improver-proposals family (30 d age-prune, src/retention/sweep.ts:101); the daily quota remains a rate bound and the two state files are single rewritten artifacts (src/services/skill-improver-quota.ts:115; src/services/skill-consolidation.ts:88).',
		},
	},
	{
		id: 'skill-optimizer-evolution',
		category: 8,
		pathGrammar: '.swarm/evolution/skills/{slug}/{candidateId}/{lifecycle.jsonl, state.json, baseline.md, candidate.md, rollback.md, diff.patch} + .convergence.json + lifecycle-quarantine.* + _eval-input/**',
		canonicalRoot: 'project-swarm',
		writerModules: [
			'src/services/skill-optimizer/store.ts',
			'src/services/skill-optimizer/activation.ts',
			'src/services/skill-optimizer/controller.ts',
			'src/services/skill-optimizer/skill-eval-tasks.ts',
			'src/commands/skill-opt.ts',
		],
		writerCitations: [
			'src/services/skill-optimizer/store.ts:349 appendEvent — fsynced locked append, hash-chained, NEVER rewritten; :475 quarantineSuffix; :504 writeStateProjection; :523 writeArtifact',
			'src/services/skill-optimizer/controller.ts:677 writeConvergenceState — plain writeFileSync; :158,163 candidate payloads into inputRoot',
			'src/services/skill-optimizer/activation.ts:129 rollback.md before activation; skill-eval-tasks.ts:96-112 fixture files',
			'src/commands/skill-opt.ts:231 — copyFileSync materializes .swarm/evolution/skills/_eval-input/scoring/*.cjs (final-critic-found writer; copy-materialization seam)',
		],
		readerCitations: ['store.ts:411 replayCandidate — full replay, stops at first bad line (truncated flagged)'],
		schemaVersion: 'hash-chained ledger + derived projection',
		stateClass: 'authoritative',
		privacyClass: 'content',
		directFileExemption: {
			reason: 'Hash-chained per-candidate lifecycle ledgers are authoritative and never rewritten (rollback artifacts are required for activation rollback); the #2483 terminal-candidate sweep (terminal+30 d, 90 d age-only backstop) bounds the candidate keyspace without touching live ledgers.',
			reviewedIssue: 2483,
		},
		writeLimits: {
			bound: 'per-candidate ledgers are hash-chained append-only authorities (never rewritten); the retention sweep prunes TERMINAL candidates at 30 d with a 90 d age-only backstop (EVOLUTION_BACKSTOP_AGE_DAYS, src/retention/sweep.ts:45,301-302), plus _eval-input scratch at 7 d and lifecycle-quarantine sidecars at 30 d (src/retention/sweep.ts:227-229)',
			scope: 'global',
			citation: 'src/retention/sweep.ts:45,301',
		},
		readBound: { pattern: 'full-file', bound: 'per-candidate ledger replay (full replay per candidate; the candidate population is bounded by the terminal-candidate sweep)', sync: true, citation: 'src/services/skill-optimizer/store.ts:411-430' },
		lockModel: 'withEvidenceLock per ledger path',
		crashBehavior: 'fsync+rename; torn tail quarantined with suffix capture; projection re-derived',
		closePolicy: 'untouched by close — the terminal-candidate sweep owns the keyspace (terminal+30 d / 90 d backstop)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'candidate rollback artifacts required for activation rollback',
		healthSignal: 'truncated flag',
		owner: '#2483 (terminal-candidate sweep + exemption review)',
		disposition: {
			kind: 'retain-by-design',
			citation:
				'Hash-chained per-candidate authority: the lifecycle ledger is append-only by integrity requirement (rollback.md/baseline.md artifacts are required for activation rollback — src/services/skill-optimizer/store.ts:349,411-430), so no compaction may rewrite a live ledger; the #2483 sweep bounds the keyspace instead — terminal candidates pruned at 30 d with the 90 d EVOLUTION_BACKSTOP_AGE_DAYS age-only backstop (src/retention/sweep.ts:45,301-302), plus _eval-input (7 d) and lifecycle-quarantine (30 d) scratch expiry (src/retention/sweep.ts:227-229).',
		},
	},
	{
		id: 'outside-swarm-tool-outputs',
		category: 8,
		pathGrammar: '.mutation_patch_{id}.diff (workdir) + extract_code_blocks outputs (user dir) + revised/generated skills (.opencode/skills) + apply-patch temps (finally-cleaned)',
		canonicalRoot: 'outside-swarm',
		writerModules: [
			'src/mutation/engine.ts',
			'src/tools/file-extractor.ts',
			'src/services/skill-reviser.ts',
			'src/tools/apply-patch.ts',
			'src/sandbox/win32/native-sandbox-executor.ts',
			'src/tools/external-skill-promote.ts',
		],
		writerCitations: [
			'src/mutation/engine.ts:301 — patch file per mutation run (working directory, batch-scoped)',
			'src/tools/file-extractor.ts:111-126 — O_EXCL user-directed outputs with rollback (:15-51)',
			'src/services/skill-reviser.ts:246,356 — skill-path temp+rename (external destination, #2035-classified)',
			'src/tools/apply-patch.ts:770 — temp cleaned in finally (:774-780)',
		],
		readerCitations: ['write-only / consumed by the invoking workflow'],
		schemaVersion: 'n/a',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'batch-scoped or user-directed outputs outside swarm state; apply-patch temps always cleaned', scope: 'per-trigger', citation: 'src/tools/apply-patch.ts:774-780; file-extractor.ts:15-51' },
		readBound: { pattern: 'write-only', bound: 'n/a', sync: true, citation: 'as cited' },
		lockModel: 'O_EXCL where collision matters',
		crashBehavior: 'rollback paths remove created files',
		closePolicy: 'outside .swarm — out of swarm retention scope by definition (recorded for enumeration completeness)',
		resetPolicy: 'operator-owned',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Outputs outside swarm runtime state: batch-scoped patch files, O_EXCL user-directed extractions with rollback, finally-cleaned temps (apply-patch.ts:774-780).' },
	},

	{
		id: 'drift-reports',
		category: 3,
		pathGrammar:
			'swarm.db table phase_report kind=curator_drift (issue #2480; legacy .swarm/drift-report-phase-{N}.json imported once then cold-archived .json.imported)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/db/phase-report-store.ts', 'src/hooks/curator-drift.ts'],
		writerCitations: [
			'src/db/phase-report-store.ts upsertPhaseReportDb — group-commit writer, one BEGIN IMMEDIATE txn per flush, PK(kind, phase) upsert',
			'src/hooks/curator-drift.ts writeDriftReport — delegates to the store; same-phase rerun overwrites',
		],
		readerCitations: [
			'src/hooks/curator-drift.ts readPriorDriftReports — ordered per-phase SELECT with skip-corrupt schema validation',
			'src/hooks/curator-postmortem.ts collectDriftReports — last MAX_DRIFT_REPORTS reports as context',
		],
		schemaVersion: 'per-phase report schema (schema_version 1)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'one row per phase (PK kind,phase; last-write-wins); legacy files archived+cleaned as close dynamic artifacts when present', scope: 'session-scoped', citation: 'src/db/phase-report-store.ts; src/commands/close.ts dynamic drift-report regex (retained for legacy files)' },
		readBound: { pattern: 'indexed', bound: 'ordered per-phase rows via PK', sync: true, citation: 'src/hooks/curator-drift.ts readPriorDriftReports' },
		lockModel: 'SQLite WAL + busy_timeout 5000 + BEGIN IMMEDIATE write txns',
		crashBehavior: 'WAL auto-recovery; unflushed queue ops lost (awaited flush preserves the legacy write durability)',
		closePolicy: 'rows live in swarm.db (archived+cleaned by the project-db row); legacy drift-report-phase-*.json files that reappear are still archived+cleaned by the close dynamic regex',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy files imported once (one-txn, per-kind empty guard) then renamed .json.imported; corrupt files skipped and counted',
		issue2487Legacy: { path: '.swarm/drift-report-phase-{N}.json', sourceFile: 'src/db/phase-report-store.ts', tokens: ['drift-report-phase-', 'curator_drift'], readers: ['src/db/phase-report-store.ts:readPhaseReportsDb', 'src/db/legacy-import.ts:importLegacyJsonFiles'], writers: ['src/hooks/curator-drift.ts:writeDriftReport'] },
		healthSignal: 'n/a',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'Session-scoped per-phase reports, one row per phase with verified close lifecycle for both the swarm.db rows (project-db row) and any legacy files (close.ts dynamic regex).' },
	},
	{
		id: 'doc-drift-signals',
		category: 3,
		pathGrammar:
			'swarm.db table phase_report kind=design_doc_drift (issue #2480; legacy .swarm/doc-drift-phase-{N}.json imported once then cold-archived .json.imported)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/db/phase-report-store.ts', 'src/hooks/design-doc-drift.ts'],
		writerCitations: [
			'src/db/phase-report-store.ts upsertPhaseReportDb — group-commit writer, one BEGIN IMMEDIATE txn per flush, PK(kind, phase) upsert (replaces the legacy bare non-atomic writeFile)',
			'src/hooks/design-doc-drift.ts runDesignDocDriftCheck — delegates the persist step to the store',
		],
		readerCitations: ['design-doc drift gate reads the current phase signal (readPhaseReportsDb)'],
		schemaVersion: 'phase drift signal schema (schema_version 1)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'one row per phase (PK kind,phase; last-write-wins) inside swarm.db; legacy doc-drift-phase-*.json.imported cold archives swept at 30 d (src/retention/sweep.ts:185-200)',
			scope: 'global',
			citation: 'src/db/phase-report-store.ts; src/retention/sweep.ts:189',
		},
		readBound: { pattern: 'indexed', bound: 'per-phase small JSON rows via PK', sync: true, citation: 'src/db/phase-report-store.ts readPhaseReportsDb' },
		lockModel: 'SQLite WAL + busy_timeout 5000 + BEGIN IMMEDIATE write txns',
		crashBehavior: 'WAL auto-recovery; awaited flush preserves durability',
		closePolicy: 'untouched — accumulates in swarm.db (swarm.db itself archived+cleaned by the project-db row)',
		resetPolicy: 'not reset',
		legacyCompatibility: 'legacy files imported once (one-txn, per-kind empty guard) then renamed .json.imported',
		issue2487Legacy: { path: '.swarm/doc-drift-phase-{N}.json', sourceFile: 'src/db/phase-report-store.ts', tokens: ['doc-drift-phase-', 'design_doc_drift'], readers: ['src/db/phase-report-store.ts:readPhaseReportsDb', 'src/db/legacy-import.ts:importLegacyJsonFiles'], writers: ['src/hooks/design-doc-drift.ts:runDesignDocDriftCheck'] },
		healthSignal: 'doc-drift gate state',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Migrated to per-phase swarm.db rows (issue #2480) with no accumulating file stream left: the #2483 sweep expires legacy doc-drift-phase-*.json.imported cold archives at 30 d (src/retention/sweep.ts:185-200), and the swarm.db rows themselves ride the project-db close lifecycle.',
		},
	},
	{
		id: 'review-receipts',
		category: 4,
		pathGrammar: '.swarm/review-receipts/{YYYY-MM-DD}-{id}.json + index.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/hooks/review-receipt.ts'],
		writerCitations: [
			'src/hooks/review-receipt.ts — one file per receipt + index manifest (:14-15); registered-bespoke temp grammar (#2035); writes persistReviewReceipt :662, removeReviewReceipt :728, updateReviewReceiptValidations :766',
		],
		readerCitations: ['manifest-based lookup (index.json) for receipt verification; readAllReceipts newest-first capped at MAX_RECEIPTS_READ 1000 (:904,:915-917)'],
		schemaVersion: 'receipt schema + index manifest',
		stateClass: 'governed-content',
		privacyClass: 'mixed',
		writeLimits: {
			bound: 'one small file per review receipt; the retention sweep\'s review-receipts family age-prunes at 30 d + keeps newest 1000 (REVIEW_RECEIPTS_KEEP_NEWEST, src/retention/sweep.ts:49,96) — index entries whose files were pruned resolve to null fail-open on lookup (parseReceiptFromIndexEntry); the index read is capped at MAX_RECEIPTS_READ 1000 newest-first (src/hooks/review-receipt.ts:904)',
			scope: 'global',
			citation: 'src/retention/sweep.ts:49,96; src/hooks/review-receipt.ts:904',
		},
		readBound: { pattern: 'indexed', bound: 'manifest lookup + per-file reads; index read ≤1000 newest entries', sync: false, citation: 'src/hooks/review-receipt.ts:911' },
		lockModel: 'registered-bespoke atomic writes (#2035)',
		crashBehavior: 'atomic; manifest rebuildable from files',
		closePolicy: 'untouched by close — the 30 d / newest-1000 sweep owns the reap',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'The #2483 retention sweep\'s review-receipts family age-prunes receipts at 30 d with a keep-newest-1000 cap (REVIEW_RECEIPTS_KEEP_NEWEST, src/retention/sweep.ts:49,96); index entries whose files were pruned resolve to null fail-open (parseReceiptFromIndexEntry, src/hooks/review-receipt.ts:849) and the index reader is capped at MAX_RECEIPTS_READ 1000 newest-first (:904,915) — the accumulation gap behind the #2309 row is closed by the sweep.',
		},
	},
	{
		id: 'retention-control-plane',
		category: 8,
		pathGrammar:
			'.swarm/retention.log + .swarm/retention.d/{owner}.json (one ownership manifest per owner; no shared manifest file)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/retention/unclaimed.ts'],
		writerCitations: [
			'src/retention/unclaimed.ts:554 appendRetentionLog — one line per pruned directory (`<ISO-8601> pruned <path> age=<days> size=<bytes>`), then a tail-only rewrite when the append crosses the byte budget; the manifest DIRECTORY is read-only to the plugin (loadOwnerManifests:259) — each owner writes only its own file',
		],
		readerCitations: [
			'loadOwnerManifests (:258) reads every *.json manifest once per sweep, before any deletion; the log is written for humans and agents to read (no in-process reader by design)',
		],
		schemaVersion:
			'manifest schema 1 — { owner: string, preserve: string[], maxAgeDays?: number }; log line grammar `<ISO-8601> pruned <path> age=<days> size=<bytes>`',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound:
				'one line per pruned directory; the log is compacted to the newest lines within RETENTION_LOG_MAX_BYTES 256 KiB on the append that crosses it (src/retention/unclaimed.ts:60,550); each manifest is capped at RETENTION_MANIFEST_MAX_BYTES 64 KiB (:58) and a larger claim is refused as malformed',
			scope: 'global',
			citation: 'src/retention/unclaimed.ts:58,60,550',
		},
		readBound: {
			pattern: 'tail (byte-bounded)',
			bound:
				'compaction reads only the newest RETENTION_LOG_MAX_BYTES 256 KiB of the log; manifests are read whole but bounded to 64 KiB each',
			sync: false,
			citation: 'src/retention/unclaimed.ts:58,60',
		},
		lockModel:
			'append-only O_APPEND line batch; the rare compaction rewrites the tail and the last writer wins (the log is diagnostic, never authority)',
		crashBehavior:
			'a torn trailing line is cosmetic — readers treat each line independently and the next append starts a new one',
		closePolicy:
			'untouched by close — the log records what the sweep reclaimed, and manifests are owner-authored policy that close must not rewrite',
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: 'n/a',
		owner: '#2483 follow-up (unclaimed-directory lifecycle)',
		closeArrayMembership: {
			'retention.log': 'neither',
			'retention.d': 'neither',
		},
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Bounded by construction: the log carries one metadata line per pruned path (no file content) and is compacted to RETENTION_LOG_MAX_BYTES 256 KiB (src/retention/unclaimed.ts:60,550-572), so it cannot become the unbounded-growth defect the catch-all exists to fix; manifests are one 64 KiB-capped file per owner and a malformed/ambiguous claim skips the catch-all pass rather than being guessed at.',
		},
	},
	{
		id: 'residue-quarantine',
		category: 8,
		pathGrammar:
			'.swarm/quarantine/{batch}/<payloads> + manifest.json / manifest.intent.json / manifest.recovery.json / rollback.attempted / rollback.drained; .swarm/quarantine/{batchId}.recovery.json (parent-sibling recovery manifest)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/swarm-residue.ts'],
		writerCitations: [
			'src/services/swarm-residue.ts:802-805 — write-ahead intent manifest write (manifest.intent.json, written BEFORE any file moves); :885-888 — primary manifest write (atomicWriteSwarmFileSync to <batch>/manifest.json); :1550-1562 — in-batch (manifest.recovery.json) and parent-sibling (<batchId>.recovery.json) recovery manifest writes; :1089-1090 — rollback.attempted and rollback.drained marker names; :918-922,2159-2163 — rollback.drained writes; :2200-2204,2235-2240 — rollback.attempted writes',
		],
		readerCitations: [
			'src/commands/doctor.ts:406-411 — explicit residue rollback selection and call; :541-542 — read-only residue inventory; src/services/swarm-residue.ts:1622-1660 — resolves manifest.json, manifest.recovery.json, the parent-sibling recovery manifest and the write-ahead manifest.intent.json; :1661-1680 — reads the rollback.drained and rollback.attempted markers; :1689-1713 — marker-based default selection/advancement',
		],
		schemaVersion: 'quarantine manifest schema v1 (#2035); manifest.intent.json is a schema-v1 write-ahead manifest; rollback.attempted and rollback.drained are unversioned rollback markers (#3951)',
		stateClass: 'governed-content',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'intake scan capped at MAX_RESIDUE_SCAN_ENTRIES 20,000 and each hash/move is capped at RESIDUE_HASH_MAX_BYTES 128 MiB; the write-ahead intent manifest, the recovery manifests and the rollback.attempted/rollback.drained markers are emitted only for affected batches',
			scope: 'per-trigger',
			citation: 'src/services/swarm-residue.ts:44,48,244-247,354,802-805,885-888,918-922,1550-1562,2159-2163,2200-2204,2235-2240',
		},
		readBound: {
			pattern: 'directory-scan + manifest-read',
			bound: 'default rollback scans listed quarantine batch directories and tries at most four manifest surfaces per batch; manifest file bytes are not capped',
			sync: true,
			citation: 'src/services/swarm-residue.ts:1622-1660,1661-1680,1689-1713',
		},
		lockModel: 'atomic moves guarded per entry',
		crashBehavior: 'per-entry guarded moves; manifest publish failure attempts collision-safe compensation and writes recovery manifests to in-batch then parent-sibling surfaces; rollback.attempted best-effort advances past unresolved batches; rollback.drained records a retained drained batch',
		closePolicy: 'untouched — recoverable quarantine is preserved across close by design (rollback must remain available)',
		resetPolicy: 'operator rollback verifies manifest entries before restoring; drained batches remove owned metadata only, and when a batch is retained the result carries the established retention reason (foreign content, a parent-sibling recovery manifest, an unreadable directory, or a failed metadata cleanup)',
		legacyCompatibility: 'n/a',
		healthSignal: 'residue_health telemetry (counts only)',
		owner: '#2035 (merged)',
		disposition: {
			kind: 'retain-by-design',
			citation: '#2035 quarantine contract: quarantine is deliberately recoverable preservation, never deletion; manifest-backed with idempotent rollback; eligibility (≥30 min old, untracked, unlocked, non-symlink, exact grammar) bounds intake.',
		},
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Category 9 — planned streams (PRs 19–23); no current implementation
	// ─────────────────────────────────────────────────────────────────────────
	{
		id: 'planned-observability-sink',
		category: 9,
		pathGrammar:
			'swarm.db table observability_event (issue #2482 — the planned .swarm/observability/v1/ segment surface was superseded by the merged SQLite sink; the real surface is owned end-to-end by the observability-events-sqlite row)',
		canonicalRoot: 'planned',
		writerModules: [],
		writerCitations: ['no separate implementation — the #2047 segment design was superseded by the merged #2482 sink (src/db/observability-event-store.ts), registered on the observability-events-sqlite row (no duplicate writer registration)'],
		readerCitations: ['src/db/observability-event-store.ts queryObservabilityEvents — the real /swarm report reader'],
		schemaVersion: 'v1 per #2047 design (superseded by the #2482 envelope-row schema)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'superseded by #2482: MAX_OBSERVABILITY_EVENT_ROWS 50000 global DELETE-oldest + 16 KiB per-payload cap (src/db/observability-event-store.ts, owned by the observability-events-sqlite row)', scope: 'global', citation: 'src/db/observability-event-store.ts' },
		readBound: { pattern: 'indexed', bound: 'superseded by #2482: deterministic indexed SELECTs with report LIMIT 5000', sync: false, citation: 'src/db/observability-event-store.ts' },
		lockModel: 'planned: cross-process safe rotation (superseded by SQLite WAL + group-commit)',
		crashBehavior: 'planned: deterministic segment recovery (superseded by WAL auto-recovery + in-table quarantine)',
		closePolicy: 'superseded by #2482: rows live in swarm.db (archived+cleaned by the project-db row)',
		resetPolicy: 'planned',
		legacyCompatibility: 'legacy streams migrate per #2487',
		healthSignal: 'planned loss/coverage health (superseded by observability_sink_health counters)',
		owner: '#2482 (superseding implementation); #2047 (original plan)',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Superseded by the merged #2482 SQLite observability sink: the planned .swarm/observability/v1/ segment surface was never implemented — the real surface is swarm.db table observability_event with a 50000-row global DELETE retention and 16 KiB per-payload cap (src/db/observability-event-store.ts), owned end-to-end by the observability-events-sqlite row; this row records the supersession (no duplicate row, no unregistered writer).',
		},
	},
	{
		id: 'planned-rebuildable-index',
		category: 9,
		pathGrammar:
			'swarm.db table observability_event idx_obs_event_* indexes (issue #2482 — the planned separate derived index was superseded by in-table indexes + /swarm report, owned by the observability-events-sqlite row)',
		canonicalRoot: 'planned',
		writerModules: [],
		writerCitations: ['no separate implementation — the #2048 derived-index design was superseded by the merged #2482 in-table indexes (src/db/observability-event-store.ts), registered on the observability-events-sqlite row (no duplicate writer registration)'],
		readerCitations: ['src/commands/report.ts handleReportCommand — the real /swarm report consumer'],
		schemaVersion: 'index schema per #2048 (superseded by the #2482 in-table indexes)',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'superseded by #2482: indexed columns on a 50000-row-retention table (src/db/observability-event-store.ts, owned by the observability-events-sqlite row)', scope: 'global', citation: 'src/db/observability-event-store.ts' },
		readBound: { pattern: 'indexed', bound: 'superseded by #2482: indexed-column lookups with report queries LIMIT 5000', sync: true, citation: 'src/db/observability-event-store.ts' },
		lockModel: 'planned',
		crashBehavior: 'planned: corrupt index rebuilds from segments (superseded: the index IS the table)',
		closePolicy: 'superseded by #2482: never authoritative — rows live in swarm.db (project-db row lifecycle)',
		resetPolicy: 'rebuildable by deletion',
		legacyCompatibility: 'n/a',
		healthSignal: 'planned coverage metrics (superseded by observability_sink_health counters)',
		owner: '#2482 (superseding implementation); #2048 (original plan)',
		disposition: {
			kind: 'not-a-defect',
			proof:
				'Superseded by the merged #2482 SQLite observability sink: the planned separate derived index was never implemented — the real surface is the in-table idx_obs_event_* indexes with LIMIT-bounded report queries (src/db/observability-event-store.ts), owned end-to-end by the observability-events-sqlite row; this row records the supersession (no duplicate row, no unregistered writer).',
		},
	},
	{
		id: 'otlp-export-spool',
		category: 3,
		pathGrammar: '.swarm/otlp-export/ (spool.jsonl + state.json; opt-in, absent unless enabled)',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/observability/otlp-exporter.ts'],
		writerCitations: [
			'src/observability/otlp-exporter.ts:434 appendSpoolRecord — byte-capped rewrite with drop-oldest',
			'src/observability/otlp-exporter.ts:381 persistState — throttled atomic state write',
		],
		readerCitations: [
			'src/observability/otlp-exporter.ts:403 readSpoolLines — flush-bounded read, sync',
			'src/observability/otlp-exporter.ts:1004 readOtlpExporterHealth — health/report read, sync',
		],
		schemaVersion: 'spool record v1 / state v1 (SPOOL_RECORD_VERSION/STATE_VERSION; mapping versions pinned separately #2029)',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: { bound: 'spoolMaxBytes (default 1 MiB, min 16 KiB) drop-oldest + spoolMaxAgeMs (default 24h) age sweep with terminal drop reasons (schema.ts observability.export); MAX_SPOOL_LINES_PER_FLUSH 2048; MAX_FLUSH_ITERATIONS 100', scope: 'global', citation: 'src/observability/otlp-exporter.ts:368-407' },
		readBound: { pattern: 'line-bounded', bound: 'flush reads at most MAX_SPOOL_LINES_PER_FLUSH lines + health stat', sync: true, citation: 'src/observability/otlp-exporter.ts:596-599' },
		lockModel: 'single-flight flush promise (in-process); drop-oldest rewrites are whole-file atomic',
		crashBehavior: 'spool survives crash; unshipped records replay after re-registration (restart replay); shipped-batch removal happens only after a 2xx',
		closePolicy: 'untouched',
		closeArrayMembership: { 'otlp-export': 'neither' },
		resetPolicy: 'not reset',
		legacyCompatibility: 'n/a',
		healthSignal: '/swarm report **OTLP export** section: state, mapping version, spooled records/bytes, accepted/exported/retried/dropped-by-reason, circuitOpen (src/commands/report.ts)',
		owner: '#2485',
		disposition: { kind: 'retain-by-design', citation: 'Opt-in bounded export spool: byte+age budgets with drop-oldest terminal reasons (src/observability/otlp-exporter.ts:368-407), privacy-filtered BEFORE append (no raw payload ever spooled, :773-781), restart replay by design (#2485).' },
	},
	{
		id: 'training-vault',
		category: 3,
		pathGrammar: '.swarm/training/v1/{consent.json,vault/records.jsonl,vault/quarantine.jsonl,tombstones.jsonl,health.json,pending-op.json}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/training/consent.ts', 'src/training/vault.ts'],
		writerCitations: [
			'src/training/consent.ts:148 (grantTrainingConsent — consent.json)',
			'src/training/vault.ts:353 (appendTrainingVaultRecord — records.jsonl, only consented path)',
			'src/training/vault.ts:842 purgeTrainingVaultContent — withdrawal rewrite + tombstones',
		],
		readerCitations: [
			'/swarm dataset export — deterministic reads via previewTrainingExport (src/training/exporter.ts)',
			'/swarm dataset withdraw — revocation reads (src/commands/dataset.ts)',
		],
		schemaVersion: 'consent v1 / vault record v1 / tombstone v1 (zod-strict, src/training)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'consent-clamped: max 1 GiB / 250k records / 30 days (TRAINING_QUOTA_CEILINGS); capture stops with typed reason at cap — never evicts unexpired records; tombstones never deleted; disk floor max(2 GiB, 10% volume)', scope: 'global', citation: 'src/training/vault.ts:353 (appendTrainingVaultRecord gates)' },
		readBound: { pattern: 'indexed', bound: 'consent-gated reads only; corrupt items quarantined with typed reason', sync: false, citation: 'src/training/vault.ts (readTrainingVault quarantine)' },
		lockModel: 'single-writer per project; synchronous append critical section; atomic rewrites via atomicWriteSwarmFileSync',
		crashBehavior: 'torn tail line tolerated — read path quarantines it as malformed_json, never silently included',
		closePolicy: 'withdrawal physically empties records.jsonl, appends a durable tombstone, revokes controlled exports (REVOKED.json)',
		resetPolicy: 'consent revocation stops capture immediately; purge is the confirmed withdraw step',
		legacyCompatibility: 'n/a (new tree)',
		healthSignal: 'training_vault_health telemetry (counts-only: project_ref, reason, count) + health.json stop reasons',
		owner: '#2486',
		disposition: { kind: 'retain-by-design', issue: 2486, citation: 'src/training/vault.ts:353', note: 'Consented training vault delivered by #2486 (D7): consent-bound capture, quota/disk stop reasons, corrupt quarantine, withdrawal tombstones.' },
	},
	{
		id: 'training-exports',
		category: 3,
		pathGrammar: '.swarm/training/v1/exports/<export-id>/{records.jsonl,train.jsonl,validation.jsonl,manifest.json,REVOKED.json}',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/training/exporter.ts'],
		writerCitations: [
			'src/training/exporter.ts:342 (executeTrainingExport — confirm-token gated, deterministic bundle)',
			'src/training/exporter.ts:286 (issueTrainingConfirmToken — single-slot pending-op.json)',
		],
		readerCitations: ['dataset consumers read the manifest checksums; withdrawal writes REVOKED.json (src/training/vault.ts)'],
		schemaVersion: 'export bundle v1 (manifest with sha256 checksums, echoed filters, session-coherent split)',
		stateClass: 'governed-content',
		privacyClass: 'content',
		writeLimits: { bound: 'max 20 exports / 1 GiB total / 30 days (TRAINING_EXPORT_QUOTA_CEILINGS); identical re-export idempotent', scope: 'global', citation: 'src/training/exporter.ts:342 (executeTrainingExport quota gate)' },
		readBound: { pattern: 'indexed', bound: 'deterministic: identical vault + filters produce byte-identical bundles', sync: false, citation: 'buildTrainingExportBundle (canonical sorted-key JSON)' },
		lockModel: 'single-writer per project; atomic file writes',
		crashBehavior: 'bundle files written atomically; a partial bundle is re-exportable idempotently (same export id)',
		closePolicy: 'withdrawal writes a REVOKED.json revocation manifest into every controlled export',
		resetPolicy: 'withdrawn with the vault (tombstone references revoked export ids)',
		legacyCompatibility: 'n/a (new tree)',
		healthSignal: 'training_vault_health (export stop/quota reasons)',
		owner: '#2486',
		disposition: { kind: 'retain-by-design', issue: 2486, citation: 'src/training/exporter.ts:342', note: 'Governed dataset export delivered by #2486 (D7): preview + confirm token, deterministic bundle with manifest checksums and session-coherent split.' },
	},
	{
		id: 'planned-legacy-retirement',
		category: 9,
		pathGrammar: 'retention-owned issue #2487 legacy compatibility program (independent production-source census plus tagged ownership rows)',
		canonicalRoot: 'planned',
		writerModules: [],
		writerCitations: ['no runtime writer — issue2487Legacy metadata names the production source symbols and ownership evidence; scripts/repro-2487-parity-entry.ts exercises the SQLite/file-shadow parity paths'],
		readerCitations: ['scripts/repro-2487-parity-entry.ts exercises bounded close/reopen queries for the observability sink, plan ledger, and coordination store'],
		schemaVersion: 'issue-2487 compatibility metadata v1',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'no runtime state; program metadata is version-controlled and parity fixtures are bounded by the harness', scope: 'global', citation: 'scripts/repro-2487-parity-entry.ts' },
		readBound: { pattern: 'indexed', bound: 'the parity harness uses bounded fixture stores and indexed SQLite queries across close/reopen cycles', sync: true, citation: 'scripts/repro-2487-parity-entry.ts' },
		lockModel: 'not applicable — no runtime mutable state',
		crashBehavior: 'not applicable — the compatibility program creates no project artifact',
		closePolicy: 'not applicable — source rows retain their own close policy',
		resetPolicy: 'not applicable',
		legacyCompatibility: 'the independent production-source census names every issue-2487 legacy path; each census entry must have matching retention metadata and a compatibility row, so removing a tag or row cannot hide a reachable source',
		healthSignal: 'check:issue-2487-compatibility result',
		owner: 'this-gate',
		disposition: { kind: 'not-a-defect', proof: 'The program has no runtime writer. Its code-defined census is independently scanned against production symbols, and the compatibility checker fails if metadata, a row, or a retirement tag is omitted while the source remains reachable.' },
	},
	{
		id: 'observability-cohorts',
		category: 1,
		pathGrammar: '.swarm/observability/cohorts/<epoch-ms>-<12-hex>.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/services/task-cohort.ts'],
		writerCitations: [
			'src/services/task-cohort.ts:179 persistSnapshotManifest — writeFileSync after mkdirSync (:190), FIFO trim unlinkSync (:212)',
		],
		readerCitations: [
			'operator inspection only — the report renders from the in-memory snapshot; persisted manifests are provenance evidence (docs/execution-attempt-tracing.md §3)',
		],
		schemaVersion: 'cohort manifest v1 (capturedAt, count, strata, manifests[], tasks[])',
		stateClass: 'derived-rebuildable',
		privacyClass: 'metadata',
		writeLimits: { bound: 'FIFO 20 files (COHORT_MANIFEST_RETENTION); one write per snapshot with a directory; each file is one bounded JSON of the snapshot population', scope: 'global', citation: 'src/services/task-cohort.ts:212' },
		readBound: { pattern: 'indexed', bound: 'single-file reads by exact name; no directory scans beyond the FIFO trim', sync: true, citation: 'src/services/task-cohort.ts:206' },
		lockModel: 'none — file names are content-addressed (epoch + manifest digest suffix), concurrent snapshots write distinct files',
		crashBehavior: 'a torn manifest write is orphaned garbage collected by the FIFO trim on a later snapshot; write failures are warn-only and never propagate into the report path',
		closePolicy: 'not in the close/archive set — provenance evidence outlives the session it describes (bounded by FIFO)',
		resetPolicy: 'reset-session does not touch it; FIFO retention is the only removal path',
		legacyCompatibility: 'n/a (new tree)',
		healthSignal: 'manifest persistence failures are warn-logged (warn-only, task-cohort.ts persistSnapshotManifest catch)',
		owner: '#2676',
		disposition: { kind: 'retain-by-design', issue: 2676, citation: 'src/services/task-cohort.ts:179', note: 'Frozen cohort manifests delivered by #2676 (D16): snapshot-bound provenance (trigger/WAL/event/host-status digests) with FIFO-bounded retention; the report renders from the in-memory snapshot, so the store is evidence, not authority.' },
	},
	{
		id: 'stage-b-dispatch-bindings',
		category: 2,
		pathGrammar: '.swarm/stage-b-dispatch-bindings/<sha256(sessionID).slice(0,24)>/<callID>.json',
		canonicalRoot: 'project-swarm',
		writerModules: ['src/background/stage-b-dispatch-binding-store.ts'],
		writerCitations: [
			'src/background/stage-b-dispatch-binding-store.ts recordStageBDispatchBindings — atomic temp+rename of one bounded JSON per (sessionID, callID); delete via rmSync force (issue #2829 durable twin of stageBDispatchGenerationsByCallID)',
		],
		readerCitations: [
			'src/background/stage-b-dispatch-binding-store.ts readStageBDispatchBindings — single indexed file, openSync(O_NOFOLLOW)+fstatSync 64KB cap, identity+TTL+per-entry shape validation, fail-closed to null',
		],
		schemaVersion: 'stage-b binding v1 (schemaVersion, sessionID, callID, recordedAt, bindings[])',
		stateClass: 'operational',
		privacyClass: 'metadata',
		writeLimits: {
			bound: 'per-session-dir file cap 128 enforced at every write on the owning dir; 128-session-dir LRU ceiling enforced the moment a write sees it exceeded; empty session dirs are garbage-collected during prune (rmdir only on a truly empty dir — an in-flight .tmp guards it), so the ceiling tracks live dirs and a finished session leaves nothing behind; 24h TTL prune also collects crashed .tmp leftovers; both path components validated single segments (no nesting)',
			scope: 'global',
			citation: 'src/background/stage-b-dispatch-binding-store.ts MAX_STAGE_B_BINDING_FILES_PER_SESSION_DIR/MAX_STAGE_B_BINDING_SESSION_DIRS/STAGE_B_BINDING_TTL_MS + record-path cap check',
		},
		readBound: { pattern: 'indexed', bound: 'single bounded JSON ≤64KB', sync: true, citation: 'src/background/stage-b-dispatch-binding-store.ts readStageBDispatchBindings' },
		lockModel: 'in-process bound enforcement (invariant 8 pattern); single writer per (sessionID, callID), last-write-wins is correct (re-dispatch replaces the binding)',
		crashBehavior: 'atomic temp+rename — a torn write leaves the old complete record or no new one; any partial record fails the validated read closed to null (today’s unbound drop)',
		closePolicy: 'not in the close/archive set — fencing tokens outlive the session they fence',
		closeArrayMembership: {
			'stage-b-dispatch-bindings': 'neither',
		},
		resetPolicy: 'reset removes the whole tree recursively (summaries/ pattern, reset.ts); reset-session removes the invoking session’s subtree (path derivation single-sourced from the store module)',
		legacyCompatibility: 'n/a (new tree)',
		healthSignal: 'dispatch-time persistence failures are non-fatal but ALWAYS-VISIBLE (criticalWarn; the in-memory map remains the primary fence)',
		owner: '#2829',
		disposition: { kind: 'retain-by-design', issue: 2829, citation: 'src/background/stage-b-dispatch-binding-store.ts:1', note: 'Durable twin of the Stage B dispatch-generation fencing token (#2817 option (b)): records only what the in-memory map already records; reconstruction feeds the UNCHANGED expectedGeneration fence; bounded by per-dir cap + session-dir LRU (empty dirs GC’d on prune) + TTL.' },
	},
	];

/**
 * Issue #1534 guardrail — FROZEN allowlist. Artifacts already wired into
 * close.ts's `ARCHIVE_ARTIFACTS` / `ACTIVE_STATE_TO_CLEAN` on the day the
 * close-lifecycle coherence gate landed, for which no registry row names the
 * file. These are NOT the #1534 defect class: their close lifecycle IS wired
 * (that is why they appear in the arrays at all) — they are a pre-existing
 * registry-GRANULARITY gap, recorded rather than silently tolerated.
 *
 * This list may only SHRINK. A newly added close.ts artifact must be declared
 * in some row's `closeArrayMembership`; adding it here instead re-opens
 * exactly the hole the gate exists to close.
 * `tests/unit/scripts/check-retention-close-lifecycle.test.ts` pins its
 * contents so growth is a test failure, not a silent edit.
 */
export const CLOSE_ARTIFACTS_WITHOUT_REGISTRY_ROW: readonly string[] =
	Object.freeze([
		// Written by src/commands/close.ts itself (close-lessons harvest) and read
		// back by src/commands/registry.ts; archived, never cleaned. Recommendation:
		// give it a row under a future observability-registry pass.
		'close-lessons.md',
	]);

/**
 * Issue #1534 guardrail — FROZEN, and EMPTY by design. Flat `.swarm/` SQLite
 * artifacts permitted to declare a `closeArrayMembership` other than
 * `archive+clean`.
 *
 * Without this rule an author could reintroduce sub-defect (a) verbatim by
 * declaring a new `.swarm/*.sqlite` as `neither`: the declaration would match
 * close.ts (which indeed does nothing with it), and the VACUUM-INTO and
 * handle-close rules would never fire because they key on real array
 * membership. A WAL-mode database left on disk across `/swarm close` is the
 * exact orphaning #1534 was about, so the honest way to have one is an entry
 * here with a reason — reviewed — not a quiet `neither`.
 *
 * Empty today: `.swarm/` holds exactly two SQLite artifacts, `swarm.db` and
 * `repo-memory.sqlite`, and both are `archive+clean`.
 * (`.swarm/memory/memory.db` is not a flat `.swarm/` file and is out of scope.)
 */
export const SQLITE_ARTIFACTS_EXEMPT_FROM_ARCHIVE_CLEAN: Readonly<
	Record<string, string>
> = Object.freeze({});

/**
 * Issue #1534 guardrail. `project-swarm` rows whose `pathGrammar` legitimately
 * does NOT begin with `.swarm/` because the root is indirected through a
 * configurable store location. Without this closed list, a future author could
 * dodge the `closeArrayMembership` requirement by writing a prose-y
 * `pathGrammar` that names no `.swarm/<file>` token.
 */
export const PROJECT_SWARM_ROWS_WITH_INDIRECT_ROOT: readonly string[] =
	Object.freeze([
		'recommendation-ledger',
		'curation-proposals',
		// issue #2480: swarm.db table rows — the physical artifact (swarm.db) is
		// owned and lifecycle-declared by the project-db row; these rows own the
		// logical tables and the cold-archived legacy files inside them.
		'insight-candidates',
		// issue #2482: same indirection — observability tables inside swarm.db;
		// the legacy telemetry.jsonl stays live (owned by telemetry-jsonl) and
		// is imported incrementally, never renamed.
		'observability-events-sqlite',
		'drift-reports',
		'doc-drift-signals',
	]);

/**
 * Modules that physically contain write calls but own NO durable stream:
 * they are plumbing executing on behalf of row-owning caller modules. The
 * coverage ratchet accepts a module only here (with a reason) or in some
 * row's writerModules — never silently.
 */
export const EXEMPT_WRITER_MODULES: Readonly<Record<string, string>> = Object.freeze({
	'src/utils/atomic-write.ts': 'canonical atomic-write helper — callers own the streams (issue #2035)',
	'src/utils/bun-compat.ts': 'bunWrite Node-fallback helper — callers own the streams',
	'src/evidence/task-file.ts': 'atomic-write adapter for evidence/{taskId}.json — rows task-workflow-evidence/council-evidence-files own the stream',
	'src/evidence/immutable-store.ts': 'writeImmutableArtifact executes on behalf of the evaluation-store row owners',
	'src/workflow/workflow-wal-file.ts': 'WAL write helper — the workflow-wal-dirs row owns the streams',
	'src/db/sqlite-loader.ts': 'bun:sqlite/node:sqlite loader (issue #1873) — DB rows own the streams',
	'src/memory/jsonl-migration.ts': 'legacy JSONL→SQLite migration executor — memory-sqlite row owns the destination',
	'src/retention/jsonl-cap.ts': 'shared retention plumbing (appendCappedJsonl/readTailJsonl, issue #2483 §1) — callers own the streams; their rows carry the cap citations',
	'src/evaluation/retrieval-quality.ts': 'temporary bounded evaluation artifacts under os.tmpdir — always removed in finally and never durable project state',
	'src/epic/residue-commit.ts': 'Epic residue-commit --pathspec-from-file input: one transient file under the git dir (git rev-parse --git-path), removed in finally — never durable project state, no reader',
	'src/index.ts': 'bootstrap-root redirect advisory record (#2679): one bounded best-effort .swarm/advisories/bootstrap-root-redirect.json per redirected boot, surfaced through the /swarm diagnose advisory buffer (the raw console leg was removed in issue #3405) — no durable stream, no reader, never enumerated',
});

/** Sequence window for fix-in-issue dispositions (issue #2036 amendment clause). */
/** Schema version of the registry data structure itself (not per-row stream schemas). */
export const RETENTION_REGISTRY_SCHEMA_VERSION = 1;

export const RETENTION_ISSUE_SEQUENCE = {
	first: 2029,
	last: 2051,
	/**
	 * Sequence-amendment issues opened under #2036's amendment clause (residual
	 * unowned streams). Append new amendment issue numbers here as they are
	 * opened — the check validates fix-in-issue against this list.
	 *
	 * #2483 note: #2309's scope was CLOSED by #2483 (every #2309 row is
	 * re-dispositioned there; the checker's RESOLVED_SCOPE_ISSUES rung rejects
	 * any NEW fix-in-issue naming it). #2483 itself is deliberately NOT an
	 * amendment — its registry work landed, not deferred. #2485/#2486/#2487 are
	 * the open roadmap follow-ups that inherited the planned OTLP-export,
	 * training-vault, and legacy-retirement rows from the closed #2049/#2050/
	 * #2051 sequence slots.
	 */
	amendments: [2309, 2485, 2486, 2487] as readonly number[],
} as const;

export function getRetentionRow(id: string): RetentionRow | undefined {
	return RETENTION_REGISTRY.find((row) => row.id === id);
}

export function listRetentionWriterModules(): string[] {
	const modules = new Set<string>();
	for (const row of RETENTION_REGISTRY) {
		for (const m of row.writerModules) modules.add(m);
	}
	for (const m of Object.keys(EXEMPT_WRITER_MODULES)) modules.add(m);
	return [...modules].sort();
}

export const DISPOSITION_FORBIDDEN_STRINGS = [
	'TBD',
	// 'defer' matches both 'defer' and 'deferred' (substring scan)
	'defer',
	'unknown',
	'future issue',
] as const;

export const RETENTION_REGISTRY_SUMMARY = {
	rowCount: RETENTION_REGISTRY.length,
	writerModuleCount: listRetentionWriterModules().length,
	fixInIssue: RETENTION_REGISTRY.filter((r) => r.disposition.kind === 'fix-in-issue').length,
	retainByDesign: RETENTION_REGISTRY.filter((r) => r.disposition.kind === 'retain-by-design').length,
	notADefect: RETENTION_REGISTRY.filter((r) => r.disposition.kind === 'not-a-defect').length,
} as const;
