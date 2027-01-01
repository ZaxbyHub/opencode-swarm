/**
 * Receipt archive files (issue #4328).
 *
 * History is kept forever, in a series of files that each stay under one fixed
 * record and byte cap. File 1 keeps its original name; later files carry a
 * number. The file with the highest number is the active one: rows are only
 * ever added to it. A full file is never written, renamed or deleted again.
 *
 * Every function that reads or writes files here expects the receipt lock to
 * be held, except {@link warmArchiveViews}, which only fills the cache.
 */
import { createHash, type Hash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	listReceiptArchiveFileNames,
	type ReceiptLedgerPaths,
	ReceiptStoreError,
	readBytesIfPresent,
} from './knowledge-receipt-ledger-storage.js';

const ARCHIVE_PREFIX_DOMAIN =
	'opencode-swarm/knowledge-receipt-archive-prefix/v1';
/**
 * Stores whose parsed files stay in memory. All files of one store are kept or
 * dropped together: every commit checks all of them in order, so evicting
 * single files would parse the whole history again under the lock each time.
 */
const MAX_CACHED_STORES = 8;
const PARSE_YIELD_ROWS = 1_000;
const IDENTITY_MODULUS_MASK = (1n << 256n) - 1n;

export interface ArchivePrefixCommitment {
	count: number;
	digest: string;
}

/** What a checkpoint records about the archive files, in file order. */
export interface ArchiveCommitments {
	/** Full files. Present only after the first rotation. */
	segments: ArchivePrefixCommitment[];
	/** The active file. */
	prefix?: ArchivePrefixCommitment;
}

export interface ArchiveCodec<Row, Derived> {
	parse(value: unknown): Row | null;
	key(row: Row): string;
	/** Undefined for rows that no late answer can address. */
	traceId(row: Row): string | undefined;
	/** 0 for the first archived version of a key; higher after each restore. */
	revision(row: Row): number;
	/** Content that must not change when a row moves between files. */
	identity(row: Row): string;
	createDerived(): Derived;
	derive(derived: Derived, row: Row): void;
}

export interface ArchiveView<Derived> {
	filePath: string;
	statKey: string;
	count: number;
	bytes: number;
	/** Highest archived revision per key. */
	revisions: Map<string, number>;
	/** Keys that were restored and archived again. */
	restored: Map<string, number>;
	traceIds: Set<string>;
	identitySum: bigint;
	canonical: Hash;
	derived: Derived;
}

export interface LoadedArchives<Row, Derived> {
	views: Array<ArchiveView<Derived>>;
	/** Archived rows that are still live after an interrupted compaction. */
	stillLive: Row[];
}

export interface LiveAuthority<Row> {
	recordCount: number;
	commitments: ArchiveCommitments;
	rows: ReadonlyMap<string, Row>;
}

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype ||
			Object.getPrototypeOf(value) === null)
	);
}

