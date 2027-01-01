import * as fs from 'node:fs';
import { type FileHandle, mkdir, open } from 'node:fs/promises';
import * as path from 'node:path';
import {
	authenticatedHeadExists,
	authenticateRecordBytes,
	commitRecordHead,
	commitRecordHeadUnlocked,
	evidenceRecordBinding,
	removeAuthenticatedHead,
	withAuthenticatedRecordLock,
} from '../evidence/authenticated-file.js';
import { atomicWriteFile } from '../evidence/task-file.js';
import {
	type CoderSettlementWal,
	parseCoderSettlementWal,
	parseTaskRepairWal,
	parseTaskTerminalWal,
	type TaskRepairWal,
	type TaskTerminalWal,
} from './workflow-wal-schema.js';

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const CODER_SETTLEMENT_MAX_BYTES = 64 * 1024 * 1024;
const SMALL_WORKFLOW_WAL_MAX_BYTES = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

type WorkflowWalKind = 'coder-settlement' | 'task-repair' | 'task-terminal';

type WorkflowWalByKind = {
	'coder-settlement': CoderSettlementWal;
	'task-repair': TaskRepairWal;
	'task-terminal': TaskTerminalWal;
};

type OpenFile = (filePath: string, flags: string) => Promise<FileHandle>;

export const _internals: {
	openFile: OpenFile;
	openFileSync: typeof fs.openSync;
	readFileSync: typeof fs.readSync;
	closeFileSync: typeof fs.closeSync;
	/**
	 * #4240 R52: test seam. Fires inside writeWorkflowWalFile's per-record lock,
	 * AFTER the workspace bytes are published and BEFORE the head is committed, so
	 * a deterministic interleaving regression can pause one writer mid-publication.
	 * Null in production; tests must restore it (AGENTS.md invariant 7).
	 */
	afterWorkspaceWrite:
		| null
		| ((info: {
				kind: WorkflowWalKind;
				filePath: string;
				taskId: string;
		  }) => Promise<void> | void);
} = {
	openFile: open as OpenFile,
	openFileSync: fs.openSync,
	readFileSync: fs.readSync,
	closeFileSync: fs.closeSync,
	afterWorkspaceWrite: null,
};

function maxBytesFor(kind: WorkflowWalKind): number {
	return kind === 'coder-settlement'
		? CODER_SETTLEMENT_MAX_BYTES
		: SMALL_WORKFLOW_WAL_MAX_BYTES;
}

/**
 * #4240: authenticated binding for a workflow WAL record. The head is keyed by
 * the WAL file's canonical directory (project anchor), its basename (relative
 * path), the WAL kind (record family), and the task, so a cross-project or
 * cross-record copy is rejected. Keying by the resolved directory + basename
 * works for both production paths (`<root>/.swarm/<kind>/<task>.json`) and the
 * absolute temp paths used by tests. WALs can exceed the 256 KiB member cap, so
 * verification uses the bounded-byte head MAC rather than readAuthenticatedFiles.
 */
function walBindingFor(
	kind: WorkflowWalKind,
	filePath: string,
	taskId: string,
): { binding: ReturnType<typeof evidenceRecordBinding>; relativePath: string } {
	const resolved = path.resolve(filePath);
	const normalized = resolved.replaceAll('\\', '/');
	// #4240 R9/R11/R16/R20: bind to the ACTUAL project root. A production WAL is
	// always `<root>/.swarm/<subdir>/<task>.json`, where `<subdir>` is the WAL's
	// immediate parent directory and a fixed direct child of the project-root
	// `.swarm` (validateSwarmPath guarantees this). Locate the LAST
	// `/.swarm/<subdir>/` occurrence — that is the project-root `.swarm` — and
	// bind to its ancestor. Keying on the WAL's OWN subdir (not a bare `/.swarm/`)
	// stays correct when the project root itself sits beneath an ancestor `.swarm`
	// directory (e.g. `/parent/.swarm/worktrees/project`), which a first-marker or
	// last-`/.swarm/` rule mis-binds to `/parent`. The parent-dir fallback only
	// applies to WAL paths with no `/.swarm/<subdir>/` segment (hand-built test
	// fixtures under a temp dir).
	const subdir = path.basename(path.dirname(resolved));
	const marker = `/.swarm/${subdir}/`;
	const markerIdx = normalized.lastIndexOf(marker);
	let projectRoot: string;
	let relativePath: string;
	if (markerIdx !== -1) {
		projectRoot = normalized.slice(0, markerIdx);
		relativePath = normalized.slice(markerIdx + 1);
	} else {
		const idx = normalized.lastIndexOf('/');
		projectRoot = idx === -1 ? resolved : normalized.slice(0, idx);
		relativePath = idx === -1 ? normalized : normalized.slice(idx + 1);
	}
	const binding = evidenceRecordBinding(projectRoot, {
		phase: taskId.split('.')[0] ?? 'unknown',
		recordFamily: kind,
		relativePath,
		taskId,
	});
	return { binding, relativePath };
}

