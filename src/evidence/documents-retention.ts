/**
 * Retention for the web_search / web_fetch documents cache at
 * `.swarm/evidence-cache/documents.jsonl`.
 *
 * Background (issue #1184): `writeEvidenceDocuments` in `./documents.ts` is
 * purely append-only. Without this module the cache grows without bound.
 * This module provides a bounded, project-root-contained, atomic-rewrite
 * prune that is invoked only via `/swarm archive` and `/swarm finalize`
 * (never on the plugin init path — AGENTS.md invariant #1).
 *
 * Design contract (mirrors `archiveEvaluationArtifacts` in
 * `../evaluation/retention.ts` where applicable):
 *   - Optional byte cap and optional record-count cap. When both are unset the
 *     prune is a no-op (current append-only behavior preserved exactly).
 *   - Corrupt rows (failed `JSON.parse`) are dropped from the rewrite and
 *     reported via `corrupt` count. They are NOT relocated to a sidecar —
 *     matches the "report, don't relocate" precedent in
 *     `archiveEvaluationArtifacts` (retention.ts:246-254), while still
 *     preserving the bounded-growth contract (a corrupt row otherwise counts
 *     toward caps forever).
 *   - Atomic rewrite via temp file + fsync + rename. NOT under
 *     `withEvidenceLock`: web_search/web_fetch are hot paths and forcing a
 *     lockfile round-trip on every capture is an unjustified latency tax
 *     (issue-tracer critic item #2). Rows appended during the prune are copied
 *     directly before the rename; the next prune applies the caps to them. A
 *     row appended between that copy and the rename is silently lost from the
 *     cache. This short window is accepted because refs are
 *     content-addressed (`evd_<sha256[:16]>`) so a lost row's ref
 *     re-materializes on the next capture of the same content, and because
 *     the prune runs only via explicit `/swarm archive` / `/swarm finalize`,
 *     not on every write.
 *   - Two passes over one open file. The first pass keeps a small index entry
 *     per row (sort key with the first 64 bytes, position, length); the
 *     second pass copies the surviving rows. Memory follows the caps, not the
 *     file size, so a file of any size can be pruned (issue #4331: a prune that
 *     refused files above 100 MiB could never recover one).
 *   - When more than `MAX_INDEX_ROWS` rows fit the caps, the prune aborts,
 *     writes nothing, and leaves the file byte-identical. Only a byte cap
 *     without a record cap can reach this, so a record cap always resolves it.
 *   - Windows-safe rename: `EPERM`/`EBUSY`/`ENOTEMPTY`/`EACCES` are retried
 *     with bounded backoff (5× / 10ms). On final failure the temp file is
 *     removed and the original is left untouched (fail-safe).
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { validateSwarmPath } from '../hooks/utils';
import { warn } from '../utils';
import { assertProjectRoot } from '../utils/project-boundary';

const EVIDENCE_CACHE_FILE = 'evidence-cache/documents.jsonl';

/** Largest single read. */
const READ_CHUNK_BYTES = 256 * 1024;

/**
 * A longer row is dropped as corrupt, so that one endless line cannot fill the
 * memory. `documents.ts` caps the text of a record at 4000 characters.
 */
const MAX_ROW_BYTES = 16 * 1024 * 1024;

/** Above the largest `evidence.cache_max_records` (100 000). */
const MAX_INDEX_ROWS = 500_000;

/** Longest part of a row's time, and of its text, that the index keeps. */
const MAX_KEY_LENGTH = 64;

/** What an abort means and how to resolve it, for the command reports. */
export const DOCUMENTS_CACHE_ABORT_NOTICE = `more than ${MAX_INDEX_ROWS} records fit the byte cap, so the file was left untouched. Set \`evidence.cache_max_records\` to prune it.`;

/** Windows-safe rename retry shape (mirrors `readSwarmFileAsync` in hooks/utils.ts). */
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 10;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);

