import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateProjectRoot } from '../evidence/manager.js';
import { resolveRetentionCap } from '../retention/caps.js';
import { advisoryWarn } from '../services/warning-buffer.js';
import {
	renameSyncWithRetry,
	unlinkSyncWithRetry,
} from '../utils/atomic-write.js';

export type TestRunResult = 'pass' | 'fail' | 'skip';

export interface TestRunRecord {
	timestamp: string; // ISO 8601
	taskId: string; // swarm task ID (e.g., "4.1")
	testFile: string; // normalized forward-slash path
	testName: string; // test name/description
	result: TestRunResult;
	durationMs: number; // >= 0
	errorMessage?: string; // truncated to 500 chars max
	stackPrefix?: string; // first line of stack trace, truncated to 200 chars max
	changedFiles: string[]; // files that triggered this test run, max 50 entries
}

const MAX_HISTORY_PER_TEST = 20;
const MAX_ERROR_LENGTH = 500;
const MAX_STACK_LENGTH = 200;
const MAX_CHANGED_FILES = 50;
const HISTORY_WRITE_LOCK_TIMEOUT_MS = 5_000;
const HISTORY_WRITE_LOCK_STALE_MS = 60_000;
const HISTORY_WRITE_LOCK_BACKOFF_MS = 10;
/** Same limit as the residue scan: far longer than any live write. */
const HISTORY_TEMP_ABANDONED_MS = 30 * 60_000;

/**
 * Global cap on TOTAL entries in `.swarm/cache/test-history.jsonl` (issue
 * #2483 §2). Enforced inside the existing read-prune-write pass on EVERY
 * append — deliberately no amortized cadence (critic N3): a cadence like
 * every-512-appends would never fire inside a shrunken test override width
 * and silently fail the #2483 acceptance check. The effective value resolves
 * through `resolveRetentionCap`.
 */
export const MAX_TEST_HISTORY_ENTRIES = 5000;

/**
 * Global cap on DISTINCT (testFile, testName) keys in the history file
 * (issue #2483 §2): when distinct keys exceed the cap, the oldest-key records
 * are dropped entirely (keyspace prune). Enforced on every append alongside
 * {@link MAX_TEST_HISTORY_ENTRIES}.
 */
export const MAX_TEST_HISTORY_KEYS = 1000;

/** Normalized per-test history key (mirrors the per-key prune grouping). */
function normalizedTestKey(rec: TestRunRecord): string {
	return `${rec.testFile.toLowerCase()}|${rec.testName.toLowerCase()}`;
}

/**
 * Enforce the two global caps (#2483) on an oldest-first record array:
 *  - entries: drop the OLDEST entries globally (earliest in file order — the
 *    file is append-ordered and rewritten timestamp-ascending, so file order
 *    is age order);
 *  - keys: when distinct keys exceed the key cap, drop the records of the
 *    least-recently-active keys entirely (a key's recency is the file index
 *    of its newest record).
 * Returns a new array; never empties a non-empty input as a side effect of
 * the entry cap alone (each surviving record keeps its key intact).
 */
function enforceGlobalHistoryCaps(records: TestRunRecord[]): TestRunRecord[] {
	const entryCap = resolveRetentionCap(
		'MAX_TEST_HISTORY_ENTRIES',
		MAX_TEST_HISTORY_ENTRIES,
	);
	const keyCap = resolveRetentionCap(
		'MAX_TEST_HISTORY_KEYS',
		MAX_TEST_HISTORY_KEYS,
	);
	let out = records;
	if (out.length > entryCap) {
		out = out.slice(out.length - entryCap);
	}
	if (out.length === 0) return out;
	const lastSeenIndex = new Map<string, number>();
	for (let i = 0; i < out.length; i++) {
		lastSeenIndex.set(normalizedTestKey(out[i]), i);
	}
	if (lastSeenIndex.size <= keyCap) return out;
	// Least-recently-active keys first (smallest newest-record index).
	const keysByRecency = [...lastSeenIndex.entries()]
		.sort((a, b) => a[1] - b[1])
		.map(([key]) => key);
	const dropKeys = new Set(keysByRecency.slice(0, lastSeenIndex.size - keyCap));
	out = out.filter((rec) => !dropKeys.has(normalizedTestKey(rec)));
	// Key eviction can only shrink the array, but re-clamp defensively so the
	// returned file never exceeds the entry cap.
	if (out.length > entryCap) {
		out = out.slice(out.length - entryCap);
	}
	return out;
}

