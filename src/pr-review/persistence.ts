/**
 * PR-review workflow persistence adapter (issues #2385).
 *
 * The single atomic persistence boundary for PR-review workflow state, moved
 * from `src/hooks/pr-workflow-gate.ts` (region: state locks, CAS write,
 * bounded parsing, atomic JSON writes, safe-parent/identity assertions, path
 * helpers, in-memory caches). Every durable PR-review gate-state write goes
 * through this module; the recurrence sweep (issue #2385) forbids direct
 * writes to the state shape outside this boundary.
 *
 * Binding contract (issue #2385 plan, critic item 1): the owning gate binds
 * (a) its full Zod state codec via `bindPrReviewStateCodec` and (b) its
 * `_test_exports` object via `bindPrReviewPersistenceHooks`. Properties are
 * read at CALL time through the bound reference — never destructured at bind
 * time — so test-time property mutation and `resetTrackedStateCache` remain
 * fully visible. Defaults in `defaultPersistenceHooks` make the module usable
 * standalone and are what the gate resets seams back to.
 *
 * The recovery-salvage reader (`readPrWorkflowGateStateForRecovery`) remains
 * in the gate: it composes PR_FEEDBACK sub-schemas (gate-owned) and is a
 * read-only diagnostic built on these primitives.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ZodError } from 'zod';
import {
	deleteCoordinationState,
	findCoordinationStateByNamespacePrefix,
	getCoordinationState,
	getCoordinationStateRaw,
	importCoordinationOnce,
	transitionCoordinationState,
} from '../db/coordination-store.js';
import { appendCoreEventSync } from '../events/core-events.js';
import type { PrWorkflowGateState } from '../hooks/pr-workflow-gate.js';
import { validateSwarmPath } from '../hooks/utils.js';
import { canonicalRootKeyFresh } from '../utils/canonical-root.js';
import * as logger from '../utils/logger.js';

// ---------------------------------------------------------------------------
// Session identity / path helpers
// ---------------------------------------------------------------------------

export function normalizeSessionID(sessionID: string): string {
	const normalized = sessionID.trim();
	if (!normalized) {
		throw new Error('BLOCKED: PR workflow gate requires a non-empty sessionID');
	}
	return normalized;
}

export function prWorkflowSessionFileStem(sessionID: string): string {
	const normalized = normalizeSessionID(sessionID);
	const slug =
		normalized.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'session';
	const digest = createHash('sha256')
		.update(normalized)
		.digest('hex')
		.slice(0, 12);
	return `${slug}-${digest}`;
}

export const WORKFLOW_GATE_DIR = 'pr-workflow-gates';
const WORKFLOW_STATE_COORDINATION_PREFIX = 'pr-workflow.state';
const WORKFLOW_STATE_ENTITY_KEY = 'state';

export function workflowGateStateRelativePath(sessionID: string): string {
	return path.join(
		WORKFLOW_GATE_DIR,
		`${prWorkflowSessionFileStem(sessionID)}.json`,
	);
}

export function workflowGateStateLockRelativePath(sessionID: string): string {
	return path.join(
		WORKFLOW_GATE_DIR,
		`${prWorkflowSessionFileStem(sessionID)}.lock`,
	);
}

export function workflowCheckoutMutationLockRelativePath(): string {
	return path.join(WORKFLOW_GATE_DIR, 'checkout.lock');
}

export function workflowGateStatePath(
	directory: string,
	sessionID: string,
): string {
	return validateSwarmPath(directory, workflowGateStateRelativePath(sessionID));
}

function workflowGateStateImportedPath(
	directory: string,
	sessionID: string,
): string {
	return `${workflowGateStatePath(directory, sessionID)}.imported`;
}

function workflowGateStateProjectionMarkerPath(
	directory: string,
	sessionID: string,
): string {
	return `${workflowGateStatePath(directory, sessionID)}.sqlite-projection`;
}

function workflowGateStateCoordinationNamespace(sessionID: string): string {
	return `${WORKFLOW_STATE_COORDINATION_PREFIX}:${prWorkflowSessionFileStem(sessionID)}`;
}

function workflowGateStateLockPath(
	directory: string,
	sessionID: string,
): string {
	return validateSwarmPath(
		directory,
		workflowGateStateLockRelativePath(sessionID),
	);
}

function workflowCheckoutMutationLockPath(directory: string): string {
	return validateSwarmPath(
		directory,
		workflowCheckoutMutationLockRelativePath(),
	);
}

// ---------------------------------------------------------------------------
// Bounded caches + misc helpers
// ---------------------------------------------------------------------------

export const MAX_TRACKED_SESSIONS = 200;
/** Age at which the retention sweep deletes shadow files and their sidecars. */
export const WORKFLOW_GATE_SHADOW_RETENTION_DAYS = 30;
const MAX_COMPLETED_CHECKOUT_LOCK_OWNERS = 64;

const WINDOWS_RENAME_MAX_RETRIES = 3;
const RENAME_RETRY_DELAY_MS = 10;
const STATE_MUTATION_LOCK_MAX_ATTEMPTS = 50;
const STATE_MUTATION_LOCK_RETRY_DELAY_MS = 10;
const STATE_MUTATION_LOCK_UNINITIALIZED_STALE_MS = 30_000;
const SHADOW_FAILURE_LOG_COOLDOWN_MS = 60_000;
export const CHECKOUT_MUTATION_ACTION_TIMEOUT_MS = 5 * 60_000;

// Keep this bound aligned with coordination-store's MAX_PAYLOAD_CHARS. Raw
// recovery reads intentionally bypass that store's normal payload validator,
// so they must enforce the same cap before attempting JSON.parse themselves.
const MAX_COORDINATION_PAYLOAD_CHARS = 1_048_576;

export const trackedStatesByProjectSession = new Map<
	string,
	PrWorkflowPersistedStateBase
>();
const pendingStateMutationsByProjectSession = new Map<string, Promise<void>>();
const pendingCheckoutMutationsByProject = new Map<string, Promise<void>>();
const completedCheckoutLockOwners = new Map<string, string>();
/** Owner tokens of finished session mutations whose lock file is still there. */
const completedSessionLockOwners = new Set<string>();

interface SessionStateMutationLock {
	ownerToken: string;
	pid: number;
	createdAtMs: number;
}

export function isoNow(): string {
	return new Date().toISOString();
}

export function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sameBigIntFileIdentity(
	left: Pick<BigIntStats, 'dev' | 'ino'>,
	right: Pick<BigIntStats, 'dev' | 'ino'>,
): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

