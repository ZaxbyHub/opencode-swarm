/**
 * Exact copies of corrupt receipt journals, taken before a repair replaces the
 * journal (issue #4364).
 *
 * Each distinct journal content has one capture file, named by its hash. The
 * index `knowledge-receipts-v2-quarantine.json` holds one JSON line per repair.
 * Version 1 lines carry the copy inline as base64; they stay valid and are never
 * rewritten. The capture is durable before the index names it, and the index is
 * durable before the caller replaces the journal.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { open } from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWriteSwarmFile } from '../utils/atomic-write.js';
import { isPlainRecord } from './knowledge-receipt-archive.js';
import {
	atomicWriteFsynced,
	type ReceiptLedgerPaths,
	ReceiptStoreError,
	readBytesIfPresent,
} from './knowledge-receipt-ledger-storage.js';

/**
 * Two of the largest version 1 entries fit: older versions read an index of up
 * to 4 MiB and could then add one base64 copy of a 4 MiB journal.
 */
const MAX_INDEX_BYTES = 10 * 1024 * 1024;
const MAX_CAPTURES = 8;
const HASH_CHUNK_BYTES = 1024 * 1024;
const CAPTURE_FILE_PATTERN =
	/^knowledge-receipts-v2-quarantine\.([a-f0-9]{64})\.jsonl$/;

export interface RepairCaptureRequest {
	repair_id: string;
	created_at: string;
	phase: string;
	session_id: string;
	task_id?: string;
	reason: string;
	corruption_detail: string;
	salvage_through_seq: number;
	salvage_through_hash: string;
}

interface QuarantineIndexEntry {
	schema_version: 1 | 2;
	repair_id: string;
	phase: string;
	session_id: string;
	original_journal_sha256: string;
	/** The inline copy of a version 1 entry. */
	original_journal_base64?: string;
}

export interface RepairCapture {
	/** Identity of the repair that took this copy first. */
	repair_id: string;
	/** Name of the file that holds the original bytes. */
	file_name: string;
}

const captureFileName = (sha256: string): string =>
	`knowledge-receipts-v2-quarantine.${sha256}.jsonl`;

const isText = (value: unknown): value is string =>
	typeof value === 'string' && value !== '';
const isCount = (value: unknown): boolean =>
	Number.isSafeInteger(value) && (value as number) >= 0;

const SHARED_KEYS = [
	'schema_version',
	'repair_id',
	'created_at',
	'phase',
	'session_id',
	'task_id',
	'reason',
	'corruption_detail',
	'original_journal_sha256',
	'original_journal_bytes',
	'salvage_through_seq',
	'salvage_through_hash',
];

function parseIndexEntry(value: unknown): QuarantineIndexEntry | null {
	if (!isPlainRecord(value)) return null;
	const { schema_version: version, original_journal_sha256: sha256 } = value;
	if (version !== 1 && version !== 2) return null;
	const copyKey = version === 1 ? 'original_journal_base64' : 'capture_file';
	if (
		!Object.keys(value).every(
			(key) => key === copyKey || SHARED_KEYS.includes(key),
		) ||
		!isText(value.repair_id) ||
		!isText(value.created_at) ||
		!Number.isFinite(Date.parse(value.created_at)) ||
		!isText(value.phase) ||
		!isText(value.session_id) ||
		(value.task_id !== undefined && typeof value.task_id !== 'string') ||
		!isText(value.reason) ||
		!isText(value.corruption_detail) ||
		typeof sha256 !== 'string' ||
		!/^[a-f0-9]{64}$/.test(sha256) ||
		!isCount(value.original_journal_bytes) ||
		!isCount(value.salvage_through_seq) ||
		!isText(value.salvage_through_hash) ||
		(version === 1
			? typeof value.original_journal_base64 !== 'string'
			: value.capture_file !== captureFileName(sha256))
	) {
		return null;
	}
	return {
		schema_version: version,
		repair_id: value.repair_id,
		phase: value.phase,
		session_id: value.session_id,
		original_journal_sha256: sha256,
		original_journal_base64: value.original_journal_base64 as
			| string
			| undefined,
	};
}

/** The step an operator must take when the quarantine blocks a repair. */
const moveQuarantineStep = (indexName: string): string =>
	`An operator must move ${indexName} and all knowledge-receipts-v2-quarantine.<hash>.jsonl files together to a safe place outside .swarm, then run the repair again`;

// #3767: capacity is a deterministic policy bound. The history is kept, so an
// identical retry cannot succeed.
const quarantineFull = (indexName: string): ReceiptStoreError =>
	new ReceiptStoreError(
		'receipt_policy_rejected',
		`receipt repair quarantine is full; existing immutable records were preserved and the journal was not changed. ${moveQuarantineStep(indexName)}`,
	);

