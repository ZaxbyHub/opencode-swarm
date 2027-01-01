/**
 * The documents-cache prune works on a file of any size (issue #4331).
 *
 * Before, a file above 100 MiB was never pruned. These tests cover the two-pass
 * prune: a real file above that size, its memory bound, the abort at the index
 * limit, and the same result as a plain in-memory prune on small files.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import {
	_internals,
	pruneEvidenceDocuments,
} from '../../../src/evidence/documents-retention';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIB = 1024 * 1024;
const CHUNK = 256 * 1024;
const original = { ..._internals };

let dir: string;
let cleanup: () => void;
let cache: string;
let openHandles: number;

/** Passes every file handle of the prune through `read`. */
function interceptReads(
	read: (
		file: FileHandle,
		buffer: Buffer,
		offset: number,
		length: number,
		position: number,
	) => Promise<{ bytesRead: number }>,
): void {
	_internals.open = async (p) => {
		const file = await original.open(p);
		openHandles++;
		let open = true;
		return {
			read: (b: Buffer, o: number, l: number, at: number) =>
				read(file, b, o, l, at),
			close: async () => {
				if (open) openHandles--;
				open = false;
				await file.close();
			},
		} as unknown as FileHandle;
	};
}

function row(id: string, second: number, extra: object = {}): string {
	const capturedAt = new Date(Date.UTC(2026, 0, 1) + second * 1000);
	return JSON.stringify({
		id: `evd_${id}`,
		text: `text ${id}`,
		capturedAt: capturedAt.toISOString(),
		...extra,
	});
}

function cacheFiles(): string[] {
	return fs.readdirSync(path.dirname(cache));
}

beforeEach(() => {
	({ dir, cleanup } = createSafeTestDir('docs-ret-large-'));
	cache = path.join(dir, '.swarm', 'evidence-cache', 'documents.jsonl');
	fs.mkdirSync(path.dirname(cache), { recursive: true });
	openHandles = 0;
});

afterEach(() => {
	Object.assign(_internals, original);
	cleanup();
});

describe('a cache file above 100 MiB', () => {
	test('is brought to the cap in bounded memory', async () => {
		const text = 'x'.repeat(4000);
		const fd = fs.openSync(cache, 'w');
		let size = 0;
		let count = 0;
		while (size <= 101 * MIB) {
			const lines: string[] = [];
			for (let i = 0; i < 256; i++) {
				lines.push(
					`${row(String(count).padStart(16, '0'), count, { text })}\n`,
				);
				count++;
			}
			size += fs.writeSync(fd, lines.join(''));
		}
		fs.closeSync(fd);
		expect(fs.statSync(cache).size).toBeGreaterThan(100 * MIB);

		let largestRead = 0;
		let largestIndex = 0;
		interceptReads((file, buffer, offset, length, position) => {
			largestRead = Math.max(largestRead, buffer.length);
			return file.read(buffer, offset, length, position);
		});
		_internals.sortIndex = (entries) => {
			largestIndex = Math.max(largestIndex, entries.length);
			original.sortIndex(entries);
		};

		const rowBytes = size / count;
		const byBytes = await pruneEvidenceDocuments({
			directory: dir,
			maxBytes: 2 * MIB,
		});
		expect(byBytes.aborted).toBe(false);
		expect(byBytes.inventory).toBe(count);
		expect(byBytes.bytesBefore).toBe(size);
		expect(byBytes.bytesAfter).toBe(fs.statSync(cache).size);
		expect(byBytes.bytesAfter).toBeLessThanOrEqual(2 * MIB);
		expect(byBytes.bytesAfter).toBeGreaterThan(2 * MIB - rowBytes);
		// At most twice the byte cap of rows, and the row that passed it.
		expect(largestIndex).toBeLessThanOrEqual((4 * MIB) / rowBytes + 1);

		const byRecords = await pruneEvidenceDocuments({
			directory: dir,
			maxRecords: 10,
		});
		expect(byRecords.archived).toBe(byRecords.inventory - 10);
		const ids = fs
			.readFileSync(cache, 'utf8')
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line).id);
		expect(ids).toEqual(
			Array.from(
				{ length: 10 },
				(_, i) => `evd_${String(count - 10 + i).padStart(16, '0')}`,
			),
		);

		expect(largestRead).toBeGreaterThan(0);
		expect(largestRead).toBeLessThanOrEqual(CHUNK + 1);
		expect(openHandles).toBe(0);
		expect(cacheFiles()).toEqual(['documents.jsonl']);
	}, 60_000);

	test('a row above 16 MiB is dropped as corrupt', async () => {
		const huge = row('huge', 9, { text: 'x'.repeat(16 * MIB) });
		fs.writeFileSync(cache, `${row('a', 1)}\n${huge}\n${row('b', 2)}\n`);

		const result = await pruneEvidenceDocuments({
			directory: dir,
			maxRecords: 10,
		});

		expect(result).toMatchObject({ inventory: 2, corrupt: 1, selected: 0 });
		expect(fs.readFileSync(cache, 'utf8')).toBe(
			`${row('a', 1)}\n${row('b', 2)}\n`,
		);
	});
});