function getHistoryPath(workingDir?: string): string {
	if (!workingDir) {
		throw new Error(
			'getHistoryPath requires a working directory — project root must be provided by the caller',
		);
	}
	if (!path.isAbsolute(workingDir)) {
		throw new Error(
			`getHistoryPath requires an absolute project root path, got: "${workingDir}"`,
		);
	}
	return path.join(workingDir, '.swarm', 'cache', 'test-history.jsonl');
}

function sanitizeErrorMessage(errorMessage?: string): string | undefined {
	if (errorMessage === undefined) {
		return undefined;
	}
	if (errorMessage.length > MAX_ERROR_LENGTH) {
		return errorMessage.substring(0, MAX_ERROR_LENGTH);
	}
	return errorMessage;
}

function sanitizeStackPrefix(stackPrefix?: string): string | undefined {
	if (stackPrefix === undefined) {
		return undefined;
	}
	if (stackPrefix.length > MAX_STACK_LENGTH) {
		return stackPrefix.substring(0, MAX_STACK_LENGTH);
	}
	return stackPrefix;
}

const DANGEROUS_PROPERTY_NAMES = new Set([
	'__proto__',
	'constructor',
	'prototype',
]);

function sanitizeChangedFiles(changedFiles: unknown[]): string[] {
	const validFiles = changedFiles.filter(
		(f): f is string =>
			typeof f === 'string' && f.length > 0 && !DANGEROUS_PROPERTY_NAMES.has(f),
	);
	return validFiles.slice(0, MAX_CHANGED_FILES);
}

function isTestRunResult(value: unknown): value is TestRunResult {
	return value === 'pass' || value === 'fail' || value === 'skip';
}

function parseStoredRecord(value: unknown): TestRunRecord | null {
	if (typeof value !== 'object' || value === null) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.testFile !== 'string' || record.testFile.length === 0) {
		return null;
	}
	if (typeof record.testName !== 'string' || record.testName.length === 0) {
		return null;
	}
	if (typeof record.taskId !== 'string' || record.taskId.length === 0) {
		return null;
	}
	if (!isTestRunResult(record.result)) return null;
	if (
		typeof record.durationMs !== 'number' ||
		!Number.isFinite(record.durationMs)
	) {
		return null;
	}
	if (
		typeof record.timestamp !== 'string' ||
		Number.isNaN(Date.parse(record.timestamp))
	) {
		return null;
	}

	return {
		timestamp: record.timestamp,
		taskId: record.taskId,
		testFile: record.testFile,
		testName: record.testName,
		result: record.result,
		durationMs: Math.max(0, record.durationMs),
		errorMessage:
			typeof record.errorMessage === 'string'
				? sanitizeErrorMessage(record.errorMessage)
				: undefined,
		stackPrefix:
			typeof record.stackPrefix === 'string'
				? sanitizeStackPrefix(record.stackPrefix)
				: undefined,
		changedFiles: sanitizeChangedFiles(
			Array.isArray(record.changedFiles) ? record.changedFiles : [],
		),
	};
}