function remediationFor(kind: WorkflowWalKind): string {
	switch (kind) {
		case 'coder-settlement':
			return 'Preserve this file, reconcile the task lane, and only then move it aside.';
		case 'task-repair':
			return 'Preserve this file, reconcile the repair transition, and only then move it aside.';
		case 'task-terminal':
			return 'Preserve this file and reconcile the task terminal transition before moving it aside.';
	}
}

// Exhaustive switch (no trailing return) so adding a WorkflowWalKind is a compile
// error here rather than a silently wrong prefix, matching remediationFor above.
function unreadableCode(kind: WorkflowWalKind): string {
	switch (kind) {
		case 'coder-settlement':
			return 'CODER_SETTLEMENT_WAL_UNREADABLE';
		case 'task-repair':
			return 'TASK_REPAIR_WAL_UNREADABLE';
		case 'task-terminal':
			return 'TASK_TERMINAL_WAL_UNREADABLE';
	}
}

/**
 * #4240 R3: when a WAL file is absent, tell a genuinely absent record apart
 * from one deleted after commit. An extant authenticated head over an absent
 * file means the committed record was removed — fail closed instead of
 * reporting "no record". The head is keyed by the expected task id because the
 * record cannot be parsed to recover its task id.
 */
function assertWalNotDeleted(
	kind: WorkflowWalKind,
	filePath: string,
	expectedTaskId: string,
): void {
	const { binding } = walBindingFor(kind, filePath, expectedTaskId);
	if (authenticatedHeadExists(binding)) {
		throw new Error(
			`${unreadableCode(kind)}: ${filePath} is absent but its authenticated head exists — the record was deleted after commit. ${remediationFor(kind)}`,
		);
	}
}

function walIoError(
	kind: WorkflowWalKind,
	filePath: string,
	action: 'open' | 'read' | 'close',
	error: unknown,
): Error {
	const detail = error instanceof Error ? error.message : String(error);
	return new Error(
		`${unreadableCode(kind)}: could not ${action} ${filePath} (${detail}). ${remediationFor(kind)}`,
		{ cause: error },
	);
}

// Exhaustive switch for the same reason as unreadableCode: a new WorkflowWalKind
// must be a compile error here rather than silently borrowing another kind's prefix.
function oversizeCode(kind: WorkflowWalKind): string {
	switch (kind) {
		case 'coder-settlement':
			return 'CODER_SETTLEMENT_WAL_OVERSIZE';
		case 'task-repair':
			return 'TASK_REPAIR_WAL_OVERSIZE';
		case 'task-terminal':
			return 'TASK_TERMINAL_WAL_OVERSIZE';
	}
}

function oversizeMessage(
	kind: WorkflowWalKind,
	filePath: string,
	maxBytes: number,
): never {
	if (kind === 'coder-settlement') {
		throw new Error(
			`${oversizeCode(kind)}: ${filePath} exceeds the 64 MiB safety limit. Preserve this file, reconcile the lane, reduce or partition the declared scope, and only then move the WAL aside.`,
		);
	}
	throw new Error(
		`${oversizeCode(kind)}: ${filePath} exceeds the ${maxBytes} byte safety limit. ${remediationFor(kind)}`,
	);
}