export interface DocumentsRetentionResult {
	/** Total valid (parseable) rows read before pruning. Excludes corrupt rows. */
	inventory: number;
	/** Rows marked for deletion by the policy (same as `inventory - surviving`). */
	selected: number;
	/** Rows actually removed from the file. Always 0 when `dryRun` or `aborted`. */
	archived: number;
	/** Unparseable rows dropped from the rewrite (count only; not preserved). */
	corrupt: number;
	/** File size in bytes before the prune (0 if the file did not exist). */
	bytesBefore: number;
	/** File size in bytes after the prune. Equal to `bytesBefore` on no-op. */
	bytesAfter: number;
	/** True when the prune produced no file mutation. */
	dryRun: boolean;
	/**
	 * True when more than `MAX_INDEX_ROWS` rows fit the caps. On abort the file
	 * is left byte-identical — no temp file, no rewrite, no sidecar.
	 */
	aborted: boolean;
	/** Why the prune failed; the file is unchanged. Set by `archiveEvidence`. */
	error?: string;
}

export interface PruneEvidenceDocumentsArgs {
	directory: string;
	/** Optional byte cap. When omitted, no byte-based pruning. */
	maxBytes?: number;
	/** Optional record-count cap. When omitted, no count-based pruning. */
	maxRecords?: number;
	/** When true, compute the plan but write nothing. */
	dryRun?: boolean;
}

/** Where a valid row is in the file, and its sort key. */
interface RowEntry {
	capturedAt: string;
	/** First characters of the row: its `id`, for a row from `documents.ts`. */
	prefix: string;
	/** Byte position of the row in the file. */
	offset: number;
	/** Byte length of the row plus one newline. */
	bytes: number;
}

/** Internal DI seam (AGENTS.md invariant #7 — preferred over mock.module). */
export const _internals: {
	stat: (path: string) => Promise<fs.Stats>;
	open: (path: string) => Promise<fsp.FileHandle>;
	maxIndexRows: number;
	/** Sorts the whole index, so a test can see its size. */
	sortIndex: (entries: RowEntry[]) => void;
	openSync: (path: string, flags: fs.OpenMode) => number;
	writeSync: (fd: number, data: Uint8Array) => number;
	fsyncSync: (fd: number) => void;
	closeSync: (fd: number) => void;
	renameWithRetry: (src: string, dst: string) => Promise<void>;
	unlink: (path: string) => Promise<void>;
} = {
	stat: (p) => fsp.stat(p),
	open: (p) => fsp.open(p, 'r'),
	maxIndexRows: MAX_INDEX_ROWS,
	sortIndex: (entries) => {
		entries.sort(oldestFirst);
	},
	openSync: (p, flags) => fs.openSync(p, flags),
	writeSync: (fd, data) => fs.writeSync(fd, data),
	fsyncSync: (fd) => fs.fsyncSync(fd),
	closeSync: (fd) => fs.closeSync(fd),
	renameWithRetry: atomicRenameWithRetry,
	unlink: (p) => fsp.unlink(p),
};

/**
 * Atomic rename with bounded retry for Windows.
 *
 * On Windows, `fs.rename` over an existing file can fail with `EPERM` when
 * another handle (e.g. a concurrent `appendFile` from web_search) holds the
 * target. We retry the rename a bounded number of times with a short backoff
 * (the `readSwarmFileAsync` precedent in `hooks/utils.ts:263` uses the same
 * 5× / 10ms shape for the macOS rename-visibility race). On final failure we
 * rethrow — the caller is responsible for cleaning up the temp file.
 *
 * The optional `renameFn` is a test seam (defaults to `fsp.rename`) so the
 * retry loop can be exercised deterministically on non-Windows hosts.
 */
export async function atomicRenameWithRetry(
	src: string,
	dst: string,
	renameFn: (s: string, d: string) => Promise<void> = fsp.rename,
): Promise<void> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
		try {
			await renameFn(src, dst);
			return;
		} catch (err) {
			lastErr = err;
			const code = (err as NodeJS.ErrnoException)?.code;
			if (!code || !RENAME_RETRY_CODES.has(code)) {
				throw err;
			}
			if (attempt < RENAME_MAX_ATTEMPTS - 1) {
				await new Promise((resolve) => setTimeout(resolve, RENAME_BACKOFF_MS));
			}
		}
	}
	throw lastErr;
}

function emptyResult(dryRun: boolean): DocumentsRetentionResult {
	return {
		inventory: 0,
		selected: 0,
		archived: 0,
		corrupt: 0,
		bytesBefore: 0,
		bytesAfter: 0,
		dryRun,
		aborted: false,
	};
}

