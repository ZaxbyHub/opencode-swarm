import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
	DISPOSITION_FORBIDDEN_STRINGS,
	EXEMPT_WRITER_MODULES,
	RETENTION_ISSUE_SEQUENCE,
	RETENTION_REGISTRY,
	RETENTION_REGISTRY_SCHEMA_VERSION,
	RETENTION_REGISTRY_SUMMARY,
	type RetentionRow,
} from '../../../scripts/retention-registry.data';

/**
 * Row-data validation for the #2036 retention registry: completeness,
 * disposition legality, sequence-window bounds, and the no-waiver rule.
 * The doc-coherence contract is covered by retention-registry-doc.test.ts;
 * the fixture-tree enumerator behavior by check-retention-registry.test.ts.
 */

const REQUIRED_STRING_FIELDS = [
	'schemaVersion',
	'lockModel',
	'crashBehavior',
	'closePolicy',
	'resetPolicy',
	'legacyCompatibility',
	'healthSignal',
	'owner',
] as const;

function rows(): RetentionRow[] {
	return RETENTION_REGISTRY as RetentionRow[];
}

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');

function sourceLines(relativePath: string): string[] {
	return readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8').split(
		/\r?\n/,
	);
}

function lineOf(lines: string[], pattern: RegExp): number {
	const index = lines.findIndex((line) => pattern.test(line));
	if (index < 0) throw new Error(`missing source anchor ${pattern}`);
	return index + 1;
}

function lineOfAfter(
	lines: string[],
	startLine: number,
	pattern: RegExp,
): number {
	const index = lines
		.slice(startLine - 1)
		.findIndex((line) => pattern.test(line));
	if (index < 0)
		throw new Error(`missing source anchor ${pattern} after ${startLine}`);
	return startLine + index;
}

describe('retention registry rows — shape completeness', () => {
	test('registry data schema version is pinned', () => {
		expect(RETENTION_REGISTRY_SCHEMA_VERSION).toBe(1);
	});

	test('registry is non-empty and summary matches the data', () => {
		expect(RETENTION_REGISTRY.length).toBeGreaterThan(50);
		expect(RETENTION_REGISTRY_SUMMARY.rowCount).toBe(RETENTION_REGISTRY.length);
		const byKind = (kind: string) =>
			RETENTION_REGISTRY.filter((r) => r.disposition.kind === kind).length;
		expect(RETENTION_REGISTRY_SUMMARY.fixInIssue).toBe(byKind('fix-in-issue'));
		expect(RETENTION_REGISTRY_SUMMARY.retainByDesign).toBe(
			byKind('retain-by-design'),
		);
		expect(RETENTION_REGISTRY_SUMMARY.notADefect).toBe(byKind('not-a-defect'));
	});

	test('row ids are unique non-empty slugs', () => {
		const ids = new Set<string>();
		for (const row of rows()) {
			expect(row.id).toBeTruthy();
			expect(ids.has(row.id)).toBe(false);
			ids.add(row.id);
		}
	});

	test('every row carries all required string fields and citation arrays', () => {
		const violations: string[] = [];
		for (const row of rows()) {
			for (const field of REQUIRED_STRING_FIELDS) {
				if (String(row[field]).trim().length === 0) {
					violations.push(`${row.id}: field "${field}" is empty`);
				}
			}
			if (row.pathGrammar.trim().length === 0)
				violations.push(`${row.id}: pathGrammar empty`);
			if (row.category < 1 || row.category > 9)
				violations.push(`${row.id}: category out of range`);
			if (row.canonicalRoot !== 'planned') {
				if (row.writerModules.length === 0)
					violations.push(`${row.id}: no writerModules`);
				if (row.writerCitations.length === 0)
					violations.push(`${row.id}: no writerCitations`);
			}
			if (row.writeLimits.bound.trim().length === 0)
				violations.push(`${row.id}: writeLimits.bound empty`);
			if (row.writeLimits.citation.trim().length === 0)
				violations.push(`${row.id}: writeLimits.citation empty`);
			if (row.readBound.pattern.trim().length === 0)
				violations.push(`${row.id}: readBound.pattern empty`);
			if (row.readBound.bound.trim().length === 0)
				violations.push(`${row.id}: readBound.bound empty`);
			if (row.readBound.citation.trim().length === 0)
				violations.push(`${row.id}: readBound.citation empty`);
		}
		expect(violations).toEqual([]);
	});

	test('planned rows (category 9) declare no writer modules', () => {
		for (const row of rows()) {
			if (row.category === 9) {
				expect(row.canonicalRoot).toBe('planned');
				expect(row.writerModules).toHaveLength(0);
			}
		}
	});
});