async function readIndex(
	indexPath: string,
): Promise<{ text: string; entries: QuarantineIndexEntry[] }> {
	const name = path.basename(indexPath);
	const raw = await readBytesIfPresent(
		indexPath,
		_internals.maxIndexBytes,
	).catch((error: unknown) => {
		// The size limit is the only reason a read reports corruption.
		if (error instanceof ReceiptStoreError && error.code === 'store_corrupt') {
			throw quarantineFull(name);
		}
		throw error;
	});
	const entries: QuarantineIndexEntry[] = [];
	try {
		const text = new TextDecoder('utf-8', {
			fatal: true,
			ignoreBOM: true,
		}).decode(raw ?? new Uint8Array());
		for (const line of text.split('\n')) {
			if (!line.trim()) continue;
			const entry = parseIndexEntry(JSON.parse(line));
			if (!entry) throw new Error('unknown entry');
			entries.push(entry);
		}
		return { text, entries };
	} catch {
		throw new ReceiptStoreError(
			'store_corrupt',
			`receipt repair quarantine metadata is invalid: ${name}. The journal was not changed. ${moveQuarantineStep(name)}`,
		);
	}
}

function capturedHashes(swarmDir: string): string[] {
	return fs
		.readdirSync(swarmDir)
		.flatMap((name) => CAPTURE_FILE_PATTERN.exec(name)?.[1] ?? []);
}

function captureExists(filePath: string): boolean {
	const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (info === undefined) return false;
	if (!info.isFile()) {
		throw new ReceiptStoreError(
			'store_unavailable',
			`receipt artifact is not a regular file: ${path.basename(filePath)}`,
		);
	}
	return true;
}

/** Read the file back in parts and make its bytes durable. */
async function verifyCapture(filePath: string, sha256: string): Promise<void> {
	const hash = createHash('sha256');
	// Windows can sync only a handle that may write.
	const handle = await open(filePath, 'r+');
	try {
		const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
			if (bytesRead === 0) break;
			hash.update(chunk.subarray(0, bytesRead));
		}
		await handle.sync();
	} finally {
		await handle.close();
	}
	if (hash.digest('hex') !== sha256) {
		// The file does not change by itself, so a retry cannot succeed.
		throw new ReceiptStoreError(
			'receipt_policy_rejected',
			`the copy of the corrupt receipt journal does not match its name: ${path.basename(filePath)}. The journal was not changed. An operator must move this file away, then run the repair again`,
		);
	}
}

/**
 * Keep the exact bytes of a corrupt journal. Safe to repeat: the same journal
 * for the same phase and session returns the first repair id again.
 */
export async function captureCorruptJournal(
	paths: ReceiptLedgerPaths,
	journal: Buffer,
	sha256: string,
	request: RepairCaptureRequest,
): Promise<RepairCapture> {
	const indexName = path.basename(paths.quarantine);
	const { text, entries } = await readIndex(paths.quarantine);
	const sameRepair = entries.filter(
		(entry) =>
			entry.original_journal_sha256 === sha256 &&
			entry.phase === request.phase &&
			entry.session_id === request.session_id,
	);
	const repairId = sameRepair[0]?.repair_id ?? request.repair_id;
	const indexed = sameRepair.some((entry) => entry.schema_version === 2);
	// A version 1 entry counts as the copy only when it holds every byte.
	if (
		!indexed &&
		sameRepair.some(({ original_journal_base64: copy }) =>
			Buffer.from(copy ?? '', 'base64').equals(journal),
		)
	) {
		return { repair_id: repairId, file_name: indexName };
	}

	const fileName = captureFileName(sha256);
	const filePath = path.join(paths.swarmDir, fileName);
	let index: string | undefined;
	if (!indexed) {
		const line = `${JSON.stringify({
			schema_version: 2,
			...request,
			repair_id: repairId,
			original_journal_sha256: sha256,
			original_journal_bytes: journal.byteLength,
			capture_file: fileName,
		})}\n`;
		index = `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}`;
		// A file whose index entry was never written counts too.
		const captures = new Set([
			...entries.map((entry) => entry.original_journal_sha256),
			...capturedHashes(paths.swarmDir),
		]).add(sha256);
		if (
			captures.size > _internals.maxCaptures ||
			Buffer.byteLength(index, 'utf8') > _internals.maxIndexBytes
		) {
			throw quarantineFull(indexName);
		}
	}

	if (!captureExists(filePath)) {
		await _internals.writeCapture(filePath, journal);
	}
	await verifyCapture(filePath, sha256);
	if (index !== undefined) await _internals.writeIndex(paths.quarantine, index);
	return {
		repair_id: repairId,
		file_name: fileName,
	};
}

export const _internals = {
	maxCaptures: MAX_CAPTURES,
	maxIndexBytes: MAX_INDEX_BYTES,
	writeCapture: (filePath: string, journal: Buffer): Promise<void> =>
		atomicWriteSwarmFile(filePath, journal),
	writeIndex: atomicWriteFsynced,
};