/**
 * Oldest first by `capturedAt` (ISO string). All rows of one capture share that
 * time, so the row text decides next, then the position in the file.
 */
function oldestFirst(a: RowEntry, b: RowEntry): number {
	return (
		a.capturedAt.localeCompare(b.capturedAt) ||
		a.prefix.localeCompare(b.prefix) ||
		a.offset - b.offset
	);
}

/**
 * Keeps the newest rows that fit the caps. When it trims does not change the
 * result: every row older than a dropped row would be dropped too.
 */
class SurvivorIndex {
	private entries: RowEntry[] = [];
	private bytes = 0;
	private newestDropped: RowEntry | null = null;

	constructor(
		private readonly maxRecords: number,
		private readonly maxBytes: number,
		private readonly maxRows: number,
	) {}

	/** False when more rows fit the caps than the index may keep. */
	add(entry: RowEntry): boolean {
		if (this.newestDropped && oldestFirst(entry, this.newestDropped) < 0) {
			return true;
		}
		this.entries.push(entry);
		this.bytes += entry.bytes;
		// Only at twice a limit, so that sorting stays cheap per row.
		if (
			this.entries.length > 2 * Math.min(this.maxRecords, this.maxRows) ||
			this.bytes > 2 * this.maxBytes
		) {
			return this.trim();
		}
		return true;
	}

	/**
	 * Surviving rows in file order, so that the copy reads long ranges. Null when
	 * the index may not keep them all.
	 */
	finish(): RowEntry[] | null {
		if (!this.trim()) return null;
		return this.entries.sort((a, b) => a.offset - b.offset);
	}

	private trim(): boolean {
		_internals.sortIndex(this.entries);
		// Count cap first; the byte cap then drops the oldest of what is left.
		const countDrop = this.entries.length - this.maxRecords;
		let drop = 0;
		while (
			drop < this.entries.length &&
			(drop < countDrop || this.bytes > this.maxBytes)
		) {
			this.bytes -= this.entries[drop].bytes;
			drop++;
		}
		if (drop > 0) {
			this.newestDropped = this.entries[drop - 1];
			this.entries = this.entries.slice(drop);
		}
		return this.entries.length <= this.maxRows;
	}
}

/** The row's time ('' when it has none), or null when it is no JSON object. */
function readCapturedAt(row: Buffer): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.toString('utf8'));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return null;
	}
	const { capturedAt } = parsed as { capturedAt?: unknown };
	if (typeof capturedAt !== 'string') return '';
	if (capturedAt.length <= MAX_KEY_LENGTH) return capturedAt;
	// Through a buffer: a plain slice can keep the whole string in memory.
	return Buffer.from(capturedAt.slice(0, MAX_KEY_LENGTH)).toString('utf8');
}

/**
 * Calls `onRow` for each line after `start` that is not empty, without its LF
 * or CRLF. `row` is valid only during the call, and null for a line above
 * `MAX_ROW_BYTES`. Stops when `onRow` returns false. Returns the position after
 * the last byte that it read.
 */
async function scanRows(
	file: fsp.FileHandle,
	start: number,
	onRow: (row: Buffer | null, offset: number) => boolean,
): Promise<number> {
	const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
	let position = start;
	// The start of a row whose end is in a later chunk. An oversized row is only
	// counted, not kept.
	let carry: Buffer[] = [];
	let carryBytes = 0;

	const endRow = (tail: Buffer, end: number): boolean => {
		const length = carryBytes + tail.length;
		let row: Buffer | null = null;
		if (length <= MAX_ROW_BYTES) {
			row = carryBytes > 0 ? Buffer.concat([...carry, tail]) : tail;
			if (row[length - 1] === 0x0d) row = row.subarray(0, length - 1);
		}
		carry = [];
		carryBytes = 0;
		return row?.length === 0 || onRow(row, end - length);
	};

	for (;;) {
		const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
		if (bytesRead === 0) break;
		const data = chunk.subarray(0, bytesRead);
		let rowStart = 0;
		for (
			let newline = data.indexOf(0x0a);
			newline !== -1;
			newline = data.indexOf(0x0a, rowStart)
		) {
			if (!endRow(data.subarray(rowStart, newline), position + newline)) {
				return position + bytesRead;
			}
			rowStart = newline + 1;
		}
		carryBytes += bytesRead - rowStart;
		if (carryBytes > MAX_ROW_BYTES) carry = [];
		else if (rowStart < bytesRead) {
			carry.push(Buffer.from(data.subarray(rowStart)));
		}
		position += bytesRead;
	}
	endRow(Buffer.alloc(0), position);
	return position;
}