export function stableReceiptJson(value: unknown): string {
	if (value === null) return 'null';
	if (
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		const encoded = JSON.stringify(value);
		if (encoded === undefined) {
			throw new Error('receipt identity contains an unsupported value');
		}
		return encoded;
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableReceiptJson(item)).join(',')}]`;
	}
	if (!isPlainRecord(value)) {
		throw new Error('receipt identity contains a non-record value');
	}
	const keys = Object.keys(value)
		.filter((key) => value[key] !== undefined)
		.sort();
	return `{${keys
		.map((key) => `${JSON.stringify(key)}:${stableReceiptJson(value[key])}`)
		.join(',')}}`;
}

export function startCanonicalDigest(domain: string): Hash {
	return createHash('sha256').update(`${domain}\n`, 'utf8');
}

export function addCanonicalRecord(hash: Hash, record: unknown): void {
	const encoded = Buffer.from(stableReceiptJson(record), 'utf8');
	hash.update(`${encoded.byteLength}:`, 'utf8');
	hash.update(encoded);
	hash.update('\n', 'utf8');
}

/**
 * Order-independent sum of row hashes, so that moving a row between the journal
 * and any archive file leaves the total unchanged. This detects change, not
 * forgery: a process that can edit `.swarm` can also recompute an ordered hash.
 */
export function addIdentity(sum: bigint, content: string): bigint {
	return (sum + identityHash(content)) & IDENTITY_MODULUS_MASK;
}

export function removeIdentity(sum: bigint, content: string): bigint {
	return (sum - identityHash(content)) & IDENTITY_MODULUS_MASK;
}

function identityHash(content: string): bigint {
	return BigInt(`0x${createHash('sha256').update(content).digest('hex')}`);
}

function corrupt(message: string): ReceiptStoreError {
	return new ReceiptStoreError('store_corrupt', message);
}

/**
 * A missing or damaged archive file. The message stays as it is for every
 * reader; repair uses `filePath` to tell the operator which file to restore.
 */
export class ReceiptArchiveFileError extends ReceiptStoreError {
	constructor(
		message: string,
		readonly filePath: string,
	) {
		super('store_corrupt', message);
	}
}

/** The step when the journal and its archive files no longer fit together. */
export const restoreAllStep = ({ journal }: ReceiptLedgerPaths): string =>
	`Next step: an operator keeps a copy of the present receipt files, restores ${path.basename(journal)} and all archive files together from one backup, then runs the repair again`;

/**
 * What an operator must do about an archive error that stopped a repair. A
 * repair cannot rebuild an archive file, and it checks them before any write.
 * Without a readable journal record (`journalReadable` false) nothing shows
 * which copy of an archive file matches.
 */
export function describeArchiveFault(
	paths: ReceiptLedgerPaths,
	commitments: ArchiveCommitments,
	journalReadable: boolean,
	error: ReceiptStoreError,
): string {
	const unchanged = 'Repair changed no receipt file';
	const journal = path.basename(paths.journal);
	const restoreAll = restoreAllStep(paths);
	if (!(error instanceof ReceiptArchiveFileError)) {
		return `${error.message}. The journal ${journal} is damaged or does not match the archive files. ${unchanged}. ${restoreAll}`;
	}
	const file = path.basename(error.filePath);
	if (!journalReadable) {
		return `archive file ${file} is missing or damaged (${error.message}), and no record of the journal ${journal} is readable. ${unchanged}. ${restoreAll}`;
	}
	const sealed = commitments.segments.some(
		(_, index) => archiveFilePath(paths, index + 1) === error.filePath,
	);
	const copy = sealed
		? 'This file was full and never changes, so any undamaged copy of it matches'
		: 'This file still grows, so an older copy matches only if it holds every committed row';
	return `archive file ${file} is missing or damaged (${error.message}). ${unchanged} and cannot rebuild an archive file. Next step: an operator restores a copy of ${file} that holds every row committed so far, then runs the repair again. ${copy}`;
}

/** Name the file in a corruption that was found while `read` used that file. */
async function inArchiveFile<T>(
	filePath: string,
	read: () => Promise<T>,
): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof ReceiptStoreError && error.code === 'store_corrupt') {
			throw new ReceiptArchiveFileError(error.message, filePath);
		}
		throw error;
	}
}

export function archiveFilePath(
	paths: ReceiptLedgerPaths,
	fileNumber: number,
): string {
	return fileNumber === 1
		? paths.archive
		: path.join(
				path.dirname(paths.archive),
				`knowledge-receipts-v2-archive.${fileNumber}.jsonl`,
			);
}

function listArchiveFiles(paths: ReceiptLedgerPaths): string[] {
	const files = listReceiptArchiveFileNames(path.dirname(paths.archive)).map(
		(name) => path.join(path.dirname(paths.archive), name),
	);
	for (let index = 0; index < files.length; index++) {
		if (files[index] !== archiveFilePath(paths, index + 1)) {
			const missing = archiveFilePath(paths, index + 1);
			throw new ReceiptArchiveFileError(
				`receipt archive file is missing: ${path.basename(missing)}`,
				missing,
			);
		}
	}
	return files;
}

function statKeyOf(filePath: string): string {
	const info = fs.lstatSync(filePath);
	return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

function decodeLines(raw: Buffer): string[] {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
	} catch {
		throw corrupt('receipt archive is not valid UTF-8');
	}
	if (text === '') return [];
	const lines = text.split('\n');
	if (lines.at(-1) === '') lines.pop();
	return lines;
}

function parseLine<Row>(
	line: string,
	codec: Pick<ArchiveCodec<Row, unknown>, 'parse'>,
): Row {
	if (!line) throw corrupt('receipt archive contains an empty summary line');
	let row: Row | null = null;
	try {
		row = codec.parse(JSON.parse(line));
	} catch {
		row = null;
	}
	if (!row) throw corrupt('receipt archive contains an invalid summary');
	return row;
}

function addRowToView<Row, Derived>(
	view: ArchiveView<Derived>,
	row: Row,
	codec: ArchiveCodec<Row, Derived>,
): void {
	const key = codec.key(row);
	const revision = codec.revision(row);
	const known = view.revisions.get(key);
	if (known !== undefined && known >= revision) {
		throw corrupt('receipt archive contains duplicate summaries');
	}
	view.revisions.set(key, revision);
	if (revision > 0) view.restored.set(key, revision);
	const traceId = codec.traceId(row);
	if (traceId !== undefined) view.traceIds.add(traceId);
	view.identitySum = addIdentity(view.identitySum, codec.identity(row));
	addCanonicalRecord(view.canonical, row);
	codec.derive(view.derived, row);
	view.count++;
}

function emptyView<Row, Derived>(
	filePath: string,
	codec: ArchiveCodec<Row, Derived>,
): ArchiveView<Derived> {
	return {
		filePath,
		statKey: '',
		count: 0,
		bytes: 0,
		revisions: new Map(),
		restored: new Map(),
		traceIds: new Set(),
		identitySum: 0n,
		canonical: startCanonicalDigest(ARCHIVE_PREFIX_DOMAIN),
		derived: codec.createDerived(),
	};
}

/** Directory of the store, then file path. The last store used is last. */
const viewCache = new Map<string, Map<string, ArchiveView<unknown>>>();

function cacheView(view: ArchiveView<unknown>): void {
	const store = path.dirname(view.filePath);
	const views = viewCache.get(store) ?? new Map();
	views.set(view.filePath, view);
	viewCache.delete(store);
	viewCache.set(store, views);
	while (viewCache.size > _internals.maxCachedStores) {
		const oldest = viewCache.keys().next().value;
		if (oldest === undefined) break;
		viewCache.delete(oldest);
	}
}

function cachedView(filePath: string): ArchiveView<unknown> | undefined {
	return viewCache.get(path.dirname(filePath))?.get(filePath);
}

async function readArchiveFile(
	filePath: string,
	maxBytes: number,
): Promise<Buffer> {
	const raw = await readBytesIfPresent(filePath, maxBytes);
	if (raw === null) {
		throw corrupt(
			`receipt archive file is missing: ${path.basename(filePath)}`,
		);
	}
	return raw;
}

export interface ArchiveLimits {
	maxRecords: number;
	maxBytes: number;
}

async function loadView<Row, Derived>(
	filePath: string,
	codec: ArchiveCodec<Row, Derived>,
	limits: ArchiveLimits,
): Promise<ArchiveView<Derived>> {
	const statKey = statKeyOf(filePath);
	const cached = cachedView(filePath);
	if (cached?.statKey === statKey) {
		cacheView(cached);
		return cached as ArchiveView<Derived>;
	}
	_internals.onParse(filePath);
	const raw = await readArchiveFile(filePath, limits.maxBytes);
	const lines = decodeLines(raw);
	if (lines.length > limits.maxRecords) {
		throw corrupt('receipt archive exceeds the record limit');
	}
	const view = emptyView(filePath, codec);
	view.statKey = statKey;
	// An append adds a missing final newline, so count it now.
	view.bytes =
		raw.byteLength + (raw.byteLength > 0 && raw.at(-1) !== 0x0a ? 1 : 0);
	for (let index = 0; index < lines.length; index++) {
		if (index > 0 && index % PARSE_YIELD_ROWS === 0) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		addRowToView(view, parseLine(lines[index], codec), codec);
	}
	// Cache only bytes that are still the current file.
	if (statKeyOf(filePath) === statKey) cacheView(view);
	return view;
}

/** Parse archive files into the cache before the lock is taken. Best effort. */
export async function warmArchiveViews<Row, Derived>(
	paths: ReceiptLedgerPaths,
	codec: ArchiveCodec<Row, Derived>,
	limits: ArchiveLimits,
): Promise<void> {
	try {
		for (const filePath of listArchiveFiles(paths)) {
			await loadView(filePath, codec, limits);
		}
	} catch {
		// The locked read reports the real error.
	}
}

export async function readArchiveRows<Row>(
	filePath: string,
	codec: Pick<ArchiveCodec<Row, unknown>, 'parse'>,
	limits: ArchiveLimits,
): Promise<Row[]> {
	return decodeLines(await readArchiveFile(filePath, limits.maxBytes)).map(
		(line) => parseLine(line, codec),
	);
}

/** Newest archived version of every row of the traces. Reads each file once. */
export async function readArchivedTraces<Row, Derived>(
	views: ReadonlyArray<ArchiveView<Derived>>,
	traceIds: readonly string[],
	codec: ArchiveCodec<Row, Derived>,
	limits: ArchiveLimits,
): Promise<Map<string, Row>> {
	const found = new Map<string, Row>();
	const keepNewest = (row: Row): void => {
		const key = codec.key(row);
		const known = found.get(key);
		if (!known || codec.revision(row) > codec.revision(known)) {
			found.set(key, row);
		}
	};
	for (const view of views) {
		const wanted = traceIds.filter((traceId) => view.traceIds.has(traceId));
		if (wanted.length === 0) continue;
		const raw = await readArchiveFile(view.filePath, limits.maxBytes);
		for (const traceId of wanted) {
			// Only lines that hold the id text are parsed. The key is not part of the
			// search, so rows with other JSON spacing are found too.
			const needle = Buffer.from(JSON.stringify(traceId));
			let matched = false;
			for (let at = raw.indexOf(needle); at >= 0; ) {
				const start = raw.lastIndexOf(0x0a, at) + 1;
				const newline = raw.indexOf(0x0a, at);
				const end = newline < 0 ? raw.byteLength : newline;
				const [line = ''] = decodeLines(raw.subarray(start, end));
				const row = parseLine(line, codec);
				if (codec.traceId(row) === traceId) {
					matched = true;
					keepNewest(row);
				}
				at = raw.indexOf(needle, end);
			}
			if (matched) continue;
			// Another tool wrote the id with other JSON escapes.
			for (const line of decodeLines(raw)) {
				const row = parseLine(line, codec);
				if (codec.traceId(row) === traceId) keepNewest(row);
			}
		}
	}
	return found;
}

/** Load every archive file and check it against the journal's commitments. */
export async function loadArchives<Row, Derived>(
	paths: ReceiptLedgerPaths,
	live: LiveAuthority<Row>,
	codec: ArchiveCodec<Row, Derived>,
	limits: ArchiveLimits,
): Promise<LoadedArchives<Row, Derived>> {
	const views: Array<ArchiveView<Derived>> = [];
	for (const filePath of listArchiveFiles(paths)) {
		views.push(
			await inArchiveFile(filePath, () => loadView(filePath, codec, limits)),
		);
	}
	// Empty files at the end hold nothing; the next write replaces them.
	while (views.length > 1 && views.at(-1)?.count === 0) views.pop();
	const emptied = views.slice(0, -1).find((view) => view.count === 0);
	if (emptied) {
		throw new ReceiptArchiveFileError(
			'receipt archive has an empty file before a later file',
			emptied.filePath,
		);
	}
	if (live.recordCount === 0 && views.some((view) => view.count > 0)) {
		throw corrupt('receipt archive exists without journal authority');
	}
	const { segments, prefix } = live.commitments;
	const committed = prefix ? [...segments, prefix] : segments;
	if (views.length < committed.length) {
		throw new ReceiptArchiveFileError(
			'receipt archive is shorter than its committed prefix',
			archiveFilePath(paths, views.length + 1),
		);
	}

	// Rows present both live and archived at the same version.
	const stillLive = new Map<string, Row>();
	for (const view of views) {
		let rows: Map<string, Row> | undefined;
		for (const [key, row] of live.rows) {
			const archivedRevision = view.revisions.get(key);
			if (archivedRevision === undefined) continue;
			const liveRevision = codec.revision(row);
			if (liveRevision > archivedRevision) continue;
			rows ??= new Map(
				(await readArchiveRows(view.filePath, codec, limits)).map((item) => [
					codec.key(item),
					item,
				]),
			);
			const archived = rows.get(key);
			if (!archived || codec.identity(archived) !== codec.identity(row)) {
				throw corrupt('receipt archive conflicts with live authority');
			}
			stillLive.set(key, row);
		}
	}

	for (let index = 0; index < views.length; index++) {
		const view = views[index];
		const commitment = committed[index];
		if (commitment === undefined) {
			// A store from before commitments existed may hold any rows in file 1.
			if (committed.length === 0 && index === 0) continue;
			if (view.count === 0) continue;
			const rows = await readArchiveRows(view.filePath, codec, limits);
			assertStillLive(rows, stillLive, codec);
			continue;
		}
		if (view.count < commitment.count) {
			throw new ReceiptArchiveFileError(
				'receipt archive is shorter than its committed prefix',
				view.filePath,
			);
		}
		if (view.count === commitment.count) {
			if (view.canonical.copy().digest('hex') !== commitment.digest) {
				throw new ReceiptArchiveFileError(
					'receipt archive does not match its committed prefix',
					view.filePath,
				);
			}
			continue;
		}
		const rows = await readArchiveRows(view.filePath, codec, limits);
		const digest = startCanonicalDigest(ARCHIVE_PREFIX_DOMAIN);
		for (const row of rows.slice(0, commitment.count)) {
			addCanonicalRecord(digest, row);
		}
		if (digest.digest('hex') !== commitment.digest) {
			throw new ReceiptArchiveFileError(
				'receipt archive does not match its committed prefix',
				view.filePath,
			);
		}
		assertStillLive(rows.slice(commitment.count), stillLive, codec);
	}
	return { views, stillLive: [...stillLive.values()] };
}

function assertStillLive<Row, Derived>(
	rows: Row[],
	stillLive: ReadonlyMap<string, Row>,
	codec: ArchiveCodec<Row, Derived>,
): void {
	for (const row of rows) {
		const live = stillLive.get(codec.key(row));
		if (!live || codec.revision(live) !== codec.revision(row)) {
			throw corrupt('receipt archive has an unmatched post-commit suffix');
		}
	}
}

/** Commitments for files exactly as they are now. */
export function commitViews<Derived>(
	views: ReadonlyArray<ArchiveView<Derived>>,
): ArchiveCommitments {
	const all = views
		.filter((view) => view.count > 0)
		.map((view) => ({
			count: view.count,
			digest: view.canonical.copy().digest('hex'),
		}));
	return { segments: all.slice(0, -1), prefix: all.at(-1) };
}

interface PlannedArchiveFile<Row> {
	filePath: string;
	lines: string[];
	rows: Row[];
	existing?: ArchiveView<unknown>;
}

export interface ArchiveAppendPlan<Row> {
	files: Array<PlannedArchiveFile<Row>>;
	commitments: ArchiveCommitments;
}

/**
 * Decide which file each row goes to and what the next checkpoint must commit.
 * Nothing is written, so the caller can still refuse the whole move.
 */
export function planArchiveAppend<Row, Derived>(
	paths: ReceiptLedgerPaths,
	loaded: LoadedArchives<Row, Derived>,
	rows: readonly Row[],
	limits: ArchiveLimits,
): ArchiveAppendPlan<Row> {
	const files: Array<PlannedArchiveFile<Row>> = [];
	const commitments = commitViews(loaded.views);
	const sealed = commitments.prefix
		? [...commitments.segments, commitments.prefix]
		: [];
	const active = loaded.views.at(-1);
	let fileNumber = Math.max(1, loaded.views.length);
	let count = active?.count ?? 0;
	let bytes = active?.bytes ?? 0;
	let digest =
		active?.canonical.copy() ?? startCanonicalDigest(ARCHIVE_PREFIX_DOMAIN);
	let current: PlannedArchiveFile<Row> = {
		filePath: archiveFilePath(paths, fileNumber),
		lines: [],
		rows: [],
		existing: active as ArchiveView<unknown> | undefined,
	};
	if (count > 0) sealed.pop();
	for (const row of rows) {
		const line = `${JSON.stringify(row)}\n`;
		const lineBytes = Buffer.byteLength(line, 'utf8');
		if (
			count > 0 &&
			(count + 1 > limits.maxRecords || bytes + lineBytes > limits.maxBytes)
		) {
			sealed.push({ count, digest: digest.digest('hex') });
			if (current.rows.length > 0) files.push(current);
			fileNumber++;
			count = 0;
			bytes = 0;
			digest = startCanonicalDigest(ARCHIVE_PREFIX_DOMAIN);
			current = {
				filePath: archiveFilePath(paths, fileNumber),
				lines: [],
				rows: [],
			};
		}
		current.lines.push(line);
		current.rows.push(row);
		addCanonicalRecord(digest, row);
		count++;
		bytes += lineBytes;
	}
	if (current.rows.length > 0) files.push(current);
	return {
		files,
		commitments: {
			segments: sealed,
			prefix: count > 0 ? { count, digest: digest.digest('hex') } : undefined,
		},
	};
}

/**
 * Write a plan, lowest file first, before the checkpoint that commits it.
 * Returns the views of all archive files after the write.
 */
export async function writeArchivePlan<Row, Derived>(
	loaded: LoadedArchives<Row, Derived>,
	plan: ArchiveAppendPlan<Row>,
	codec: ArchiveCodec<Row, Derived>,
	limits: ArchiveLimits,
	atomicWrite: (filePath: string, content: string) => Promise<void>,
): Promise<Array<ArchiveView<Derived>>> {
	const views = [...loaded.views];
	for (const file of plan.files) {
		const added = file.lines.join('');
		let before = '';
		if (file.existing && file.existing.count > 0) {
			before = (await readArchiveFile(file.filePath, limits.maxBytes)).toString(
				'utf8',
			);
			if (!before.endsWith('\n')) before += '\n';
		}
		const content = before + added;
		await atomicWrite(file.filePath, content);
		viewCache.get(path.dirname(file.filePath))?.delete(file.filePath);
		// Extend the parsed view so the next caller does not parse the whole
		// active file again.
		const view =
			(file.existing as ArchiveView<Derived> | undefined) ??
			emptyView(file.filePath, codec);
		for (const row of file.rows) addRowToView(view, row, codec);
		view.bytes = Buffer.byteLength(content, 'utf8');
		view.statKey = statKeyOf(file.filePath);
		cacheView(view as ArchiveView<unknown>);
		if (!views.includes(view)) views.push(view);
	}
	return views;
}

export const _internals = {
	viewCache,
	maxCachedStores: MAX_CACHED_STORES,
	/** Test seam: called each time a file is read and parsed in full. */
	onParse: (_filePath: string): void => {},
};