function decodeUtf8(
	kind: WorkflowWalKind,
	filePath: string,
	bytes: Uint8Array,
): string {
	try {
		return UTF8_FATAL_DECODER.decode(bytes);
	} catch (error) {
		throw new Error(
			`${unreadableCode(kind)}: ${filePath} is not valid UTF-8 (${error instanceof Error ? error.message : String(error)}). ${remediationFor(kind)}`,
		);
	}
}

function validateWal<K extends WorkflowWalKind>(
	kind: K,
	raw: string,
	filePath: string,
	expectedTaskId: string,
): WorkflowWalByKind[K] {
	switch (kind) {
		case 'coder-settlement':
			return parseCoderSettlementWal(
				raw,
				filePath,
				expectedTaskId,
			) as WorkflowWalByKind[K];
		case 'task-repair':
			return parseTaskRepairWal(
				raw,
				filePath,
				expectedTaskId,
			) as WorkflowWalByKind[K];
		case 'task-terminal':
			return parseTaskTerminalWal(
				raw,
				filePath,
				expectedTaskId,
			) as WorkflowWalByKind[K];
	}
}

async function readBoundedBytes(
	kind: WorkflowWalKind,
	filePath: string,
	maxBytes: number,
): Promise<Uint8Array | null> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await _internals.openFile(filePath, 'r');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw walIoError(kind, filePath, 'open', error);
	}
	let result: Uint8Array = new Uint8Array();
	let failure: Error | null = null;
	try {
		const limit = maxBytes + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		while (true) {
			const remaining = limit - total;
			if (remaining <= 0) break;
			const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, remaining));
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			chunks.push(buffer.subarray(0, bytesRead));
			if (total > maxBytes) break;
		}
		result = Buffer.concat(chunks, total);
	} catch (error) {
		failure = walIoError(kind, filePath, 'read', error);
	}
	try {
		await handle.close();
	} catch (error) {
		failure ??= walIoError(kind, filePath, 'close', error);
	}
	if (failure) throw failure;
	return result;
}

function readBoundedBytesSync(
	kind: WorkflowWalKind,
	filePath: string,
	maxBytes: number,
): Uint8Array | null {
	let fd: number;
	try {
		fd = _internals.openFileSync(filePath, 'r');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw walIoError(kind, filePath, 'open', error);
	}
	let result: Uint8Array = new Uint8Array();
	let failure: Error | null = null;
	try {
		const limit = maxBytes + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		while (true) {
			const remaining = limit - total;
			if (remaining <= 0) break;
			const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, remaining));
			const bytesRead = _internals.readFileSync(
				fd,
				buffer,
				0,
				buffer.length,
				null,
			);
			if (bytesRead === 0) break;
			total += bytesRead;
			chunks.push(buffer.subarray(0, bytesRead));
			if (total > maxBytes) break;
		}
		result = Buffer.concat(chunks, total);
	} catch (error) {
		failure = walIoError(kind, filePath, 'read', error);
	}
	try {
		_internals.closeFileSync(fd);
	} catch (error) {
		failure ??= walIoError(kind, filePath, 'close', error);
	}
	if (failure) throw failure;
	return result;
}

export async function readWorkflowWalFile<K extends WorkflowWalKind>(
	kind: K,
	filePath: string,
	expectedTaskId: string,
): Promise<WorkflowWalByKind[K] | null> {
	const maxBytes = maxBytesFor(kind);
	const bytes = await readBoundedBytes(kind, filePath, maxBytes);
	if (bytes === null) {
		assertWalNotDeleted(kind, filePath, expectedTaskId);
		return null;
	}
	if (bytes.length === 0) {
		throw new Error(
			`${unreadableCode(kind)}: ${filePath} is empty. ${remediationFor(kind)}`,
		);
	}
	if (bytes.length > maxBytes) oversizeMessage(kind, filePath, maxBytes);
	const parsed = validateWal(
		kind,
		decodeUtf8(kind, filePath, bytes),
		filePath,
		expectedTaskId,
	);
	// #4240: authenticate the WAL bytes against the external head before trusting
	// them. Validate first so a task mismatch keeps its precise error; then a
	// missing head (legacy) or a byte mismatch throws and fails closed. The head
	// is keyed by the parsed task id, matching the writer.
	const { binding, relativePath } = walBindingFor(
		kind,
		filePath,
		parsed.taskId,
	);
	authenticateRecordBytes(binding, relativePath, Buffer.from(bytes));
	return parsed;
}