/** First pass: read every row and select the survivors. Null when aborted. */
async function selectSurvivors(
	file: fsp.FileHandle,
	maxRecords: number,
	maxBytes: number,
): Promise<{
	survivors: RowEntry[] | null;
	inventory: number;
	corrupt: number;
	/** Where the scan ended. Later rows were appended during the prune. */
	end: number;
	/**
	 * Position of a corrupt last row. It can be an append that was only partly
	 * visible.
	 */
	corruptTail: number | null;
}> {
	const index = new SurvivorIndex(
		maxRecords,
		maxBytes,
		_internals.maxIndexRows,
	);
	let inventory = 0;
	let corrupt = 0;
	let fits = true;
	let corruptTail: number | null = null;
	const end = await scanRows(file, 0, (row, offset) => {
		const capturedAt = row && readCapturedAt(row);
		if (row === null || capturedAt === null) {
			corrupt++;
			corruptTail = offset;
			return true;
		}
		corruptTail = null;
		inventory++;
		fits = index.add({
			capturedAt,
			prefix: row.toString('utf8', 0, MAX_KEY_LENGTH),
			offset,
			bytes: row.length + 1,
		});
		return fits;
	});
	return {
		survivors: fits ? index.finish() : null,
		inventory,
		corrupt,
		end,
		corruptTail,
	};
}

function writeAll(fd: number, data: Buffer): void {
	for (let written = 0; written < data.length; ) {
		const count = _internals.writeSync(fd, data.subarray(written));
		if (!(count > 0)) throw new Error('the temp file took no data');
		written += count;
	}
}

/** Second pass: copy the rows to `fd`, each with one LF. */
async function copyRows(
	file: fsp.FileHandle,
	fd: number,
	rows: RowEntry[],
): Promise<void> {
	const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES + 1);
	for (let next = 0; next < rows.length; ) {
		let position = rows[next].offset;
		let end = position;
		// Rows that follow each other in the file are one range. Their LFs are in
		// the range; the last LF can be missing in the file, so it is added.
		do {
			end = rows[next].offset + rows[next].bytes;
			next++;
		} while (next < rows.length && rows[next].offset === end);
		end--;
		while (position < end) {
			const { bytesRead } = await file.read(
				buffer,
				0,
				Math.min(READ_CHUNK_BYTES, end - position),
				position,
			);
			if (bytesRead === 0) throw new Error('the cache file became shorter');
			position += bytesRead;
			let length = bytesRead;
			if (position === end) buffer[length++] = 0x0a;
			writeAll(fd, buffer.subarray(0, length));
		}
	}
}

/**
 * Copies the valid rows that were appended during the prune. `recovered` is true
 * when the row at `corruptTail` is complete now.
 */
async function copyAppendedRows(
	file: fsp.FileHandle,
	fd: number,
	end: number,
	corruptTail: number | null,
): Promise<{ bytes: number; recovered: boolean }> {
	let bytes = 0;
	let recovered = false;
	await scanRows(file, corruptTail ?? end, (row, offset) => {
		if (row && readCapturedAt(row) !== null) {
			writeAll(fd, Buffer.concat([row, Buffer.from('\n')]));
			bytes += row.length + 1;
			if (offset === corruptTail) recovered = true;
		}
		return true;
	});
	return { bytes, recovered };
}

/**
 * Atomically rewrite the cache file with the surviving rows and the rows that
 * were appended during the prune. Returns what `copyAppendedRows` returns.
 *
 * Writes to `${filePath}.tmp.${ts}.${pid}`, fsyncs, then renames over the
 * target with Windows-safe retry. On ANY failure the temp file is removed and
 * the original is left untouched (fail-safe: prefer no-change over
 * partial-change). Closes `file`, because Windows refuses to rename over an
 * open file.
 */