describe('the index limit', () => {
	const rows = Array.from({ length: 50 }, (_, i) => row(`r${100 + i}`, i));
	const content = `${rows.join('\n')}\n`;

	test('aborts when more rows fit the byte cap, and a record cap resolves it', async () => {
		fs.writeFileSync(cache, content);
		_internals.maxIndexRows = 20;

		const aborted = await pruneEvidenceDocuments({
			directory: dir,
			maxBytes: MIB,
		});
		expect(aborted).toMatchObject({
			aborted: true,
			selected: 0,
			archived: 0,
			bytesBefore: content.length,
			bytesAfter: content.length,
		});
		expect(fs.readFileSync(cache, 'utf8')).toBe(content);
		expect(cacheFiles()).toEqual(['documents.jsonl']);

		const capped = await pruneEvidenceDocuments({
			directory: dir,
			maxBytes: MIB,
			maxRecords: 20,
		});
		expect(capped).toMatchObject({ aborted: false, archived: 30 });
		expect(fs.readFileSync(cache, 'utf8')).toBe(
			`${rows.slice(30).join('\n')}\n`,
		);
	});

	test('aborts also between one and two times the limit', async () => {
		fs.writeFileSync(cache, content);
		_internals.maxIndexRows = 49;
		const over = await pruneEvidenceDocuments({
			directory: dir,
			maxBytes: MIB,
		});
		expect(over.aborted).toBe(true);

		_internals.maxIndexRows = 50;
		const fits = await pruneEvidenceDocuments({
			directory: dir,
			maxBytes: MIB,
		});
		expect(fits).toMatchObject({ aborted: false, inventory: 50, selected: 0 });
	});
});

/** The selection of the whole-file prune that the two-pass prune replaced. */
function pruneInMemory(
	content: string,
	maxRecords = Number.POSITIVE_INFINITY,
	maxBytes = Number.POSITIVE_INFINITY,
): { content: string; inventory: number; corrupt: number } {
	const rows: { raw: string; at: string }[] = [];
	let corrupt = 0;
	for (const raw of content.split(/\r?\n/)) {
		if (raw === '') continue;
		try {
			const { capturedAt } = JSON.parse(raw);
			rows.push({ raw, at: typeof capturedAt === 'string' ? capturedAt : '' });
		} catch {
			corrupt++;
		}
	}
	const kept = [...rows].sort((a, b) =>
		a.at === b.at ? a.raw.localeCompare(b.raw) : a.at.localeCompare(b.at),
	);
	const size = () =>
		kept.reduce((sum, { raw }) => sum + Buffer.byteLength(raw) + 1, 0);
	while (kept.length > maxRecords) kept.shift();
	while (size() > maxBytes) kept.shift();
	return {
		content: rows
			.filter((entry) => kept.includes(entry))
			.map(({ raw }) => `${raw}\n`)
			.join(''),
		inventory: rows.length,
		corrupt,
	};
}