export function batchAppendTestRuns(
	records: TestRunRecord[],
	workingDir?: string,
): void {
	if (records.length === 0) return;

	// Validate all records upfront
	for (const record of records) {
		if (typeof record.testFile !== 'string' || record.testFile.length === 0) {
			throw new TypeError('testFile must be a non-empty string');
		}
		if (typeof record.testName !== 'string' || record.testName.length === 0) {
			throw new TypeError('testName must be a non-empty string');
		}
		if (typeof record.taskId !== 'string' || record.taskId.length === 0) {
			throw new TypeError('taskId must be a non-empty string');
		}
		if (
			record.result !== 'pass' &&
			record.result !== 'fail' &&
			record.result !== 'skip'
		) {
			throw new TypeError('result must be "pass", "fail", or "skip"');
		}
		if (
			typeof record.durationMs !== 'number' ||
			!Number.isFinite(record.durationMs)
		) {
			throw new TypeError('durationMs must be a finite number');
		}
		if (
			record.timestamp !== undefined &&
			Number.isNaN(Date.parse(record.timestamp))
		) {
			throw new TypeError('timestamp must be a valid ISO 8601 string');
		}
		if (
			record.changedFiles !== undefined &&
			!Array.isArray(record.changedFiles)
		) {
			throw new TypeError('changedFiles must be an array');
		}
	}

	const historyPath = getHistoryPath(workingDir);
	const historyDir = path.dirname(historyPath);

	_internals.validateProjectRoot(workingDir!);

	if (!fs.existsSync(historyDir)) {
		fs.mkdirSync(historyDir, { recursive: true });
	}

	withHistoryWriteLock(historyPath, () => {
		// Read existing records ONCE
		const existingRecords = readAllRecords(historyPath, readHistoryForWrite);

		// Sanitize all new records
		const sanitizedRecords = records.map((record) => ({
			...record,
			timestamp: record.timestamp || new Date().toISOString(),
			durationMs: Math.max(0, record.durationMs),
			errorMessage: sanitizeErrorMessage(record.errorMessage),
			stackPrefix: sanitizeStackPrefix(record.stackPrefix),
			changedFiles: sanitizeChangedFiles(record.changedFiles || []),
		}));

		// Append all at once
		existingRecords.push(...sanitizedRecords);

		// Prune: keep only last MAX_HISTORY_PER_TEST records per (testFile, testName)
		const recordsByTest = new Map<string, TestRunRecord[]>();
		for (const rec of existingRecords) {
			const normalizedKey = `${rec.testFile.toLowerCase()}|${rec.testName.toLowerCase()}`;
			if (!recordsByTest.has(normalizedKey)) {
				recordsByTest.set(normalizedKey, []);
			}
			recordsByTest.get(normalizedKey)!.push(rec);
		}

		const prunedRecords: TestRunRecord[] = [];
		for (const [, recs] of recordsByTest) {
			recs.sort(
				(a, b) =>
					new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
			);
			const toKeep = recs.slice(-MAX_HISTORY_PER_TEST);
			prunedRecords.push(...toKeep);
		}

		prunedRecords.sort(
			(a, b) =>
				new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
		);

		// Enforce the global entry + key caps on every append (#2483, critic
		// N3 — no cadence) after the per-test prune and final age sort.
		const cappedRecords = enforceGlobalHistoryCaps(prunedRecords);

		// Write atomically ONCE
		try {
			const lines = cappedRecords.map((rec) => JSON.stringify(rec));
			const content = `${lines.join('\n')}\n`;
			publishHistory(historyPath, content);
		} catch (err) {
			throw new Error(
				`Failed to write test history: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	});
}

export function appendTestRun(
	record: TestRunRecord,
	workingDir?: string,
): void {
	// Validate required string fields
	if (typeof record.testFile !== 'string' || record.testFile.length === 0) {
		throw new TypeError('testFile must be a non-empty string');
	}
	if (typeof record.testName !== 'string' || record.testName.length === 0) {
		throw new TypeError('testName must be a non-empty string');
	}
	if (typeof record.taskId !== 'string' || record.taskId.length === 0) {
		throw new TypeError('taskId must be a non-empty string');
	}

	// Validate result type
	if (
		record.result !== 'pass' &&
		record.result !== 'fail' &&
		record.result !== 'skip'
	) {
		throw new TypeError('result must be "pass", "fail", or "skip"');
	}

	// Validate durationMs is a finite number
	if (
		typeof record.durationMs !== 'number' ||
		!Number.isFinite(record.durationMs)
	) {
		throw new TypeError('durationMs must be a finite number');
	}

	// Validate timestamp format if provided
	if (
		record.timestamp !== undefined &&
		Number.isNaN(Date.parse(record.timestamp))
	) {
		throw new TypeError('timestamp must be a valid ISO 8601 string');
	}

	// Validate changedFiles is an array if provided
	if (
		record.changedFiles !== undefined &&
		!Array.isArray(record.changedFiles)
	) {
		throw new TypeError('changedFiles must be an array');
	}

	// Sanitize and validate fields
	const sanitizedRecord: TestRunRecord = {
		...record,
		timestamp: record.timestamp || new Date().toISOString(),
		durationMs: Math.max(0, record.durationMs),
		errorMessage: sanitizeErrorMessage(record.errorMessage),
		stackPrefix: sanitizeStackPrefix(record.stackPrefix),
		changedFiles: sanitizeChangedFiles(record.changedFiles || []),
	};

	const historyPath = getHistoryPath(workingDir);
	const historyDir = path.dirname(historyPath);

	// Guard: reject writes to subdirectories of projects that already have .swarm/
	_internals.validateProjectRoot(workingDir!);

	// Create directory if it doesn't exist
	if (!fs.existsSync(historyDir)) {
		fs.mkdirSync(historyDir, { recursive: true });
	}

	withHistoryWriteLock(historyPath, () => {
		// Read existing records
		const existingRecords = readAllRecords(historyPath, readHistoryForWrite);

		// Append new record
		existingRecords.push(sanitizedRecord);

		// Prune: keep only last 20 records per (testFile, testName)
		const recordsByTest = new Map<string, TestRunRecord[]>();
		for (const rec of existingRecords) {
			const normalizedKey = `${rec.testFile.toLowerCase()}|${rec.testName.toLowerCase()}`;
			if (!recordsByTest.has(normalizedKey)) {
				recordsByTest.set(normalizedKey, []);
			}
			recordsByTest.get(normalizedKey)!.push(rec);
		}

		// Rebuild with pruning
		const prunedRecords: TestRunRecord[] = [];
		for (const [, records] of recordsByTest) {
			// Sort by timestamp ascending within each test key
			records.sort(
				(a, b) =>
					new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
			);
			// Keep only last MAX_HISTORY_PER_TEST records
			const toKeep = records.slice(-MAX_HISTORY_PER_TEST);
			prunedRecords.push(...toKeep);
		}

		// Sort final output by timestamp (oldest first)
		prunedRecords.sort(
			(a, b) =>
				new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
		);

		// Enforce the global entry + key caps on every append (#2483, critic
		// N3 — no cadence) after the per-test prune and final age sort.
		const cappedRecords = enforceGlobalHistoryCaps(prunedRecords);

		// Write atomically: temp file + rename to prevent corruption on crash
		try {
			const lines = cappedRecords.map((rec) => JSON.stringify(rec));
			const content = `${lines.join('\n')}\n`;
			publishHistory(historyPath, content);
		} catch (err) {
			throw new Error(
				`Failed to write test history: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	});
}

/**
 * Replace the history file through a temp file. The temp name is unique: a
 * writer that lost its stale lock must not publish the new owner's half-written
 * temp file.
 */
function publishHistory(historyPath: string, content: string): void {
	removeAbandonedTemps(historyPath);
	const token = randomBytes(6).toString('hex');
	const tempPath = `${historyPath}.tmp.${process.pid}.${token}`;
	try {
		fs.writeFileSync(tempPath, content, 'utf-8');
		renameSyncWithRetry(tempPath, historyPath);
	} catch (error) {
		try {
			unlinkSyncWithRetry(tempPath);
		} catch {
			// Never created, or still locked: a later write removes it when it is old.
		}
		throw error;
	}
}

/** Remove temp files that a crashed writer left, the old fixed name included. */
function removeAbandonedTemps(historyPath: string): void {
	const dir = path.dirname(historyPath);
	const prefix = `${path.basename(historyPath)}.tmp`;
	try {
		for (const name of fs.readdirSync(dir)) {
			if (!name.startsWith(prefix)) continue;
			if (!/^(\.\d+\.[0-9a-f]{12})?$/.test(name.slice(prefix.length))) continue;
			const target = path.join(dir, name);
			try {
				const age = Date.now() - fs.lstatSync(target).mtimeMs;
				if (age >= HISTORY_TEMP_ABANDONED_MS) fs.unlinkSync(target);
			} catch {
				// Locked or already gone; the next write tries again.
			}
		}
	} catch {
		// Cleanup never blocks a write.
	}
}

/** Consecutive Windows denials (about 250 ms) tolerated with no lock visible. */
const HISTORY_WRITE_LOCK_MAX_UNSEEN_DENIALS = 25;

function sleepSync(ms: number): void {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		// Intentional short, bounded busy wait for synchronous lock retries.
	}
}

/**
 * Under Bun on Windows, deleting a folder that another process has open gives
 * EFAULT when that handle does not share reading, and EBUSY when it shares
 * reading but not deleting. Bun also gives EFAULT for an invalid name; that
 * error is reported after the waits.
 */
const HISTORY_WRITE_LOCK_RELEASE_RETRY_CODES = new Set([
	'EBUSY',
	'EPERM',
	'EFAULT',
	'ENOTEMPTY',
]);

/** Codes that Windows gives for a history file that another process holds. */
const HISTORY_READ_RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Waits on Windows between read attempts or release attempts: 385 ms each. */
const HISTORY_RETRY_DELAYS_MS = [10, 25, 50, 100, 200] as const;

/**
 * Release the lock. An outside handle (scanner, indexer) can make the removal
 * fail on Windows, and a lock that stays blocks every writer until it is stale,
 * so the removal is retried. The write has already succeeded or failed by now:
 * this function never throws, it reports a lock that it cannot remove.
 *
 * A writer that held the lock past the stale limit may have lost it to another
 * writer. Normally only a stale lock is replaced during a write, so the
 * replacement is newer by at least that limit; half of it leaves room for
 * coarse file timestamps. The exception: when two writers break the same stale
 * lock, one of them can remove the fresh lock of the other. That replacement is
 * only a moment newer, and the first attempt does not detect it. A lock that is
 * gone before the first attempt was also lost to another writer. Both reported
 * cases mean that one of the two writers may have lost a record.
 *
 * During the waits here the lock can go away and another writer can take the
 * free path at once. So a retry deletes only a lock whose timestamp is still the
 * one read just after the last failed delete. That delete can change it: if an
 * outside process put files in this writer's lock, it may remove some of them
 * before it fails. The check makes the race small but does not close it: the
 * reads and the deletes are separate calls.
 */
function releaseHistoryWriteLock(
	lockPath: string,
	acquiredMtimeMs: number | undefined,
): void {
	let ownMtimeMs = acquiredMtimeMs;
	for (let attempt = 0; ; attempt++) {
		try {
			const mtimeMs = fs.lstatSync(lockPath).mtimeMs;
			const newerMs = mtimeMs - (ownMtimeMs ?? mtimeMs);
			if (newerMs > HISTORY_WRITE_LOCK_STALE_MS / 2) {
				warnWriteLockLost();
				return;
			}
			if (attempt > 0 && newerMs !== 0) {
				advisoryWarn(
					`[test-history] the write lock changed during its release, so it was left in place; if no other writer owns it, test history may miss records until it is ${HISTORY_WRITE_LOCK_STALE_MS / 1000} s old`,
				);
				return;
			}
			try {
				fs.rmSync(lockPath, { recursive: true, force: true });
			} catch (error) {
				ownMtimeMs = readMtimeMs(lockPath) ?? mtimeMs;
				throw error;
			}
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT') {
				if (attempt === 0) warnWriteLockLost();
				return;
			}
			const delay = HISTORY_RETRY_DELAYS_MS[attempt];
			if (
				process.platform !== 'win32' ||
				!HISTORY_WRITE_LOCK_RELEASE_RETRY_CODES.has(code ?? '') ||
				delay === undefined
			) {
				advisoryWarn(
					`[test-history] could not release the write lock; test history may miss records until it is removed (tried again when it is ${HISTORY_WRITE_LOCK_STALE_MS / 1000} s old): ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			_internals.sleepSync(delay);
		}
	}
}

function readMtimeMs(target: string): number | undefined {
	try {
		return fs.lstatSync(target).mtimeMs;
	} catch {
		return undefined;
	}
}

function warnWriteLockLost(): void {
	advisoryWarn(
		'[test-history] the write lock was removed or taken over during a write; a test history record may be missing',
	);
}

function withHistoryWriteLock<T>(historyPath: string, fn: () => T): T {
	const lockPath = `${historyPath}.write-lock`;
	const deadline = Date.now() + HISTORY_WRITE_LOCK_TIMEOUT_MS;
	let unseenDenials = 0;

	while (true) {
		try {
			fs.mkdirSync(lockPath);
			break;
		} catch (error) {
			const code =
				error instanceof Error && 'code' in error
					? (error as NodeJS.ErrnoException).code
					: undefined;
			const message = error instanceof Error ? error.message : String(error);
			// Windows may report EPERM or EBUSY during lock directory turnover. A
			// real directory at this path confirms contention. If it is already gone,
			// the error looks like a real permission error: retry that only briefly.
			let windowsLock: fs.Stats | undefined;
			let unseen = false;
			if (
				(code === 'EPERM' || code === 'EBUSY') &&
				process.platform === 'win32'
			) {
				try {
					windowsLock = fs.lstatSync(lockPath);
				} catch {
					unseen = true;
				}
			}
			unseenDenials = unseen ? unseenDenials + 1 : 0;
			const contended =
				code === 'EEXIST' ||
				windowsLock?.isDirectory() ||
				(unseen && unseenDenials <= HISTORY_WRITE_LOCK_MAX_UNSEEN_DENIALS);
			if (!contended) {
				throw new Error(`Failed to acquire test history lock: ${message}`);
			}

			if (Date.now() >= deadline) {
				throw new Error(
					`Timed out waiting for test history lock: ${historyPath}${code === 'EEXIST' ? '' : ` (last error: ${message})`}`,
				);
			}

			try {
				const lockStat = windowsLock ?? fs.statSync(lockPath);
				if (Date.now() - lockStat.mtimeMs >= HISTORY_WRITE_LOCK_STALE_MS) {
					// The probe may describe a previous owner. Recheck before reaping.
					if (windowsLock) {
						const current = fs.lstatSync(lockPath);
						if (!current.isDirectory() || current.mtimeMs !== lockStat.mtimeMs)
							continue;
					}
					fs.rmSync(lockPath, { recursive: true, force: true });
					continue;
				}
			} catch {
				// lock disappeared between checks; retry acquisition
			}

			const remainingMs = Math.max(0, deadline - Date.now());
			const sleepMs = Math.min(HISTORY_WRITE_LOCK_BACKOFF_MS, remainingMs);
			if (sleepMs > 0) {
				_internals.sleepSync(sleepMs);
			}
		}
	}

	// Without a timestamp the first release attempt cannot check the owner.
	const acquiredMtimeMs = readMtimeMs(lockPath);
	try {
		return fn();
	} finally {
		releaseHistoryWriteLock(lockPath, acquiredMtimeMs);
	}
}

function readHistoryText(historyPath: string): string {
	return fs.readFileSync(historyPath, 'utf-8');
}

/**
 * Read the history for a rewrite under the write lock. On Windows an outside
 * handle can deny the read for a moment, so it is retried. A read that keeps
 * failing throws: an empty result would replace the saved history.
 */
function readHistoryForWrite(historyPath: string): string {
	for (let attempt = 0; ; attempt++) {
		try {
			return readHistoryText(historyPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			const delay = HISTORY_RETRY_DELAYS_MS[attempt];
			if (
				process.platform !== 'win32' ||
				!HISTORY_READ_RETRY_CODES.has(code ?? '') ||
				delay === undefined
			) {
				throw error;
			}
			_internals.sleepSync(delay);
		}
	}
}

function readAllRecords(
	historyPath: string,
	readText: (historyPath: string) => string = readHistoryText,
): TestRunRecord[] {
	try {
		const content = readText(historyPath);
		const lines = content.split('\n');
		const records: TestRunRecord[] = [];

		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.length === 0) {
				continue;
			}
			try {
				const parsed = JSON.parse(trimmed);
				const record = parseStoredRecord(parsed);
				if (record) {
					records.push(record);
				}
			} catch {
				// Skip corrupted JSON lines silently
			}
		}

		return records;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// Not existsSync: it also says "no" when the check itself fails, and an
		// append would then replace the saved history with only the new record.
		if (code === 'ENOENT' || code === 'ENOTDIR') return [];
		throw new Error(
			`Failed to read test history: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

export function getTestHistory(
	testFile: string,
	workingDir?: string,
): TestRunRecord[] {
	const historyPath = getHistoryPath(workingDir);
	const allRecords = readAllRecords(historyPath);

	const normalizedSearchFile = testFile.toLowerCase();

	// Filter records for the given testFile with case-insensitive comparison
	const filtered = allRecords.filter((rec) => {
		return rec.testFile.toLowerCase() === normalizedSearchFile;
	});

	// Sort by timestamp (oldest first)
	filtered.sort(
		(a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
	);

	return filtered;
}

export function getAllHistory(workingDir?: string): TestRunRecord[] {
	const historyPath = getHistoryPath(workingDir);
	const records = readAllRecords(historyPath);

	// Sort by timestamp (oldest first)
	records.sort(
		(a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
	);

	return records;
}

/**
 * DI seam for testability. Contains functions that tests may override.
 */
export const _internals: {
	validateProjectRoot: typeof validateProjectRoot;
	sleepSync: (ms: number) => void;
} = {
	validateProjectRoot,
	sleepSync,
} as const;