export function readWorkflowWalFileSync<K extends WorkflowWalKind>(
	kind: K,
	filePath: string,
	expectedTaskId: string,
): WorkflowWalByKind[K] | null {
	const maxBytes = maxBytesFor(kind);
	const bytes = readBoundedBytesSync(kind, filePath, maxBytes);
	if (bytes === null) {
		assertWalNotDeleted(kind, filePath, expectedTaskId);
		return null;
	}
	if (bytes.length === 0) {
		throw new Error(
			`${unreadableCode(kind)}: ${filePath} is empty. ${remediationFor(kind)}`,
		);
	}
	if (bytes.length > maxBytes) oversizeMessage(kind, filePath, maxBytes);
	const parsed = validateWal(
		kind,
		decodeUtf8(kind, filePath, bytes),
		filePath,
		expectedTaskId,
	);
	// #4240: authenticate the WAL bytes against the external head before trusting
	// them (see the async reader for the ordering rationale).
	const { binding, relativePath } = walBindingFor(
		kind,
		filePath,
		parsed.taskId,
	);
	authenticateRecordBytes(binding, relativePath, Buffer.from(bytes));
	return parsed;
}

export async function writeWorkflowWalFile(
	kind: WorkflowWalKind,
	filePath: string,
	wal: CoderSettlementWal | TaskRepairWal | TaskTerminalWal,
): Promise<void> {
	const serialized = `${JSON.stringify(wal, null, 2)}\n`;
	const maxBytes = maxBytesFor(kind);
	if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
		oversizeMessage(kind, filePath, maxBytes);
	}
	validateWal(kind, serialized, filePath, wal.taskId);
	await mkdir(path.dirname(filePath), { recursive: true });
	const bytes = Buffer.from(serialized, 'utf8');
	// #4240 R52: publish the workspace bytes AND commit the head as ONE serialized
	// per-record operation. Two writers to the same binding must not interleave
	// their publications and head commits, or the final workspace bytes and the
	// authenticated head can describe different records and the reader quarantines.
	const { binding, relativePath } = walBindingFor(kind, filePath, wal.taskId);
	await withAuthenticatedRecordLock(binding, async () => {
		const prior = await readBoundedBytes(kind, filePath, maxBytes);
		await atomicWriteFile(filePath, serialized);
		try {
			await _internals.afterWorkspaceWrite?.({
				kind,
				filePath,
				taskId: wal.taskId,
			});
			commitRecordHeadUnlocked(binding, relativePath, bytes);
		} catch (error) {
			if (prior === null) {
				await fs.promises.unlink(filePath).catch((restoreError: unknown) => {
					if ((restoreError as NodeJS.ErrnoException).code !== 'ENOENT')
						throw restoreError;
				});
			} else {
				await atomicWriteFile(filePath, Buffer.from(prior).toString('utf8'));
			}
			throw error;
		}
	});
}

/**
 * #4240: commit the authenticated head for WAL bytes already published at
 * `filePath`. The production writer calls this after its atomic write; hand-built
 * read fixtures call it to seal a record they wrote directly, so the reader's
 * fail-closed head check sees a valid head.
 */
export function commitWorkflowWalHead(
	kind: WorkflowWalKind,
	filePath: string,
	taskId: string,
	bytes: Buffer,
): void {
	const { binding, relativePath } = walBindingFor(kind, filePath, taskId);
	commitRecordHead(binding, relativePath, bytes);
}

/**
 * #4240: drop the authenticated head for a WAL record. A caller that removes a
 * WAL file out from under the fail-closed reader (a fresh round superseding a
 * deleted record, or a fixture reset) must clear the head too, or the next read
 * sees an absent member under an extant head and fails closed as a deletion.
 */
export function removeWorkflowWalHead(
	kind: WorkflowWalKind,
	filePath: string,
	taskId: string,
): void {
	const { binding } = walBindingFor(kind, filePath, taskId);
	removeAuthenticatedHead(binding);
}