describe('retention registry rows — disposition rules (issue #2036)', () => {
	test('every disposition is one of the three allowed kinds', () => {
		const allowed = new Set([
			'fix-in-issue',
			'retain-by-design',
			'not-a-defect',
		]);
		for (const row of rows()) {
			expect(allowed.has(row.disposition.kind)).toBe(true);
		}
	});

	test('fix-in-issue dispositions reference the sequence window or an amendment issue', () => {
		const { first, last, amendments } = RETENTION_ISSUE_SEQUENCE;
		for (const row of rows()) {
			const d = row.disposition;
			if (d.kind !== 'fix-in-issue') continue;
			expect(d.issue).toBeGreaterThanOrEqual(first);
			expect(d.issue <= last || amendments.includes(d.issue)).toBe(true);
			expect(d.note.trim().length).toBeGreaterThan(0);
		}
	});

	test('retain-by-design and not-a-defect dispositions carry citations/proofs', () => {
		for (const row of rows()) {
			const d = row.disposition;
			if (d.kind === 'retain-by-design') {
				expect(d.citation.trim().length).toBeGreaterThan(20);
			}
			if (d.kind === 'not-a-defect') {
				expect(d.proof.trim().length).toBeGreaterThan(20);
			}
		}
	});

	test('no row carries forbidden placeholder dispositions (no owner waiver)', () => {
		for (const row of rows()) {
			const texts: string[] = [];
			const d = row.disposition as unknown as Record<string, unknown>;
			for (const value of Object.values(d)) {
				if (typeof value === 'string') texts.push(value);
			}
			texts.push(row.writeLimits.bound);
			for (const forbidden of DISPOSITION_FORBIDDEN_STRINGS) {
				for (const text of texts) {
					expect(text.toLowerCase().includes(forbidden.toLowerCase())).toBe(
						false,
					);
				}
			}
		}
	});

	test('every verified-unbounded stream (scope none) is a fix-in-issue row', () => {
		for (const row of rows()) {
			if (row.writeLimits.scope === 'none') {
				expect(row.disposition.kind).toBe('fix-in-issue');
			}
		}
	});

	/**
	 * Issue #2038 recurrence guardrail, pinned at the DATA level: a per-key cap
	 * bounds one key's history, never the store, so a per-key row that still
	 * claims to be fine must say what makes its keyspace finite.
	 *
	 * NOTE ON WHAT THIS TEST DOES AND DOES NOT PROVE: this asserts against the
	 * registry data, so it does NOT fail if the rule is deleted from
	 * check-retention-registry.ts. The fail-on-removal property lives in
	 * tests/unit/scripts/check-retention-registry.test.ts
	 * ("per-key keyspace declaration"). This test's job is to keep the populated
	 * rows populated.
	 */
	test('every per-key row that is not fix-in-issue declares its keyspace bound', () => {
		const violations: string[] = [];
		for (const row of rows()) {
			if (row.writeLimits.scope !== 'per-key') continue;
			if (row.disposition.kind === 'fix-in-issue') continue;
			const declared = (row.writeLimits.keyspaceBound ?? '').trim();
			if (declared.length === 0) {
				violations.push(`${row.id}: writeLimits.keyspaceBound missing`);
				continue;
			}
			// A per-key cap is not an answer to "what bounds the keyspace" — it is
			// the thing the field exists to qualify.
			if (!/src\/[A-Za-z0-9._/-]+\.ts/.test(declared)) {
				violations.push(`${row.id}: keyspaceBound cites no source path`);
			}
		}
		expect(violations).toEqual([]);
	});

	test('the per-key rows the guardrail reclassified carry a compliant keyspace bound', () => {
		// Both were `not-a-defect` proved only by a per-key cap; the #2038 rule
		// reclassified them to fix-in-issue under #2309; #2483 then installed the
		// real bounds (global caps for test-history, the retention sweep for
		// pr-feedback-event-queues) and restored `not-a-defect`. The #2038
		// evidence lives on in the keyspaceBound prose, and the gate-level rule
		// (see check-retention-registry.test.ts "per-key keyspace declaration")
		// plus RESOLVED_SCOPE_ISSUES keep the hatch closed. If either is ever
		// re-dispositioned again, the keyspaceBound must still survive the gate.
		for (const id of ['test-history', 'pr-feedback-event-queues']) {
			const row = rows().find((candidate) => candidate.id === id);
			if (!row) throw new Error(`missing ${id} row`);
			expect(row.writeLimits.scope).toBe('per-key');
			expect(row.disposition.kind).toBe('not-a-defect');
			const declared = (row.writeLimits.keyspaceBound ?? '').trim();
			// The bound must name its enforcing source and must not declare the
			// keyspace non-finite (the #2038 admission).
			expect(/src\/[A-Za-z0-9._/-]+\.ts/.test(declared)).toBe(true);
			expect(declared).toContain('#2038');
			for (const pattern of [
				/\bunbounded\b/i,
				/\bno (?:hard |aggregate )?(?:global )?ceiling\b/i,
			]) {
				expect(pattern.test(declared)).toBe(false);
			}
		}
	});
});