export function normalizeComparableFsPath(value: string): string {
	const normalized = path.normalize(path.resolve(value));
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function stateCacheKey(directory: string, sessionID: string): string {
	return `${canonicalRootKeyFresh(directory)}\u0000${normalizeSessionID(sessionID)}`;
}

export function rememberState<S extends PrWorkflowPersistedStateBase>(
	directory: string,
	state: S,
): void {
	const cacheKey = stateCacheKey(directory, state.sessionID);
	trackedStatesByProjectSession.delete(cacheKey);
	trackedStatesByProjectSession.set(cacheKey, state);
	while (trackedStatesByProjectSession.size > MAX_TRACKED_SESSIONS) {
		const oldestKey = trackedStatesByProjectSession.keys().next().value;
		if (!oldestKey) break;
		trackedStatesByProjectSession.delete(oldestKey);
	}
}

/** Drop one session's cached state (gate clear/abort paths). */
export function forgetTrackedPrWorkflowState(
	directory: string,
	sessionID: string,
): void {
	trackedStatesByProjectSession.delete(stateCacheKey(directory, sessionID));
}

/** Test reset: clear every in-process persistence cache/queue. */
export function resetPrReviewPersistenceCaches(): void {
	trackedStatesByProjectSession.clear();
	pendingStateMutationsByProjectSession.clear();
	pendingCheckoutMutationsByProject.clear();
	completedCheckoutLockOwners.clear();
	completedSessionLockOwners.clear();
	shadowFailureLoggedAt.clear();
}

// ---------------------------------------------------------------------------
// Bindable hooks (call-time reads; the gate binds its `_test_exports`)
// ---------------------------------------------------------------------------

export interface PrReviewPersistenceHooks {
	nowMs: () => number;
	isProcessAlive: (pid: number) => boolean;
	openCheckoutLock: (lockPath: string) => ReturnType<typeof fsp.open>;
	removeCheckoutLock: (lockPath: string) => Promise<void>;
	openSessionStateLock: (lockPath: string) => ReturnType<typeof fsp.open>;
	removeSessionStateLock: (lockPath: string) => Promise<void>;
	checkoutMutationActionTimeoutMs: number;
	rename: (from: string, to: string) => Promise<void>;
	beforeSessionStateLockWrite?: () => Promise<void>;
	beforeCheckoutLockWrite?: () => Promise<void>;
	beforeSafeDirectoryCreate?: (
		parentPath: string,
		nextPath: string,
	) => Promise<void>;
	beforeAtomicTempWrite?: () => Promise<void>;
	beforeAtomicRename?: () => Promise<void>;
	/** Test-only interleave point immediately before terminal CAS deletion. */
	beforeTerminalizationDelete?: () => Promise<void>;
	/** Test-only unlink seam for partial-shadow cleanup recovery tests. */
	removeShadowProjection?: (filePath: string) => Promise<void>;
}

function defaultIsProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Permission errors prove the process exists. Unknown errors fail closed.
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

export const defaultPersistenceHooks: PrReviewPersistenceHooks = {
	nowMs: () => Date.now(),
	isProcessAlive: defaultIsProcessAlive,
	openCheckoutLock: (lockPath) => fsp.open(lockPath, 'wx'),
	removeCheckoutLock: (lockPath) => fsp.rm(lockPath),
	openSessionStateLock: (lockPath) => fsp.open(lockPath, 'wx'),
	removeSessionStateLock: (lockPath) => fsp.rm(lockPath),
	checkoutMutationActionTimeoutMs: CHECKOUT_MUTATION_ACTION_TIMEOUT_MS,
	rename: (from, to) => fsp.rename(from, to),
};

let hooks: PrReviewPersistenceHooks = defaultPersistenceHooks;

/**
 * Bind the persistence seam. The gate passes its `_test_exports` object (same
 * reference) so property mutation by tests is read at call time.
 */
export function bindPrReviewPersistenceHooks(
	nextHooks: PrReviewPersistenceHooks,
): void {
	hooks = nextHooks;
}

// ---------------------------------------------------------------------------
// Bindable state codec (bounded schema parsing)
// ---------------------------------------------------------------------------

/** Structural minimum the CAS machinery relies on. */
export interface PrWorkflowPersistedStateBase {
	schemaVersion: number;
	revision: number;
	sessionID: string;
	workflowInstanceId?: string;
	/**
	 * #3231: append-generation CAS machinery (like `revision`, owned by this
	 * module — NOT a registered observability field). The no-bump append
	 * path advances it on every accepted append and rejects a payload whose
	 * generation differs from the durable row's; every state-machine write
	 * carries it durable-wins. Optional both ways: older rows omit it, older
	 * binaries pass it through untouched.
	 */
	observabilityRevision?: number;
}

export interface PrReviewStateCodec<S extends PrWorkflowPersistedStateBase> {
	safeParse: (
		data: unknown,
	) => { success: true; data: S } | { success: false; error: ZodError };
	parse: (data: unknown) => S;
}

let codec: PrReviewStateCodec<PrWorkflowPersistedStateBase> | undefined;

/**
 * Issue #3199: observability-only state fields (the PR-review rejection
 * journals and the skill-contract advisory list). State-machine writes take
 * these fields from the DURABLE state instead of the caller's snapshot, so a
 * snapshot that predates an observability append can neither clobber appended
 * entries nor resurrect cleared ones. Write ownership: the dedicated no-bump
 * append path (`appendObservabilityStateWhileLocked`, runtime-enforced to
 * change only these fields plus `updatedAt`) and two sanctioned state-machine
 * exceptions — activation's CREATE write seeds `skillContractAdvisories` on a
 * row that does not exist yet (the merge is inert with no durable state), and
 * workflow-instance-replacement writes (e.g. the PR_REVIEW→PR_FEEDBACK
 * handoff) deliberately start the new instance with clean observability
 * state.
 */
let observabilityFieldNames: readonly string[] = [];

export function bindPrReviewStateCodec<S extends PrWorkflowPersistedStateBase>(
	nextCodec: PrReviewStateCodec<S>,
	nextObservabilityFieldNames: ReadonlyArray<keyof S & string>,
): void {
	codec = nextCodec as PrReviewStateCodec<PrWorkflowPersistedStateBase>;
	observabilityFieldNames = nextObservabilityFieldNames;
}

function requireCodec(): PrReviewStateCodec<PrWorkflowPersistedStateBase> {
	if (!codec) {
		throw new Error(
			'BLOCKED: PR workflow persistence codec is not bound (the gate must bind it at module init)',
		);
	}
	return codec;
}

// ---------------------------------------------------------------------------
// Safe-parent + file-identity assertions (containment defense)
// ---------------------------------------------------------------------------

export async function ensurePrWorkflowSafeParentDirectory(
	directory: string,
	filePath: string,
): Promise<string> {
	const swarmRoot = path.resolve(directory, '.swarm');
	const parentPath = path.dirname(path.resolve(filePath));
	const relativeParent = path.relative(swarmRoot, parentPath);
	if (
		relativeParent === '..' ||
		relativeParent.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativeParent)
	) {
		throw new Error(
			'BLOCKED: PR workflow atomic destination escapes the project .swarm directory',
		);
	}
	await fsp.mkdir(swarmRoot, { recursive: true });
	let currentPath = swarmRoot;
	let currentIdentity = await assertSafeDirectory(currentPath, undefined);
	for (const segment of relativeParent.split(path.sep).filter(Boolean)) {
		const nextPath = path.join(currentPath, segment);
		await hooks.beforeSafeDirectoryCreate?.(currentPath, nextPath);
		await assertSafeDirectory(currentPath, currentIdentity);
		try {
			await fsp.mkdir(nextPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
		await assertSafeDirectory(currentPath, currentIdentity);
		const nextIdentity = await assertSafeDirectory(nextPath, undefined);
		const [realCurrent, realNext] = await Promise.all([
			fsp.realpath(currentPath),
			fsp.realpath(nextPath),
		]);
		if (
			normalizeComparableFsPath(path.dirname(realNext)) !==
			normalizeComparableFsPath(realCurrent)
		) {
			throw new Error(
				'BLOCKED: PR workflow directory creation escaped the project .swarm tree',
			);
		}
		currentPath = nextPath;
		currentIdentity = nextIdentity;
	}
	const realRoot = await fsp.realpath(swarmRoot);
	const realParent = await fsp.realpath(parentPath);
	const relativeRealParent = path.relative(realRoot, realParent);
	if (
		relativeRealParent === '..' ||
		relativeRealParent.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativeRealParent)
	) {
		throw new Error(
			'BLOCKED: PR workflow atomic parent escapes the project .swarm directory',
		);
	}
	return realParent;
}

async function assertSafeDirectory(
	directoryPath: string,
	expectedIdentity: Pick<BigIntStats, 'dev' | 'ino'> | undefined,
): Promise<Pick<BigIntStats, 'dev' | 'ino'>> {
	const stat = await fsp.lstat(directoryPath, { bigint: true });
	if (
		stat.isSymbolicLink() ||
		!stat.isDirectory() ||
		(expectedIdentity && !sameBigIntFileIdentity(stat, expectedIdentity))
	) {
		throw new Error(
			'BLOCKED: PR workflow .swarm path must be a real directory and must not change during the operation',
		);
	}
	return { dev: stat.dev, ino: stat.ino };
}

async function assertOpenedSwarmFileIdentity(
	directory: string,
	filePath: string,
	handle: Awaited<ReturnType<typeof fsp.open>>,
	expectedParent: string,
	label: string,
): Promise<Pick<BigIntStats, 'dev' | 'ino'>> {
	const openedStat = await handle.stat({ bigint: true });
	if (!openedStat.isFile()) throw new Error(`BLOCKED: ${label} is not a file`);
	await assertClosedSwarmFileIdentity(
		directory,
		filePath,
		openedStat,
		expectedParent,
		label,
	);
	return { dev: openedStat.dev, ino: openedStat.ino };
}

async function assertClosedSwarmFileIdentity(
	directory: string,
	filePath: string,
	expectedIdentity: Pick<BigIntStats, 'dev' | 'ino'> | undefined,
	expectedParent: string,
	label: string,
): Promise<void> {
	if (!expectedIdentity) throw new Error(`BLOCKED: ${label} has no identity`);
	const [stat, realRoot, realFile, realParent] = await Promise.all([
		fsp.lstat(filePath, { bigint: true }),
		fsp.realpath(path.resolve(directory, '.swarm')),
		fsp.realpath(filePath),
		fsp.realpath(path.dirname(filePath)),
	]);
	const relativeFile = path.relative(realRoot, realFile);
	if (
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		!sameBigIntFileIdentity(stat, expectedIdentity) ||
		normalizeComparableFsPath(realParent) !==
			normalizeComparableFsPath(expectedParent) ||
		relativeFile === '' ||
		relativeFile === '..' ||
		relativeFile.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativeFile)
	) {
		throw new Error(`BLOCKED: ${label} changed or escaped .swarm`);
	}
}

// ---------------------------------------------------------------------------
// Atomic JSON write
// ---------------------------------------------------------------------------