describe('keeps the same rows as an in-memory prune', () => {
	const ordered = Array.from({ length: 40 }, (_, i) => row(`o${100 + i}`, i));
	// 7 and 40 have no common divisor, so this visits every row once.
	const shuffled = ordered.map((_, i) => ordered[(i * 7) % 40]);
	const oneCapture = Array.from({ length: 30 }, (_, i) =>
		row(((i * 7) % 30).toString(16).padStart(16, '0'), 5),
	);
	const wide = Array.from({ length: 30 }, (_, i) =>
		row(`w${100 + i}`, i, { text: 'aé漢😀'.repeat(20 + i) }),
	);
	const noTime = JSON.stringify({ id: 'evd_none', text: 'no time' });

	const cases: {
		name: string;
		content: string;
		maxRecords?: number;
		maxBytes?: number;
	}[] = [
		{ name: 'in time order', content: ordered.join('\n'), maxRecords: 7 },
		{ name: 'out of order', content: shuffled.join('\n'), maxRecords: 7 },
		{
			name: 'out of order, byte cap',
			content: `${shuffled.join('\n')}\n`,
			maxBytes: 900,
		},
		{
			name: 'both caps',
			content: `${shuffled.join('\n')}\n`,
			maxRecords: 9,
			maxBytes: 700,
		},
		{
			name: 'a cut inside one capture',
			content: `${oneCapture.join('\n')}\n`,
			maxRecords: 11,
		},
		{
			name: 'equal rows',
			content: `${[...oneCapture, ...oneCapture].join('\n')}\n`,
			maxRecords: 11,
		},
		{
			name: 'CRLF and blank lines',
			content: `${shuffled.join('\r\n')}\r\n\r\n\n`,
			maxRecords: 7,
		},
		{
			name: 'no final newline',
			content: [...ordered, noTime].join('\n'),
			maxRecords: 30,
		},
		{
			name: 'multi-byte characters',
			content: `${wide.join('\n')}\n`,
			maxBytes: 3000,
		},
		{
			name: 'corrupt rows and rows without a time',
			content: [noTime, '{broken', ...ordered, '  ', noTime].join('\n'),
			maxRecords: 41,
		},
		{
			// The index drops the long rows before it reads the last, short one.
			name: 'a short row older than a dropped long row',
			content: [
				...ordered.slice(30, 34),
				...[20, 1].map((i) => row(`l${i}`, i, { text: 'x'.repeat(500) })),
				row('short', 10),
			].join('\n'),
			maxBytes: 600,
		},
		{
			name: 'a byte cap below the newest row',
			content: `${[...ordered, row('last', 99, { text: 'x'.repeat(600) })].join('\n')}\n`,
			maxBytes: 600,
		},
	];

	// Reads of 7 bytes split rows, line ends and characters at every position.
	for (const readSize of [CHUNK, 7]) {
		test.each(cases)(`$name, reads of ${readSize} bytes`, async ({
			content,
			maxRecords,
			maxBytes,
		}) => {
			fs.writeFileSync(cache, content);
			interceptReads((file, buffer, offset, length, position) =>
				file.read(buffer, offset, Math.min(length, readSize), position),
			);
			const expected = pruneInMemory(content, maxRecords, maxBytes);

			const preview = await pruneEvidenceDocuments({
				directory: dir,
				maxRecords,
				maxBytes,
				dryRun: true,
			});
			expect(fs.readFileSync(cache, 'utf8')).toBe(content);

			const result = await pruneEvidenceDocuments({
				directory: dir,
				maxRecords,
				maxBytes,
			});
			expect(fs.readFileSync(cache, 'utf8')).toBe(expected.content);
			const kept = expected.content.split('\n').length - 1;
			expect(result).toEqual({
				inventory: expected.inventory,
				selected: expected.inventory - kept,
				archived: expected.inventory - kept,
				corrupt: expected.corrupt,
				bytesBefore: Buffer.byteLength(content),
				bytesAfter: Buffer.byteLength(expected.content),
				dryRun: false,
				aborted: false,
			});
			expect(preview).toEqual({ ...result, archived: 0, dryRun: true });
			expect(openHandles).toBe(0);
		});
	}

	test('with a multi-byte character across two full reads', async () => {
		// The pad puts the 4-byte character 2 bytes before the chunk end.
		const head = '{"id":"evd_1","text":"';
		const pad = 'x'.repeat(CHUNK - 2 - head.length);
		const content = `${head}${pad}😀","capturedAt":"2026-02-01"}\n${row('old', 1)}\n`;
		expect(Buffer.from(content).indexOf('😀')).toBe(CHUNK - 2);
		fs.writeFileSync(cache, content);

		await pruneEvidenceDocuments({ directory: dir, maxRecords: 1 });

		expect(fs.readFileSync(cache, 'utf8')).toBe(
			pruneInMemory(content, 1).content,
		);
	});
});