describe('retention registry rows — coverage plumbing', () => {
	// F-010 (PR #4150 feedback): the scopes-family schemaVersion clause used
	// to carry a bare `:1978` continuation with no path in its own string —
	// unresolvable, skipped by check:registry-citations, and landing on a
	// blank line. The clause must cite a FILE-QUALIFIED range, and that range
	// must resolve to the v1-never-authorizes reader, so the exact old pin
	// fails here even though the citation gate cannot see it.
	test('scopes-family schemaVersion cites a file-qualified range on the v1-never-authorizes reader', () => {
		const row = rows().find((candidate) => candidate.id === 'scopes-family');
		if (!row) throw new Error('missing scopes-family row');
		const match =
			/v1 never authorizes: (src\/scope\/scope-persistence\.ts):(\d+)(?:-(\d+))?/.exec(
				row.schemaVersion,
			);
		expect(
			match,
			'the schemaVersion clause must cite src/scope/scope-persistence.ts with a line or line range (a bare :N is an unresolvable continuation the citation gate skips)',
		).not.toBeNull();
		if (!match) throw new Error('unreachable');
		const [, file, startRaw, endRaw] = match;
		const start = Number(startRaw);
		const end = endRaw ? Number(endRaw) : start;
		const span = sourceLines(file)
			.slice(start - 1, end)
			.join('\n');
		expect(
			span,
			'the cited span must carry the v1-never-authorizes claim',
		).toContain('v1 records never authorize');
		expect(
			span,
			'the cited span must carry the readScopeBindingFromDisk declaration',
		).toContain('export function readScopeBindingFromDisk');
	});

	test('background delegation citations track their live source anchors', () => {
		const row = rows().find(
			(candidate) => candidate.id === 'background-delegations-ledger',
		);
		if (!row) throw new Error('missing background-delegations-ledger row');

		const pending = sourceLines('src/background/pending-delegations.ts');
		const health = sourceLines('src/background/delegation-health.ts');
		const closeConstants = sourceLines('src/commands/close/constants.ts');
		const appendRecord = lineOf(pending, /^function appendRecord\(/);
		const firstMutation = lineOf(
			pending,
			/^export async function recordPendingDelegationDetailed\(/,
		);
		const lastMutation = lineOf(
			pending,
			/^export async function promoteDelegationFallback\(/,
		);
		const mutationCount = pending
			.slice(firstMutation - 1, lastMutation)
			.filter((line) =>
				/^export async function (?!read|list|scan|find)/.test(line),
			).length;
		const durableWriter = lineOf(pending, /^function writeDurableFileSync\(/);

		// Includes durable review lane budget exhaustion, the Z43 closeout
		// writers (retireOrphanedTerminalCloseout, noteTerminalCloseoutRedriveAttempt),
		// and the #4128 liveness-expiry writers (expireStaleTerminalAdvisories,
		// abandonUnclaimableCoderSettlements), and closeRecoveredCoderSettlement and
		// commitPreparedBackgroundAdvisoryOffers (#4331).
		expect(mutationCount).toBe(34);
		expect(row.writerCitations).toEqual([
			`src/background/pending-delegations.ts:${appendRecord} appendRecord — SQLite coordination event+state transaction with post-commit JSON projection`,
			`src/background/pending-delegations.ts:${durableWriter} writeDurableFileSync — fsync+rename-with-retry for legacy checkpoint/manifest/rolled-tail compatibility`,
		]);

		const readDelegations = lineOf(
			pending,
			/^export function readDelegations\(/,
		);
		const recoveryScan = lineOf(
			pending,
			/^export function scanDelegationsForRecovery\(/,
		);
		expect(row.readerCitations.slice(0, 2)).toEqual([
			`src/background/pending-delegations.ts:${readDelegations} readDelegations — SQLite authority with bounded legacy compatibility, sync`,
			`src/background/pending-delegations.ts:${recoveryScan} scanDelegationsForRecovery — strict, fails closed`,
		]);

		const checkpointInterface = lineOf(
			pending,
			/^export interface BackgroundDelegationCheckpoint/,
		);
		const manifestInterface = lineOf(
			pending,
			/^export interface BackgroundDelegationManifest/,
		);
		const checkpointSchema = lineOf(pending, /^const CheckpointSchema/);
		const checkpointVersion = lineOfAfter(
			pending,
			checkpointInterface,
			/^\s*schemaVersion: 1;/,
		);
		const manifestVersion = lineOfAfter(
			pending,
			manifestInterface,
			/^\s*schemaVersion: 1;/,
		);
		expect(row.schemaVersion).toBe(
			`RecordSchema schemaVersion 1|2|3|4; checkpoint/manifest literal 1 (:${checkpointVersion},:${manifestVersion},:${checkpointSchema})`,
		);

		const lowWater = lineOf(
			pending,
			/^export const DELEGATION_COMPACTION_LOW_WATER_BYTES/,
		);
		const highWater = lineOf(
			pending,
			/^export const DELEGATION_COMPACTION_HIGH_WATER_BYTES/,
		);
		const checkpointBytes = lineOf(
			pending,
			/^export const MAX_CHECKPOINT_BYTES/,
		);
		const checkpointRecords = lineOf(
			pending,
			/^export const MAX_CHECKPOINT_RECORDS/,
		);
		const tombstoneAge = lineOf(pending, /^export const TOMBSTONE_MIN_AGE_MS/);
		const recoveryBytes = lineOf(
			health,
			/^export const MAX_RECOVERY_LEDGER_BYTES/,
		);
		// The records hold prompts and results beside the ids (issue #4204).
		expect(row.privacyClass).toBe('mixed');
		expect(row.readBound.bound).toContain('MAX_RECOVERY_PROJECTION_BYTES');
		expect(row.writeLimits.bound).toBe(
			`compaction high-water 1 MiB / low 256 KiB (:${lowWater}-${highWater}); MAX_RECOVERY_LEDGER_BYTES 4 MiB (delegation-health.ts:${recoveryBytes}), for a marked projection of the rows MAX_RECOVERY_PROJECTION_BYTES 64 MiB; MAX_CHECKPOINT_BYTES 2 MiB / 2048 records (:${checkpointBytes},:${checkpointRecords}); TOMBSTONE_MIN_AGE 72 h (:${tombstoneAge})`,
		);
		expect(row.writeLimits.citation).toBe(
			`src/background/pending-delegations.ts:${lowWater}-${tombstoneAge}; src/background/delegation-health.ts:${recoveryBytes} (#2034)`,
		);

		const recoveryBoundComment = lineOf(
			pending,
			/Strict recovery bounds: for a tail or a history/,
		);
		const recoveryFallback = lineOf(
			pending,
			/^const MAX_RECOVERY_FALLBACK_BYTES/,
		);
		const legacyLoader = lineOf(pending, /^function loadLegacyLedger\(/);
		expect(row.readBound.citation).toBe(
			`src/background/pending-delegations.ts:${recoveryBoundComment}-${recoveryFallback},${legacyLoader}`,
		);

		const lockComment = lineOf(pending, /Lock \+ diagnostics identity/);
		const fallbackLock = lineOf(pending, /^const FALLBACK_LOCK_TASK/);
		expect(row.lockModel).toContain(`(:${lockComment}-${fallbackLock})`);
		const publicationStart = lineOf(
			pending,
			/Publication model \(issue #2034\)/,
		);
		const publicationEnd = lineOf(
			pending,
			/mismatch\), never on a legitimate crash window/,
		);
		expect(row.crashBehavior).toContain(
			`(:${publicationStart}-${publicationEnd})`,
		);
		expect(row.legacyCompatibility).toContain(`(:${legacyLoader})`);
		const legacyImport = lineOf(
			pending,
			/^function ensureDelegationCoordinationImported\(/,
		);
		expect(row.legacyCompatibility).toContain(`(:${legacyImport})`);

		const closeStart = lineOf(
			closeConstants,
			/Background-delegation durable store/,
		);
		const archiveStart = lineOf(
			closeConstants,
			/'background-delegations\.jsonl'/,
		);
		const archiveEnd = lineOf(
			closeConstants,
			/'background-delegations\.manifest\.json'/,
		);
		const closeEnd = lineOf(
			closeConstants,
			/'background-delegations-health\.json'/,
		);
		expect(row.closePolicy).toBe(
			`archived-only — ARCHIVE_ARTIFACTS (src/commands/close/constants.ts:${archiveStart}-${archiveEnd}); deliberately NOT cleaned (cross-session store; compaction is the bounded-retention mechanism, src/commands/close/constants.ts:${closeStart}-${closeEnd} docblock); the ledger is written from the rows, and checkpoint and manifest are removed, before swarm.db is unlinked; on a failure swarm.db is kept with a warning, and the closed plan and session state that the archive also has are removed from it, but if another session changed the plan after the archive, the plan and all session state stay and close warns (removeDatabaseAfterDelegationRefresh, clearKeptDatabase, #4204)`,
		);
		expect(row.disposition.kind).toBe('not-a-defect');
		if (row.disposition.kind === 'not-a-defect') {
			expect(row.disposition.proof).toContain(
				`src/background/pending-delegations.ts:${lowWater}-${tombstoneAge}; src/background/delegation-health.ts:${recoveryBytes}`,
			);
		}
	});

	test('exempt writer modules each state a reason', () => {
		for (const [modulePath, reason] of Object.entries(EXEMPT_WRITER_MODULES)) {
			expect(modulePath.startsWith('src/')).toBe(true);
			expect(reason.trim().length).toBeGreaterThan(10);
		}
	});

	test('no module is both exempt and a row writer', () => {
		const exempt = new Set(Object.keys(EXEMPT_WRITER_MODULES));
		for (const row of rows()) {
			for (const m of row.writerModules) {
				expect(exempt.has(m)).toBe(false);
			}
		}
	});

	test('exempt writer module keys use forward-slash src/ .ts paths', () => {
		for (const key of Object.keys(EXEMPT_WRITER_MODULES)) {
			expect(key.startsWith('src/')).toBe(true);
			expect(key.includes('\\')).toBe(false);
			expect(key.endsWith('.ts')).toBe(true);
		}
	});

	test('writer modules use forward-slash repo-relative paths under src/', () => {
		for (const row of rows()) {
			for (const m of row.writerModules) {
				expect(m.startsWith('src/')).toBe(true);
				expect(m.includes('\\')).toBe(false);
				expect(m.endsWith('.ts')).toBe(true);
			}
		}
	});
});