export async function writeAtomicJson(
	directory: string,
	filePath: string,
	value: unknown,
): Promise<void> {
	const safeParent = await ensurePrWorkflowSafeParentDirectory(
		directory,
		filePath,
	);
	const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
	let tempIdentity: Pick<BigIntStats, 'dev' | 'ino'> | undefined;
	let lastError: unknown;
	try {
		const handle = await fsp.open(tempPath, 'wx');
		try {
			await hooks.beforeAtomicTempWrite?.();
			tempIdentity = await assertOpenedSwarmFileIdentity(
				directory,
				tempPath,
				handle,
				safeParent,
				'PR workflow atomic temporary file',
			);
			await handle.writeFile(JSON.stringify(value, null, 2), 'utf-8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await hooks.beforeAtomicRename?.();
		await assertClosedSwarmFileIdentity(
			directory,
			tempPath,
			tempIdentity,
			safeParent,
			'PR workflow atomic temporary file',
		);
		for (let attempt = 0; attempt < WINDOWS_RENAME_MAX_RETRIES; attempt++) {
			try {
				await hooks.rename(tempPath, filePath);
				lastError = undefined;
				break;
			} catch (error) {
				lastError = error;
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') {
					break;
				}
				if (attempt < WINDOWS_RENAME_MAX_RETRIES - 1) {
					await delay(RENAME_RETRY_DELAY_MS);
				}
			}
		}
		if (lastError) {
			throw lastError;
		}
		await assertClosedSwarmFileIdentity(
			directory,
			filePath,
			tempIdentity,
			safeParent,
			'PR workflow atomic destination file',
		);
	} finally {
		try {
			await fsp.rm(tempPath, { force: true });
		} catch {
			// best-effort temp cleanup
		}
	}
}

/**
 * Write a PR-workflow artifact with the gate's Windows-safe atomic persistence
 * contract. Checkout-preparation receipts must survive the same transient
 * rename contention as canonical gate state.
 */
export async function writePrWorkflowAtomicJson(
	directory: string,
	filePath: string,
	value: unknown,
): Promise<void> {
	await writeAtomicJson(directory, filePath, value);
}

// ---------------------------------------------------------------------------
// Bounded state parsing (disk read)
// ---------------------------------------------------------------------------

export async function readPrWorkflowGateStateFromDisk<
	S extends PrWorkflowPersistedStateBase,
>(
	directory: string,
	sessionID: string,
	options: { allowSalvagedImport?: boolean } = {},
): Promise<S | null> {
	const authoritative = await readPrWorkflowGateStateFromCoordination<S>(
		directory,
		sessionID,
	);
	if (authoritative) {
		await repairWorkflowGateShadowIfUncontended(
			directory,
			sessionID,
			authoritative,
		);
		return authoritative;
	}
	return importLegacyPrWorkflowGateStateIfNeeded<S>(
		directory,
		sessionID,
		options.allowSalvagedImport === true,
	);
}

export async function readPrWorkflowGateStateFileRawFromDisk<
	S extends PrWorkflowPersistedStateBase,
>(filePath: string, stateLabel: string): Promise<S | null> {
	let raw: string;
	try {
		raw = await fsp.readFile(filePath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch {
		throw new Error(
			`BLOCKED: PR workflow gate state for session "${stateLabel}" is not valid JSON`,
		);
	}
	const bound = requireCodec() as PrReviewStateCodec<S>;
	const parsed = bound.safeParse(parsedJson);
	if (!parsed.success) {
		throw new Error(
			`BLOCKED: PR workflow gate state for session "${stateLabel}" is invalid`,
		);
	}
	return parsed.data;
}

export async function readPrWorkflowGateStateFileFromDisk<
	S extends PrWorkflowPersistedStateBase,
>(filePath: string, stateLabel: string): Promise<S | null> {
	return readPrWorkflowGateStateFileRawFromDisk<S>(filePath, stateLabel);
}

export async function readPrWorkflowGateStateFromCoordination<
	S extends PrWorkflowPersistedStateBase,
>(directory: string, sessionID: string): Promise<S | null> {
	const decoded = readPrWorkflowGateStateCoordinationRow<S>(
		directory,
		sessionID,
	);
	return decoded?.state ?? null;
}

export type PrWorkflowGateCoordinationRecovery<
	S extends PrWorkflowPersistedStateBase,
> =
	| { kind: 'absent' }
	| { kind: 'valid'; rowRevision: number; generation: number; state: S }
	| {
			kind: 'corrupt';
			rowRevision: number;
			generation: number;
			reason: string;
			parsedPayload?: unknown;
	  }
	| { kind: 'invalid'; reason: string };

/**
 * Inspect one workflow coordination row for recovery without trusting payload
 * bytes. Only payload JSON/codec/generation failures are recoverable with a
 * matching shadow projection. Database open/query errors intentionally escape.
 */
export function readPrWorkflowGateStateCoordinationForRecovery<
	S extends PrWorkflowPersistedStateBase,
>(directory: string, sessionID: string): PrWorkflowGateCoordinationRecovery<S> {
	const normalizedSessionID = normalizeSessionID(sessionID);
	const row = getCoordinationStateRaw(
		directory,
		workflowGateStateCoordinationNamespace(normalizedSessionID),
		WORKFLOW_STATE_ENTITY_KEY,
	);
	if (!row) return { kind: 'absent' };
	if (row.payload.length > MAX_COORDINATION_PAYLOAD_CHARS) {
		return {
			kind: 'corrupt',
			rowRevision: row.revision,
			generation: row.generation,
			reason: 'coordination payload exceeds the maximum size',
		};
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(row.payload);
	} catch {
		return {
			kind: 'corrupt',
			rowRevision: row.revision,
			generation: row.generation,
			reason: 'coordination payload is not valid JSON',
		};
	}
	const bound = requireCodec() as PrReviewStateCodec<S>;
	const parsed = bound.safeParse(parsedJson);
	if (!parsed.success) {
		return {
			kind: 'corrupt',
			rowRevision: row.revision,
			generation: row.generation,
			reason: 'coordination payload failed the workflow state schema',
			parsedPayload: parsedJson,
		};
	}
	if (parsed.data.sessionID !== normalizedSessionID) {
		return {
			kind: 'invalid',
			reason:
				'coordination payload session identity does not match the requested session',
		};
	}
	if (parsed.data.revision !== row.generation) {
		return {
			kind: 'corrupt',
			rowRevision: row.revision,
			generation: row.generation,
			reason: 'coordination payload revision does not match its generation',
		};
	}
	return {
		kind: 'valid',
		rowRevision: row.revision,
		generation: row.generation,
		state: parsed.data,
	};
}

function readPrWorkflowGateStateCoordinationRow<
	S extends PrWorkflowPersistedStateBase,
>(
	directory: string,
	sessionID: string,
): { rowRevision: number; state: S } | null {
	const row = getCoordinationState(
		directory,
		workflowGateStateCoordinationNamespace(sessionID),
		WORKFLOW_STATE_ENTITY_KEY,
	);
	if (!row) return null;
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(row.payload);
	} catch {
		throw new Error(
			`BLOCKED: PR workflow gate state for session "${sessionID}" is not valid JSON`,
		);
	}
	const bound = requireCodec() as PrReviewStateCodec<S>;
	const parsed = bound.safeParse(parsedJson);
	if (
		!parsed.success ||
		parsed.data.sessionID !== normalizeSessionID(sessionID) ||
		parsed.data.revision !== row.generation
	) {
		throw new Error(
			`BLOCKED: PR workflow gate state for session "${sessionID}" is invalid`,
		);
	}
	return { rowRevision: row.revision, state: parsed.data };
}

/**
 * One PR workflow of any session that SQLite still holds, or null. A corrupt row
 * counts: it cannot prove that its workflow is over. A row that did not change
 * during the shadow retention time does not count, as its shadow file would be
 * gone too; otherwise an abandoned session would block the project forever.
 */
export function findActivePrWorkflowInCoordination(
	directory: string,
): { sessionLabel: string; status: string } | null {
	const prefix = `${WORKFLOW_STATE_COORDINATION_PREFIX}:`;
	const row = findCoordinationStateByNamespacePrefix(
		directory,
		prefix,
		new Date(
			hooks.nowMs() - WORKFLOW_GATE_SHADOW_RETENTION_DAYS * 24 * 60 * 60 * 1000,
		).toISOString(),
	);
	if (!row) return null;
	// The namespace holds a shortened form of the session ID. Prefer the exact ID
	// from the payload, but only if the namespace proves it.
	let sessionLabel = row.namespace.slice(prefix.length);
	if (row.payload.length <= MAX_COORDINATION_PAYLOAD_CHARS) {
		try {
			const { sessionID } = JSON.parse(row.payload);
			if (row.namespace === workflowGateStateCoordinationNamespace(sessionID)) {
				sessionLabel = sessionID;
			}
		} catch {
			// Corrupt payload: keep the label from the namespace.
		}
	}
	return { sessionLabel, status: row.status };
}

function workflowStateStatus(state: PrWorkflowPersistedStateBase): string {
	const mode = (state as { mode?: unknown }).mode;
	return typeof mode === 'string' && mode.trim().length > 0 ? mode : 'active';
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fsp.stat(filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

function serializeWorkflowGateState(
	state: PrWorkflowPersistedStateBase,
): string {
	return JSON.stringify(state, null, 2);
}

async function readTextFileIfExists(filePath: string): Promise<string | null> {
	try {
		return await fsp.readFile(filePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

async function writeProjectionMarker(
	directory: string,
	filePath: string,
): Promise<void> {
	await ensurePrWorkflowSafeParentDirectory(directory, filePath);
	await fsp.writeFile(filePath, 'sqlite-projection\n', 'utf8');
}

async function renameWithRetry(from: string, to: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < WINDOWS_RENAME_MAX_RETRIES; attempt++) {
		try {
			await hooks.rename(from, to);
			return;
		} catch (error) {
			lastError = error;
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') {
				throw error;
			}
			if (attempt < WINDOWS_RENAME_MAX_RETRIES - 1) {
				await delay(RENAME_RETRY_DELAY_MS);
			}
		}
	}
	throw lastError;
}

async function collisionSafeImportedPath(filePath: string): Promise<string> {
	const canonical = `${filePath}.imported`;
	if (!(await fileExists(canonical))) return canonical;
	for (let suffix = 1; suffix <= 10_000; suffix += 1) {
		const candidate = `${canonical}.${suffix}`;
		if (!(await fileExists(candidate))) return candidate;
	}
	throw new Error(
		`No collision-safe archive path available for ${path.basename(filePath)}`,
	);
}

async function archiveShadowSource(filePath: string): Promise<void> {
	if (!(await fileExists(filePath))) return;
	await renameWithRetry(filePath, await collisionSafeImportedPath(filePath));
}

/**
 * Every shadow we write has a marker. A file without one is a legacy source that
 * was imported under the session lock, so no read has archived it yet.
 */
async function shadowIsUnarchivedLegacySource(
	directory: string,
	sessionID: string,
): Promise<boolean> {
	return !(await fileExists(
		workflowGateStateProjectionMarkerPath(directory, sessionID),
	));
}

async function syncWorkflowGateShadowProjection(
	directory: string,
	sessionID: string,
	state: PrWorkflowPersistedStateBase,
	options: { archiveLegacy: boolean },
): Promise<void> {
	const filePath = workflowGateStatePath(directory, sessionID);
	if (options.archiveLegacy && (await fileExists(filePath))) {
		await archiveShadowSource(filePath);
	}
	// A live file without a marker is an unarchived legacy source. The marker goes
	// between the archive and our file, so that a crash or a failed publish cannot
	// make our file look like a legacy source, or a legacy source look like ours.
	await writeProjectionMarker(
		directory,
		workflowGateStateProjectionMarkerPath(directory, sessionID),
	);
	await writeAtomicJson(directory, filePath, state);
}

async function workflowGateShadowIsCurrent(
	directory: string,
	sessionID: string,
	state: PrWorkflowPersistedStateBase,
): Promise<boolean> {
	const live = await readTextFileIfExists(
		workflowGateStatePath(directory, sessionID),
	);
	return (
		live === serializeWorkflowGateState(state) &&
		(await fileExists(workflowGateStateImportedPath(directory, sessionID))) &&
		(await fileExists(
			workflowGateStateProjectionMarkerPath(directory, sessionID),
		))
	);
}

/** Caller holds the session mutation lock. */
async function repairWorkflowGateShadowWhileLocked(
	directory: string,
	sessionID: string,
	state: PrWorkflowPersistedStateBase,
): Promise<void> {
	const filePath = workflowGateStatePath(directory, sessionID);
	const live = await readTextFileIfExists(filePath);
	if (live === null) {
		await syncWorkflowGateShadowProjection(directory, sessionID, state, {
			archiveLegacy: false,
		});
		return;
	}
	const canonicalImportedExists = await fileExists(
		workflowGateStateImportedPath(directory, sessionID),
	);
	if (canonicalImportedExists && live === serializeWorkflowGateState(state)) {
		await writeProjectionMarker(
			directory,
			workflowGateStateProjectionMarkerPath(directory, sessionID),
		);
		return;
	}
	await syncWorkflowGateShadowProjection(directory, sessionID, state, {
		archiveLegacy: true,
	});
}

const shadowFailureLoggedAt = new Map<string, number>();

/**
 * SQLite is the authority, so a shadow failure must not reject the committed
 * write or the valid read that met it. Report it here instead.
 */
function reportShadowFailure(
	directory: string,
	sessionID: string,
	operation: 'publish' | 'repair',
	error: unknown,
): void {
	const message = error instanceof Error ? error.message : String(error);
	// Reads are frequent and rename messages hold a random temp name, so the
	// cooldown is keyed by error code and system call where there is a code.
	const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
	const reason = code ? `${code}:${syscall ?? ''}` : message;
	const key = `${stateCacheKey(directory, sessionID)}\0${operation}\0${reason}`;
	const now = hooks.nowMs();
	const last = shadowFailureLoggedAt.get(key);
	if (
		last !== undefined &&
		Math.abs(now - last) < SHADOW_FAILURE_LOG_COOLDOWN_MS
	)
		return;
	shadowFailureLoggedAt.delete(key);
	shadowFailureLoggedAt.set(key, now);
	if (shadowFailureLoggedAt.size > MAX_TRACKED_SESSIONS) {
		const oldest = shadowFailureLoggedAt.keys().next().value;
		if (oldest !== undefined) shadowFailureLoggedAt.delete(oldest);
	}
	// A repair can also fail because its SQLite read fails, so that text makes no
	// statement about the SQLite state.
	const consequence =
		operation === 'publish'
			? 'the change is saved in SQLite and a later read repairs the file'
			: 'a later read tries again';
	logger.error(
		`PR workflow gate shadow ${operation} failed for session "${sessionID}"; ${consequence}: ${message}`,
	);
}

/**
 * Repair a stale shadow from a read path without waiting for the session
 * mutation lock. An unlocked repair can replace the file that a lock holder is
 * publishing, and fails the holder's destination identity check (#2973).
 *
 * A repair may be skipped or fail: the holder publishes its own shadow, and a
 * later read repairs whatever is still stale. Until then an active workflow can
 * have no shadow file, so a check that must see every active workflow has to ask
 * SQLite too (`findActivePrWorkflowInCoordination`).
 */
async function repairWorkflowGateShadowIfUncontended(
	directory: string,
	sessionID: string,
	state: PrWorkflowPersistedStateBase,
): Promise<void> {
	try {
		if (await workflowGateShadowIsCurrent(directory, sessionID, state)) return;
		await tryWithSessionStateMutation(directory, sessionID, async () => {
			// `state` predates the lock. Its row may be superseded, or deleted: a
			// recreated shadow of a deleted row would be imported as live state.
			const current = readPrWorkflowGateStateCoordinationRow(
				directory,
				sessionID,
			);
			if (!current) return;
			await repairWorkflowGateShadowWhileLocked(
				directory,
				sessionID,
				current.state,
			);
		});
	} catch (error) {
		reportShadowFailure(directory, sessionID, 'repair', error);
	}
}

async function removeWorkflowGateShadowProjection(
	directory: string,
	sessionID: string,
): Promise<void> {
	for (const filePath of [
		workflowGateStatePath(directory, sessionID),
		workflowGateStateProjectionMarkerPath(directory, sessionID),
	]) {
		try {
			await (
				hooks.removeShadowProjection ??
				((target) => fsp.rm(target, { force: true }))
			)(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	}
}

/** Append a bounded, identity-only lifecycle audit record. */
function appendSessionTerminalizationEvent(
	directory: string,
	sessionID: string,
	rowRevision: number,
): void {
	try {
		appendCoreEventSync(directory, {
			type: 'pr_workflow_session_terminalized',
			timestamp: isoNow(),
			sessionID,
			// The row revision is an opaque coordination fact, not state content.
			rowRevision,
		});
	} catch {
		// Lifecycle cleanup must remain fail-open if the optional audit store fails.
	}
}

async function importLegacyPrWorkflowGateStateIfNeeded<
	S extends PrWorkflowPersistedStateBase,
>(
	directory: string,
	sessionID: string,
	allowSalvagedImport = false,
): Promise<S | null> {
	const filePath = workflowGateStatePath(directory, sessionID);
	let raw: string;
	try {
		raw = await fsp.readFile(filePath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	const legacy = allowSalvagedImport
		? ((
				await (
					await import('../hooks/pr-workflow-gate.js')
				).readPrWorkflowGateStateForRecovery(directory, sessionID)
			)?.state ?? null)
		: await readPrWorkflowGateStateFileFromDisk<S>(filePath, sessionID);
	if (!legacy) return null;
	const namespace = workflowGateStateCoordinationNamespace(sessionID);
	importCoordinationOnce(
		directory,
		{
			source: workflowGateStateRelativePath(sessionID),
			sourceDigest: createHash('sha256').update(raw).digest('hex'),
			rowCount: 1,
			emptyNamespace: namespace,
		},
		() => {
			const result = transitionCoordinationState(directory, {
				namespace,
				entityKey: WORKFLOW_STATE_ENTITY_KEY,
				expectedRevision: null,
				generation: legacy.revision,
				status: workflowStateStatus(legacy),
				payload: JSON.stringify(legacy),
			});
			if (result.outcome !== 'applied') {
				throw new Error(
					`PR workflow gate state import failed: ${result.outcome}`,
				);
			}
		},
	);
	const authoritative = await readPrWorkflowGateStateFromCoordination<S>(
		directory,
		sessionID,
	);
	if (authoritative) {
		await repairWorkflowGateShadowIfUncontended(
			directory,
			sessionID,
			authoritative,
		);
	}
	return authoritative;
}

// ---------------------------------------------------------------------------
// CAS write
// ---------------------------------------------------------------------------

/** Take the observability-only fields from the durable state (issue #3199):
 * durable-present wins; durable-absent is dropped from the incoming snapshot
 * so stale entries cannot resurrect. On a workflow-instance replacement the
 * durable fields belong to the PREVIOUS instance, so the incoming state is
 * stripped instead — a new instance starts with clean observability state. */
function withDurableObservabilityFields<S extends PrWorkflowPersistedStateBase>(
	incoming: S,
	current: S | null,
	clearFields?: readonly string[],
): S {
	if (!current || observabilityFieldNames.length === 0) return incoming;
	const merged: Record<string, unknown> = {
		...{ ...(incoming as unknown as Record<string, unknown>) },
	};
	const durable = current as unknown as Record<string, unknown>;
	const instanceReplaced =
		current.workflowInstanceId !== undefined &&
		current.workflowInstanceId !== incoming.workflowInstanceId;
	for (const field of observabilityFieldNames) {
		if (instanceReplaced || clearFields?.includes(field) === true) {
			delete merged[field];
		} else if (durable[field] !== undefined) {
			merged[field] = durable[field];
		} else {
			delete merged[field];
		}
	}
	return merged as S;
}

/** Runtime enforcement of the append path's contract (issue #3199 review):
 * an observability-only append may change ONLY the registered observability
 * fields plus `updatedAt` relative to the durable state — never state-machine
 * semantics, or the write would be invisible to every revision-keyed guard. */
function enforceObservabilityOnlyMutation<
	S extends PrWorkflowPersistedStateBase,
>(validated: S, current: S | null): void {
	if (!current) return;
	const incoming = validated as unknown as Record<string, unknown>;
	const durable = current as unknown as Record<string, unknown>;
	const skip = new Set<string>(observabilityFieldNames);
	// `updatedAt` is explicitly allowed to move; `revision` is excluded here
	// because the revision CAS immediately after this guard is the one that
	// owns stale-generation reporting ("changed concurrently; reload").
	skip.add('updatedAt');
	skip.add('revision');
	// #3231: the append generation is excluded for the same reason — its own
	// CAS in `persistStateRowWhileLocked` owns stale-generation reporting.
	skip.add('observabilityRevision');
	const keys = new Set([...Object.keys(incoming), ...Object.keys(durable)]);
	for (const key of keys) {
		if (skip.has(key)) continue;
		if (JSON.stringify(incoming[key]) !== JSON.stringify(durable[key])) {
			throw new Error(
				`BLOCKED: appendObservabilityStateWhileLocked may change only observability fields and updatedAt; field "${key}" also differs from the durable state`,
			);
		}
	}
}

/** Shared CAS write body for the state-machine path (bumps the revision and
 * applies the durable-wins observability merge against the SAME read the CAS
 * uses) and the observability append path (keeps the revision; the caller's
 * payload must already be observability-only relative to the durable state,
 * which is enforced here). Both write the full row payload under the
 * caller-held session mutation lock; the row-level CAS (`expectedRevision`)
 * protects against lock-skipping writers on both paths. */
async function persistStateRowWhileLocked<
	S extends PrWorkflowPersistedStateBase,
>(
	directory: string,
	validated: S,
	bumpRevision: boolean,
	options: {
		replaceWorkflowInstanceId?: string;
		/**
		 * #3396 feedback (PRR-009): deliberate in-place reset of registered
		 * observability fields (e.g. the ancestry-bound binding-mismatch
		 * marker cleared by a head rebind). A cleared field is DELETED from
		 * the merged payload instead of being restored from the durable row —
		 * same class of deliberate reset as `replaceWorkflowInstanceId`, but
		 * scoped per field so append-only journals are never wiped.
		 */
		clearObservabilityFields?: readonly string[];
	} = {},
): Promise<S> {
	const bound = requireCodec() as PrReviewStateCodec<S>;
	let currentAuthoritative = readPrWorkflowGateStateCoordinationRow<S>(
		directory,
		validated.sessionID,
	);
	let current = currentAuthoritative?.state ?? null;
	if (!current) {
		current = await readPrWorkflowGateStateFromDisk<S>(
			directory,
			validated.sessionID,
		);
		currentAuthoritative = readPrWorkflowGateStateCoordinationRow<S>(
			directory,
			validated.sessionID,
		);
	}
	let effective = validated;
	if (bumpRevision) {
		effective = withDurableObservabilityFields(
			validated,
			current,
			options.clearObservabilityFields,
		);
		// #3231: the append generation is CAS machinery owned by this module
		// (NOT a registered observability field), so every state-machine
		// write carries it DURABLE-WINS via this dedicated statement — never
		// reset by instance replacement or a field clear, and never regressed
		// by a stale snapshot. Only the append branch below advances it.
		const carriedGeneration = current?.observabilityRevision;
		const mergedGenerationRow: Record<string, unknown> = {
			...(effective as unknown as Record<string, unknown>),
		};
		if (carriedGeneration !== undefined) {
			mergedGenerationRow.observabilityRevision = carriedGeneration;
		} else {
			delete mergedGenerationRow.observabilityRevision;
		}
		effective = mergedGenerationRow as S;
	} else {
		enforceObservabilityOnlyMutation(validated, current);
		// #3231: appends never advance the state `revision` (#3199), so the
		// revision CAS below is blind to interleaved appends at the same
		// revision. The append generation closes that hole: reject a payload
		// built from a snapshot whose generation differs from the durable
		// row's, then advance the generation on write. Legacy rows (no field
		// yet) read as generation 0 on both sides.
		const durableAppendGeneration = current?.observabilityRevision ?? 0;
		if ((validated.observabilityRevision ?? 0) !== durableAppendGeneration) {
			throw new Error(
				'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
			);
		}
		// 3593-R4: fail closed at the safe-integer ceiling instead of letting
		// +1 overflow past it — at the ceiling a silently stable generation
		// would compare equal on every fresh read and re-open the same-revision
		// hole this CAS exists to close. Unreachable in practice (it would take
		// ~9 quadrillion appends on one session row); a hand-tampered durable
		// row is the only path, and appends are refused rather than degraded.
		const nextAppendGeneration = durableAppendGeneration + 1;
		if (nextAppendGeneration > Number.MAX_SAFE_INTEGER) {
			throw new Error(
				'BLOCKED: PR workflow gate observability generation is exhausted at the safe-integer ceiling; the durable row requires a manual generation reset before further appends',
			);
		}
		effective = {
			...(validated as unknown as Record<string, unknown>),
			observabilityRevision: nextAppendGeneration,
		} as S;
	}
	if (
		current ? current.revision !== validated.revision : validated.revision !== 0
	) {
		throw new Error(
			'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
		);
	}
	if (
		current?.workflowInstanceId &&
		validated.workflowInstanceId !== current.workflowInstanceId &&
		options.replaceWorkflowInstanceId !== current.workflowInstanceId
	) {
		throw new Error(
			'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
		);
	}
	const nextState = bound.parse(
		bumpRevision
			? { ...effective, revision: validated.revision + 1 }
			: effective,
	);
	const result = transitionCoordinationState(directory, {
		namespace: workflowGateStateCoordinationNamespace(validated.sessionID),
		entityKey: WORKFLOW_STATE_ENTITY_KEY,
		expectedRevision: currentAuthoritative?.rowRevision ?? null,
		generation: nextState.revision,
		status: workflowStateStatus(nextState),
		payload: JSON.stringify(nextState),
	});
	if (result.outcome !== 'applied') {
		throw new Error(
			'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
		);
	}
	// The commit above is final. A rejection here would report a durable
	// transition as failed, and burn a reservation that nobody can use.
	try {
		await syncWorkflowGateShadowProjection(
			directory,
			validated.sessionID,
			nextState,
			{
				archiveLegacy: await shadowIsUnarchivedLegacySource(
					directory,
					validated.sessionID,
				),
			},
		);
	} catch (error) {
		reportShadowFailure(directory, validated.sessionID, 'publish', error);
	}
	rememberState(directory, nextState);
	return nextState;
}

/** Persist one CAS-checked state replacement while the session lock is held. */
export async function writeStateWhileLocked<
	S extends PrWorkflowPersistedStateBase,
>(
	directory: string,
	state: S,
	options: {
		replaceWorkflowInstanceId?: string;
		/** #3396 feedback (PRR-009): deliberate per-field observability reset. */
		clearObservabilityFields?: readonly string[];
	} = {},
): Promise<S> {
	const bound = requireCodec() as PrReviewStateCodec<S>;
	const validated = bound.parse(state);
	return persistStateRowWhileLocked(directory, validated, true, options);
}

/**
 * Issue #3199: persist one observability-only state change (a rejection-
 * journal or advisory append) WITHOUT advancing the state machine's durable
 * revision, so a journaled rejection can never trip a concurrent gate
 * operation's revision CAS (`completePrWorkflow`'s readiness compare, the
 * terminal-clear compare, or the write CAS itself). Same lock contract as
 * `writeStateWhileLocked` — the caller holds the per-session mutation lock
 * and re-reads the durable state inside it; this function never locks. The
 * coordination row is still CAS-written (`expectedRevision`) and its own
 * row revision still advances, so the cross-process backstop is unchanged;
 * only the state-machine generation the CAS compares stays put. Callers must
 * change ONLY observability fields (`updatedAt` plus fields registered via
 * `bindPrReviewStateCodec`) relative to the durable state — never
 * state-machine semantics. This is RUNTIME-ENFORCED: a payload that also
 * mutates any other field is rejected with BLOCKED.
 */
export async function appendObservabilityStateWhileLocked<
	S extends PrWorkflowPersistedStateBase,
>(directory: string, state: S): Promise<S> {
	const bound = requireCodec() as PrReviewStateCodec<S>;
	const validated = bound.parse(state);
	return persistStateRowWhileLocked(directory, validated, false);
}

/** Remove authoritative PR workflow state while the session mutation lock is held. */
export async function deleteStateWhileLocked(
	directory: string,
	sessionID: string,
	options: {
		expectedStateRevision?: number;
		allowSalvagedRead?: boolean;
	} = {},
): Promise<void> {
	const normalizedSessionID = normalizeSessionID(sessionID);
	let currentAuthoritative: {
		rowRevision: number;
		state: PrWorkflowGateState;
	} | null = null;
	let corruptCoordinationRowRevision: number | undefined;
	if (options.allowSalvagedRead) {
		const coordination =
			readPrWorkflowGateStateCoordinationForRecovery<PrWorkflowGateState>(
				directory,
				normalizedSessionID,
			);
		if (coordination.kind === 'invalid') {
			throw new Error(
				`BLOCKED: PR workflow gate state for session "${normalizedSessionID}" is invalid (${coordination.reason})`,
			);
		}
		if (coordination.kind === 'valid') {
			currentAuthoritative = {
				rowRevision: coordination.rowRevision,
				state: coordination.state,
			};
		} else if (coordination.kind === 'corrupt') {
			corruptCoordinationRowRevision = coordination.rowRevision;
		}
	} else {
		currentAuthoritative = readPrWorkflowGateStateCoordinationRow(
			directory,
			normalizedSessionID,
		);
	}
	let recoveryState: PrWorkflowGateState | null = null;
	if (!currentAuthoritative) {
		if (options.allowSalvagedRead) {
			const { readPrWorkflowGateStateForRecovery } = await import(
				'../hooks/pr-workflow-gate.js'
			);
			recoveryState =
				(
					await readPrWorkflowGateStateForRecovery(
						directory,
						normalizedSessionID,
					)
				)?.state ?? null;
		}
		if (!recoveryState) {
			await readPrWorkflowGateStateFromDisk(directory, normalizedSessionID, {
				allowSalvagedImport: options.allowSalvagedRead === true,
			});
			currentAuthoritative = readPrWorkflowGateStateCoordinationRow(
				directory,
				normalizedSessionID,
			);
		}
	}
	const currentRevision =
		currentAuthoritative?.state.revision ?? recoveryState?.revision;
	if (
		options.expectedStateRevision !== undefined &&
		currentRevision !== options.expectedStateRevision
	) {
		throw new Error(
			'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
		);
	}
	// While a valid row exists, no reader imports the shadow. Remove the shadow
	// first, so that neither a reader nor a failed unlink can revive the workflow.
	// A corrupt row is the reverse: the shadow is its only recovery source.
	if (currentAuthoritative) {
		if (await shadowIsUnarchivedLegacySource(directory, normalizedSessionID)) {
			await archiveShadowSource(
				workflowGateStatePath(directory, normalizedSessionID),
			);
		}
		await removeWorkflowGateShadowProjection(directory, normalizedSessionID);
	}
	const authoritativeRowRevision =
		currentAuthoritative?.rowRevision ??
		(recoveryState ? corruptCoordinationRowRevision : undefined);
	if (authoritativeRowRevision !== undefined) {
		const deleted = deleteCoordinationState(
			directory,
			workflowGateStateCoordinationNamespace(normalizedSessionID),
			WORKFLOW_STATE_ENTITY_KEY,
			authoritativeRowRevision,
		);
		if (!deleted) {
			throw new Error(
				'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
			);
		}
	}
	if (!currentAuthoritative) {
		await removeWorkflowGateShadowProjection(directory, normalizedSessionID);
		// Until the unlink above, an unlocked read could import the shadow again.
		const revived = getCoordinationStateRaw(
			directory,
			workflowGateStateCoordinationNamespace(normalizedSessionID),
			WORKFLOW_STATE_ENTITY_KEY,
		);
		if (
			revived &&
			(revived.generation !== recoveryState?.revision ||
				!deleteCoordinationState(
					directory,
					workflowGateStateCoordinationNamespace(normalizedSessionID),
					WORKFLOW_STATE_ENTITY_KEY,
					revived.revision,
				))
		) {
			throw new Error(
				'BLOCKED: PR workflow gate state changed concurrently; reload the active session state before retrying',
			);
		}
	}
	forgetTrackedPrWorkflowState(directory, normalizedSessionID);
}

/**
 * Terminalize one session's gate on exact owner lifecycle deletion.
 *
 * This is deliberately independent of abort policy: it serializes the exact
 * normalized session, removes that session's shadow projection before its
 * CAS-delete, then forgets the cache entry. A missing row/projection is an
 * idempotent successful terminal; retaining the row across partial cleanup
 * prevents a legacy shadow from being imported as resurrected state.
 */
export async function terminalizePrWorkflowGateForSession(
	directory: string,
	sessionID: string,
): Promise<void> {
	const normalizedSessionID = normalizeSessionID(sessionID);
	await withSessionStateMutation(directory, normalizedSessionID, async () => {
		const row = getCoordinationStateRaw(
			directory,
			workflowGateStateCoordinationNamespace(normalizedSessionID),
			WORKFLOW_STATE_ENTITY_KEY,
		);
		// Shadow-first ordering is load-bearing. If the process dies after the
		// live projection is removed but before its marker is unlinked, the
		// authoritative row still prevents the legacy-import path from reviving
		// the deleted session. A later read repairs the missing projection.
		if (
			row &&
			(await shadowIsUnarchivedLegacySource(directory, normalizedSessionID))
		) {
			await archiveShadowSource(
				workflowGateStatePath(directory, normalizedSessionID),
			);
		}
		await removeWorkflowGateShadowProjection(directory, normalizedSessionID);
		await hooks.beforeTerminalizationDelete?.();
		if (row) {
			const deleted = deleteCoordinationState(
				directory,
				workflowGateStateCoordinationNamespace(normalizedSessionID),
				WORKFLOW_STATE_ENTITY_KEY,
				row.revision,
			);
			if (!deleted) {
				throw new Error(
					'BLOCKED: PR workflow gate state changed concurrently; retry session terminalization',
				);
			}
			appendSessionTerminalizationEvent(
				directory,
				normalizedSessionID,
				row.revision,
			);
		}
		forgetTrackedPrWorkflowState(directory, normalizedSessionID);
	});
}

// ---------------------------------------------------------------------------
// Checkout mutation lock
// ---------------------------------------------------------------------------

function checkoutMutationProjectKey(directory: string): string {
	return canonicalRootKeyFresh(directory);
}

/** A bounded checkout-mutation refusal that never permits unsafe late overlap. */
export class PrWorkflowCheckoutMutationTimeoutError extends Error {
	readonly code = 'PR_WORKFLOW_CHECKOUT_MUTATION_TIMEOUT' as const;
	readonly retryable = false as const;

	constructor(readonly phase: 'queue' | 'action') {
		super(
			phase === 'queue'
				? 'BLOCKED: timed out waiting for the active PR workflow checkout mutation; the existing owner still holds serialization and must settle before retrying'
				: 'BLOCKED: PR workflow checkout mutation exceeded its execution deadline; serialization remains held until the in-flight action actually settles',
		);
		this.name = 'PrWorkflowCheckoutMutationTimeoutError';
	}
}

type CheckoutActionOutcome<T> =
	| { status: 'fulfilled'; value: T }
	| { status: 'rejected'; error: unknown };

async function withCheckoutMutationDeadline<T>(
	promise: Promise<T>,
	phase: 'queue' | 'action',
): Promise<
	T | { status: 'timeout'; error: PrWorkflowCheckoutMutationTimeoutError }
> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<{
				status: 'timeout';
				error: PrWorkflowCheckoutMutationTimeoutError;
			}>((resolve) => {
				timeout = setTimeout(() => {
					resolve({
						status: 'timeout',
						error: new PrWorkflowCheckoutMutationTimeoutError(phase),
					});
				}, hooks.checkoutMutationActionTimeoutMs);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/** Serialize project-wide checkout mutations before any session state lock. */
export async function withPrWorkflowCheckoutMutationLock<T>(
	directory: string,
	action: () => Promise<T>,
): Promise<T> {
	const key = checkoutMutationProjectKey(directory);
	const previous =
		pendingCheckoutMutationsByProject.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const queued = previous.then(() => current);
	pendingCheckoutMutationsByProject.set(key, queued);
	const previousResult = await withCheckoutMutationDeadline(
		previous.then(() => ({ status: 'ready' as const })),
		'queue',
	);
	if (previousResult.status === 'timeout') {
		release();
		// Keep this resolved tail chained to the still-running owner so later
		// in-process waiters receive the same bounded typed refusal instead of
		// bypassing to the durable lock. Remove it only after the owner settles.
		void queued.then(() => {
			if (pendingCheckoutMutationsByProject.get(key) === queued) {
				pendingCheckoutMutationsByProject.delete(key);
			}
		});
		throw previousResult.error;
	}

	let lock: Awaited<ReturnType<typeof acquireCheckoutMutationLock>>;
	try {
		lock = await acquireCheckoutMutationLock(directory);
	} catch (error) {
		release();
		if (pendingCheckoutMutationsByProject.get(key) === queued) {
			pendingCheckoutMutationsByProject.delete(key);
		}
		throw error;
	}
	const actionOutcome: Promise<CheckoutActionOutcome<T>> = Promise.resolve()
		.then(action)
		.then(
			(value) => ({ status: 'fulfilled' as const, value }),
			(error: unknown) => ({ status: 'rejected' as const, error }),
		);
	const outcome = await withCheckoutMutationDeadline(actionOutcome, 'action');
	if (outcome.status === 'timeout') {
		// Promises are not cancellable. Returning the lock here would let a late
		// action mutate concurrently, so a retained owner task performs cleanup
		// only after the action truly settles.
		void actionOutcome.then(async () => {
			try {
				await releaseCheckoutMutationLock(lock);
			} catch {
				// Completed-owner recovery reclaims a persistently busy Windows lock.
			} finally {
				release();
				if (pendingCheckoutMutationsByProject.get(key) === queued) {
					pendingCheckoutMutationsByProject.delete(key);
				}
			}
		});
		throw outcome.error;
	}
	try {
		if (outcome.status === 'rejected') throw outcome.error;
		return outcome.value;
	} finally {
		try {
			await releaseCheckoutMutationLock(lock);
		} finally {
			release();
			if (pendingCheckoutMutationsByProject.get(key) === queued) {
				pendingCheckoutMutationsByProject.delete(key);
			}
		}
	}
}

async function acquireCheckoutMutationLock(
	directory: string,
): Promise<{ path: string; ownerToken: string }> {
	const lockPath = workflowCheckoutMutationLockPath(directory);
	const verifiedParent = await ensurePrWorkflowSafeParentDirectory(
		directory,
		lockPath,
	);
	for (let attempt = 0; attempt < STATE_MUTATION_LOCK_MAX_ATTEMPTS; attempt++) {
		try {
			const handle = await hooks.openCheckoutLock(lockPath);
			const lock = {
				ownerToken: randomUUID(),
				pid: process.pid,
				createdAtMs: hooks.nowMs(),
			};
			let lockIdentity: Pick<BigIntStats, 'dev' | 'ino'> | undefined;
			let writeError: unknown;
			try {
				const openedStat = await handle.stat({ bigint: true });
				lockIdentity = { dev: openedStat.dev, ino: openedStat.ino };
				lockIdentity = await assertOpenedSwarmFileIdentity(
					directory,
					lockPath,
					handle,
					verifiedParent,
					'PR workflow checkout mutation lock',
				);
				await hooks.beforeCheckoutLockWrite?.();
				await handle.writeFile(JSON.stringify(lock), 'utf-8');
			} catch (error) {
				writeError = error;
			} finally {
				await handle.close().catch(() => undefined);
			}
			if (writeError) {
				if (lockIdentity) {
					await removeMutationLockByIdentity(
						directory,
						lockPath,
						lockIdentity,
						verifiedParent,
						'PR workflow checkout mutation lock',
						hooks.removeCheckoutLock,
					);
				}
				throw writeError;
			}
			return { path: lockPath, ownerToken: lock.ownerToken };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			if (await reclaimAbandonedCheckoutMutationLock(lockPath)) continue;
			if (attempt < STATE_MUTATION_LOCK_MAX_ATTEMPTS - 1) {
				await delay(STATE_MUTATION_LOCK_RETRY_DELAY_MS);
			}
		}
	}
	throw new Error(
		'BLOCKED: PR workflow checkout mutation is being handled by another process; retry after that checkout settles',
	);
}

async function releaseCheckoutMutationLock(lock: {
	path: string;
	ownerToken: string;
}): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < WINDOWS_RENAME_MAX_RETRIES; attempt++) {
		try {
			if (await removeCheckoutMutationLockIfOwned(lock.path, lock.ownerToken)) {
				completedCheckoutLockOwners.delete(lock.path);
				return;
			}
			lastError = new Error(
				'PR workflow checkout mutation lock ownership changed before release',
			);
		} catch (error) {
			lastError = error;
		}
		if (attempt < WINDOWS_RENAME_MAX_RETRIES - 1) {
			await delay(RENAME_RETRY_DELAY_MS);
		}
	}
	rememberCompletedCheckoutLockOwner(lock.path, lock.ownerToken);
	throw lastError instanceof Error
		? lastError
		: new Error('PR workflow checkout mutation lock release failed');
}

async function reclaimAbandonedCheckoutMutationLock(
	lockPath: string,
): Promise<boolean> {
	const lock = await readCheckoutMutationLock(lockPath);
	if (lock) {
		if (
			lock.pid === process.pid &&
			completedCheckoutLockOwners.get(lockPath) === lock.ownerToken
		) {
			const removed = await removeCheckoutMutationLockIfOwned(
				lockPath,
				lock.ownerToken,
			);
			if (removed) completedCheckoutLockOwners.delete(lockPath);
			return removed;
		}
		if (hooks.isProcessAlive(lock.pid)) return false;
		return removeCheckoutMutationLockIfOwned(lockPath, lock.ownerToken);
	}
	try {
		const stat = await fsp.stat(lockPath);
		if (
			hooks.nowMs() - stat.mtimeMs <
			STATE_MUTATION_LOCK_UNINITIALIZED_STALE_MS
		) {
			return false;
		}
		await fsp.rm(lockPath, { force: true });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
		throw error;
	}
}

async function readCheckoutMutationLock(
	lockPath: string,
): Promise<{ ownerToken: string; pid: number; createdAtMs: number } | null> {
	let raw: string;
	try {
		raw = await fsp.readFile(lockPath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === 'object' &&
			parsed !== null &&
			typeof (parsed as { ownerToken?: unknown }).ownerToken === 'string' &&
			(parsed as { ownerToken: string }).ownerToken.length > 0 &&
			typeof (parsed as { pid?: unknown }).pid === 'number' &&
			Number.isInteger((parsed as { pid: number }).pid) &&
			(parsed as { pid: number }).pid > 0 &&
			typeof (parsed as { createdAtMs?: unknown }).createdAtMs === 'number' &&
			Number.isFinite((parsed as { createdAtMs: number }).createdAtMs)
		) {
			return parsed as { ownerToken: string; pid: number; createdAtMs: number };
		}
	} catch {
		// A crash between exclusive create and metadata write is recovered below.
	}
	return null;
}

async function removeCheckoutMutationLockIfOwned(
	lockPath: string,
	ownerToken: string,
): Promise<boolean> {
	const lock = await readCheckoutMutationLock(lockPath);
	if (!lock || lock.ownerToken !== ownerToken) return false;
	try {
		await hooks.removeCheckoutLock(lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

async function removeMutationLockByIdentity(
	directory: string,
	lockPath: string,
	identity: Pick<BigIntStats, 'dev' | 'ino'>,
	verifiedParent: string,
	label: string,
	remove: (lockPath: string) => Promise<void>,
): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < WINDOWS_RENAME_MAX_RETRIES; attempt++) {
		try {
			await assertClosedSwarmFileIdentity(
				directory,
				lockPath,
				identity,
				verifiedParent,
				label,
			);
			await remove(lockPath);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
			lastError = error;
			if (attempt < WINDOWS_RENAME_MAX_RETRIES - 1) {
				await delay(RENAME_RETRY_DELAY_MS);
			}
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error(`${label} cleanup failed`);
}

function rememberCompletedCheckoutLockOwner(
	lockPath: string,
	ownerToken: string,
): void {
	completedCheckoutLockOwners.delete(lockPath);
	completedCheckoutLockOwners.set(lockPath, ownerToken);
	while (
		completedCheckoutLockOwners.size > MAX_COMPLETED_CHECKOUT_LOCK_OWNERS
	) {
		const oldest = completedCheckoutLockOwners.keys().next().value;
		if (oldest === undefined) break;
		completedCheckoutLockOwners.delete(oldest);
	}
}

// ---------------------------------------------------------------------------
// Session-state mutation lock
// ---------------------------------------------------------------------------

/** Join the in-process queue: await `previous`, then call `release` once. */
function enqueueSessionStateMutation(key: string): {
	previous: Promise<void>;
	release: () => void;
} {
	const previous =
		pendingStateMutationsByProjectSession.get(key) ?? Promise.resolve();
	let resolveCurrent!: () => void;
	const current = new Promise<void>((resolve) => {
		resolveCurrent = resolve;
	});
	const queued = previous.then(() => current);
	pendingStateMutationsByProjectSession.set(key, queued);
	return {
		previous,
		release: () => {
			resolveCurrent();
			if (pendingStateMutationsByProjectSession.get(key) === queued) {
				pendingStateMutationsByProjectSession.delete(key);
			}
		},
	};
}

/** Serialize in-process mutations; the durable revision rejects stale callers. */
export async function withSessionStateMutation<T>(
	directory: string,
	sessionID: string,
	action: () => Promise<T>,
): Promise<T> {
	const key = stateCacheKey(directory, sessionID);
	const { previous, release } = enqueueSessionStateMutation(key);
	await previous;
	try {
		const lock = await acquireSessionStateMutationLock(directory, sessionID);
		try {
			return await action();
		} finally {
			await releaseSessionStateMutationLock(lock);
		}
	} finally {
		release();
	}
}

/**
 * Run `action` under the session mutation lock, but only if nobody holds or
 * awaits that lock. On contention, return without running `action`. A call from
 * inside the lock is contention too, so it cannot deadlock.
 */
async function tryWithSessionStateMutation(
	directory: string,
	sessionID: string,
	action: () => Promise<void>,
): Promise<void> {
	const key = stateCacheKey(directory, sessionID);
	if (pendingStateMutationsByProjectSession.has(key)) return;
	const { release } = enqueueSessionStateMutation(key);
	try {
		const lockPath = workflowGateStateLockPath(directory, sessionID);
		const verifiedParent = await ensurePrWorkflowSafeParentDirectory(
			directory,
			lockPath,
		);
		const attempt = () =>
			attemptSessionStateMutationLock(directory, lockPath, verifiedParent);
		let result = await attempt();
		if (result.status === 'reclaimed') result = await attempt();
		if (result.status !== 'acquired') return;
		try {
			await action();
		} finally {
			await releaseSessionStateMutationLock(result.lock);
		}
	} finally {
		release();
	}
}

/**
 * Windows reports these codes for a lock file that another process is deleting
 * or has open, so they can mean contention. They can also be a real permission
 * fault: a mutation that gives up must report the error itself.
 */
function isBusyLockFileError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === 'EPERM' || code === 'EBUSY';
}

type SessionStateLockAttempt =
	| { status: 'acquired'; lock: { path: string; ownerToken: string } }
	/** An abandoned lock file was removed; try again at once. */
	| { status: 'reclaimed' }
	/** `error` is set when the file system refused access to the lock file. */
	| { status: 'busy'; error?: unknown };

/** One attempt to take the lock file, without a wait. */
async function attemptSessionStateMutationLock(
	directory: string,
	lockPath: string,
	verifiedParent: string,
): Promise<SessionStateLockAttempt> {
	let handle: Awaited<ReturnType<typeof fsp.open>>;
	try {
		handle = await hooks.openSessionStateLock(lockPath);
	} catch (openError) {
		if (isBusyLockFileError(openError)) {
			return { status: 'busy', error: openError };
		}
		if ((openError as NodeJS.ErrnoException).code !== 'EEXIST') throw openError;
		try {
			return (await reclaimAbandonedSessionStateMutationLock(lockPath))
				? { status: 'reclaimed' }
				: { status: 'busy' };
		} catch (error) {
			if (isBusyLockFileError(error)) return { status: 'busy', error };
			throw error;
		}
	}
	return {
		status: 'acquired',
		lock: await fillSessionStateMutationLock(
			directory,
			lockPath,
			handle,
			verifiedParent,
		),
	};
}

/** Write our owner record into the lock file that `handle` just created. */
async function fillSessionStateMutationLock(
	directory: string,
	lockPath: string,
	handle: Awaited<ReturnType<typeof fsp.open>>,
	verifiedParent: string,
): Promise<{ path: string; ownerToken: string }> {
	const lock: SessionStateMutationLock = {
		ownerToken: randomUUID(),
		pid: process.pid,
		createdAtMs: hooks.nowMs(),
	};
	let lockIdentity: Pick<BigIntStats, 'dev' | 'ino'> | undefined;
	let writeError: unknown;
	try {
		const openedStat = await handle.stat({ bigint: true });
		lockIdentity = { dev: openedStat.dev, ino: openedStat.ino };
		await hooks.beforeSessionStateLockWrite?.();
		await assertOpenedSwarmFileIdentity(
			directory,
			lockPath,
			handle,
			verifiedParent,
			'PR workflow state mutation lock',
		);
		await handle.writeFile(JSON.stringify(lock), 'utf-8');
	} catch (error) {
		writeError = error;
		// Only the open handle can still prove that the file is ours.
		lockIdentity ??= await handle.stat({ bigint: true }).catch(() => undefined);
	} finally {
		await handle.close().catch(() => undefined);
	}
	if (writeError) {
		// The file may hold no owner token yet, and an empty lock blocks every
		// mutation until it is stale. Identify it by the handle that created it.
		if (lockIdentity) {
			await removeMutationLockByIdentity(
				directory,
				lockPath,
				lockIdentity,
				verifiedParent,
				'PR workflow state mutation lock',
				hooks.removeSessionStateLock,
			).catch(() => undefined); // `writeError` is the specific reason.
		}
		throw writeError;
	}
	return { path: lockPath, ownerToken: lock.ownerToken };
}

async function acquireSessionStateMutationLock(
	directory: string,
	sessionID: string,
): Promise<{ path: string; ownerToken: string }> {
	const lockPath = workflowGateStateLockPath(directory, sessionID);
	const verifiedParent = await ensurePrWorkflowSafeParentDirectory(
		directory,
		lockPath,
	);
	let lastError: unknown;
	for (let attempt = 0; attempt < STATE_MUTATION_LOCK_MAX_ATTEMPTS; attempt++) {
		const result = await attemptSessionStateMutationLock(
			directory,
			lockPath,
			verifiedParent,
		);
		if (result.status === 'acquired') return result.lock;
		lastError = result.status === 'busy' ? result.error : undefined;
		if (result.status === 'reclaimed') continue;
		if (attempt < STATE_MUTATION_LOCK_MAX_ATTEMPTS - 1) {
			await delay(STATE_MUTATION_LOCK_RETRY_DELAY_MS);
		}
	}
	// Refused to the end: a real permission fault must stay visible.
	if (lastError) throw lastError;
	throw new Error(
		'BLOCKED: PR workflow gate state is being mutated by another process; retry after that session transition finishes',
	);
}

/**
 * Never throws, because the action under the lock may have committed. A lock file
 * that cannot be removed names this live process, so it does not look abandoned.
 * Its token is remembered, so that our next attempt to take the lock removes it.
 */
async function releaseSessionStateMutationLock(lock: {
	path: string;
	ownerToken: string;
}): Promise<void> {
	for (let attempt = 0; attempt < WINDOWS_RENAME_MAX_RETRIES; attempt++) {
		try {
			await removeSessionStateMutationLockIfOwned(lock.path, lock.ownerToken);
			return;
		} catch {
			if (attempt < WINDOWS_RENAME_MAX_RETRIES - 1) {
				await delay(RENAME_RETRY_DELAY_MS);
			}
		}
	}
	completedSessionLockOwners.add(lock.ownerToken);
	if (completedSessionLockOwners.size > MAX_TRACKED_SESSIONS) {
		const oldest = completedSessionLockOwners.values().next().value;
		if (oldest !== undefined) completedSessionLockOwners.delete(oldest);
	}
}

async function reclaimAbandonedSessionStateMutationLock(
	lockPath: string,
): Promise<boolean> {
	const lock = await readSessionStateMutationLock(lockPath);
	if (lock) {
		const completed = completedSessionLockOwners.has(lock.ownerToken);
		if (!completed && hooks.isProcessAlive(lock.pid)) return false;
		const removed = await removeSessionStateMutationLockIfOwned(
			lockPath,
			lock.ownerToken,
		);
		if (removed) completedSessionLockOwners.delete(lock.ownerToken);
		return removed;
	}
	try {
		const stat = await fsp.stat(lockPath);
		if (
			hooks.nowMs() - stat.mtimeMs <
			STATE_MUTATION_LOCK_UNINITIALIZED_STALE_MS
		) {
			return false;
		}
		await fsp.rm(lockPath, { force: true });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
		throw error;
	}
}

async function readSessionStateMutationLock(
	lockPath: string,
): Promise<SessionStateMutationLock | null> {
	let raw: string;
	try {
		raw = await fsp.readFile(lockPath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === 'object' &&
			parsed !== null &&
			typeof (parsed as SessionStateMutationLock).ownerToken === 'string' &&
			(parsed as SessionStateMutationLock).ownerToken.length > 0 &&
			typeof (parsed as SessionStateMutationLock).pid === 'number' &&
			Number.isInteger((parsed as SessionStateMutationLock).pid) &&
			(parsed as SessionStateMutationLock).pid > 0 &&
			typeof (parsed as SessionStateMutationLock).createdAtMs === 'number' &&
			Number.isFinite((parsed as SessionStateMutationLock).createdAtMs)
		) {
			return parsed as SessionStateMutationLock;
		}
	} catch {
		// A crash between exclusive create and metadata write is recovered below.
	}
	return null;
}

async function removeSessionStateMutationLockIfOwned(
	lockPath: string,
	ownerToken: string,
): Promise<boolean> {
	const lock = await readSessionStateMutationLock(lockPath);
	if (!lock || lock.ownerToken !== ownerToken) return false;
	try {
		await hooks.removeSessionStateLock(lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}