describe('the copy pass', () => {
	const content = `${[row('a', 3), row('b', 1), row('c', 2)].join('\n')}\n`;

	test('a partial write is completed', async () => {
		fs.writeFileSync(cache, content);
		_internals.writeSync = (fd, data) =>
			original.writeSync(fd, data.subarray(0, 5));

		await pruneEvidenceDocuments({ directory: dir, maxRecords: 2 });

		expect(fs.readFileSync(cache, 'utf8')).toBe(
			`${row('a', 3)}\n${row('c', 2)}\n`,
		);
	});

	const late = row('new', 9);
	test.each([
		[
			'old and new rows',
			'',
			`${row('old', 0)}\n${late}\n`,
			[row('old', 0), late],
		],
		[
			'the second half of a row',
			late.slice(0, 30),
			`${late.slice(30)}\n`,
			[late],
		],
		['an LF that was missing', row('b', 1), `\n${late}\n`, [late]],
		['a row and a half', '', `${late}\n${late.slice(0, 30)}`, [late]],
	])('keeps the complete rows that are appended during the copy: %s', async (_name, tail, added, kept) => {
		fs.writeFileSync(cache, content + tail);
		let syncs = 0;
		_internals.fsyncSync = (fd) => {
			if (++syncs === 1) fs.appendFileSync(cache, added);
			original.fsyncSync(fd);
		};

		const result = await pruneEvidenceDocuments({
			directory: dir,
			maxRecords: 2,
		});

		expect(fs.readFileSync(cache, 'utf8')).toBe(
			`${[row('a', 3), row('c', 2), ...kept].join('\n')}\n`,
		);
		expect(result.bytesAfter).toBe(fs.statSync(cache).size);
		expect(result.corrupt).toBe(0);
		expect(syncs).toBe(2);
	});

	const failures: { name: string; arrange: () => void }[] = [
		{
			name: 'a read error',
			arrange: () => {
				let copying = false;
				_internals.openSync = (p, flags) => {
					copying = true;
					return original.openSync(p, flags);
				};
				interceptReads((file, buffer, offset, length, position) => {
					if (copying) throw new Error('EIO: read error');
					return file.read(buffer, offset, length, position);
				});
			},
		},
		{
			name: 'a file that became shorter',
			arrange: () => {
				let copying = false;
				_internals.openSync = (p, flags) => {
					copying = true;
					return original.openSync(p, flags);
				};
				interceptReads((file, buffer, offset, length, position) =>
					copying
						? Promise.resolve({ bytesRead: 0 })
						: file.read(buffer, offset, length, position),
				);
			},
		},
		{
			name: 'a write that takes no data',
			arrange: () => {
				interceptReads((file, ...args) => file.read(...args));
				_internals.writeSync = () => 0;
			},
		},
		{
			name: 'an fsync error',
			arrange: () => {
				interceptReads((file, ...args) => file.read(...args));
				_internals.fsyncSync = () => {
					throw new Error('EIO: fsync error');
				};
			},
		},
	];

	test.each(failures)('$name leaves the original and no temp file', async ({
		arrange,
	}) => {
		fs.writeFileSync(cache, content);
		arrange();

		await expect(
			pruneEvidenceDocuments({ directory: dir, maxRecords: 2 }),
		).rejects.toThrow(/rewrite failed/);

		expect(fs.readFileSync(cache, 'utf8')).toBe(content);
		expect(cacheFiles()).toEqual(['documents.jsonl']);
		expect(openHandles).toBe(0);
	});
});