async function rewriteAtomic(
	filePath: string,
	file: fsp.FileHandle,
	survivors: RowEntry[],
	end: number,
	corruptTail: number | null,
): ReturnType<typeof copyAppendedRows> {
	const tmpPath = `${filePath}.tmp.${Date.now()}.${process.pid}`;
	try {
		let appended: Awaited<ReturnType<typeof copyAppendedRows>>;
		const fd = _internals.openSync(tmpPath, 'w');
		try {
			await copyRows(file, fd, survivors);
			_internals.fsyncSync(fd);
			// After the slow copy and fsync, so that few rows can still be lost.
			appended = await copyAppendedRows(file, fd, end, corruptTail);
			if (appended.bytes > 0) _internals.fsyncSync(fd);
		} finally {
			_internals.closeSync(fd);
		}
		await file.close();
		await _internals.renameWithRetry(tmpPath, filePath);
		return appended;
	} catch (err) {
		try {
			await _internals.unlink(tmpPath);
		} catch {
			// Best-effort cleanup; the OS will reap an orphaned tmp file.
		}
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`documents-cache rewrite failed: ${msg}`);
	}
}

/**
 * Apply the configured byte/count retention policy to the documents cache.
 *
 * Safe to call on a missing file (returns an idempotent zeroed result) and
 * safe to call with both caps unset (no-op). Never throws for routine cases;
 * surfaces unexpected I/O errors to the caller (archive command fails open).
 */
export async function pruneEvidenceDocuments(
	args: PruneEvidenceDocumentsArgs,
): Promise<DocumentsRetentionResult> {
	assertProjectRoot(args.directory);
	const dryRun = args.dryRun === true;
	const maxBytes =
		args.maxBytes && args.maxBytes > 0 ? args.maxBytes : Infinity;
	const maxRecords =
		args.maxRecords && args.maxRecords > 0 ? args.maxRecords : Infinity;

	const filePath = validateSwarmPath(args.directory, EVIDENCE_CACHE_FILE);

	// Missing file: idempotent no-op. Only ENOENT is treated as "missing";
	// other stat errors (EACCES, EIO, ELOOP, ...) are rethrown so the caller
	// (archive command, fail-open) can log the real cause instead of masking
	// it as a benign missing-file no-op (PRR-002).
	let stat: fs.Stats;
	try {
		stat = await _internals.stat(filePath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT') return emptyResult(dryRun);
		throw err;
	}

	// No caps configured: preserve append-only behavior, report size only.
	if (maxBytes === Infinity && maxRecords === Infinity) {
		return {
			inventory: 0,
			selected: 0,
			archived: 0,
			corrupt: 0,
			bytesBefore: stat.size,
			bytesAfter: stat.size,
			dryRun,
			aborted: false,
		};
	}

	const bytesBefore = stat.size;
	let file: fsp.FileHandle | undefined;
	try {
		let selection: Awaited<ReturnType<typeof selectSurvivors>>;
		try {
			file = await _internals.open(filePath);
			selection = await selectSurvivors(file, maxRecords, maxBytes);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			warn(`documents-cache prune: read failed: ${msg}`);
			throw err;
		}
		const { survivors, inventory, corrupt, end, corruptTail } = selection;
		const unchanged: DocumentsRetentionResult = {
			inventory,
			selected: 0,
			archived: 0,
			corrupt,
			bytesBefore,
			bytesAfter: bytesBefore,
			dryRun,
			aborted: survivors === null,
		};
		if (survivors === null) {
			warn(`documents-cache prune: aborted, ${DOCUMENTS_CACHE_ABORT_NOTICE}`);
			return unchanged;
		}

		const selected = inventory - survivors.length;
		const bytesAfter = survivors.reduce((sum, row) => sum + row.bytes, 0);
		if (dryRun) return { ...unchanged, selected, bytesAfter };
		// Nothing to do — avoid an unnecessary rewrite entirely.
		if (selected === 0 && corrupt === 0) return unchanged;
		const appended = await rewriteAtomic(
			filePath,
			file,
			survivors,
			end,
			corruptTail,
		);
		return {
			...unchanged,
			selected,
			archived: selected,
			corrupt: appended.recovered ? corrupt - 1 : corrupt,
			bytesAfter: bytesAfter + appended.bytes,
		};
	} finally {
		// A second close is a no-op.
		await file?.close();
	}
}
