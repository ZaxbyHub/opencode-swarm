/**
 * Pins for readCachedParsedFile's stored `sourceText` (PR #4180 Stage B).
 *
 * The cached sourceText must be the text `readText` returned UNDER the cache's
 * own stamp, never the caller-supplied `currentText` (which was decoded before
 * the stamp and may be stale). A mutant that stores `currentText ?? content`
 * would let a stale caller text validate a parse of different bytes.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	getSwarmArtifactCacheStats,
	readCachedParsedFile,
	readCachedParsedFileSync,
	resetSwarmArtifactCache,
} from '../../../src/utils/swarm-artifact-cache';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const parse = (content: string) => JSON.parse(content) as { v: string };

describe('readCachedParsedFile sourceText provenance', () => {
	let dir: string;
	let file: string;

	beforeEach(async () => {
		resetSwarmArtifactCache();
		dir = canonicalMkdtemp('artifact-cache-pin-');
		file = join(dir, 'a.json');
		await writeFile(file, '{"v":"disk"}', 'utf-8');
	});

	afterEach(async () => {
		resetSwarmArtifactCache();
		await rm(dir, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	});

	test('a stale caller text never validates the entry stored from the bytes actually read', async () => {
		const read = () => readFile(file, 'utf-8');
		// First call carries a stale caller text; the stored sourceText must be
		// what readText returned ('{"v":"disk"}'), not '{"v":"stale"}'.
		const first = await readCachedParsedFile(
			file,
			'ns',
			read,
			parse,
			'{"v":"stale"}',
		);
		expect(first).toEqual({ v: 'disk' });
		expect(getSwarmArtifactCacheStats().parseCount).toBe(1);

		// Replaying the stale text must MISS (cached sourceText is the disk text).
		const replay = await readCachedParsedFile(
			file,
			'ns',
			read,
			parse,
			'{"v":"stale"}',
		);
		expect(replay).toEqual({ v: 'disk' });
		let stats = getSwarmArtifactCacheStats();
		expect(stats.parsedCacheHitCount).toBe(0);
		expect(stats.parseCount).toBe(2);

		// The true on-disk text hits.
		const hit = await readCachedParsedFile(
			file,
			'ns',
			read,
			parse,
			'{"v":"disk"}',
		);
		expect(hit).toEqual({ v: 'disk' });
		stats = getSwarmArtifactCacheStats();
		expect(stats.parsedCacheHitCount).toBe(1);
		expect(stats.parseCount).toBe(2);
	});

	test('an entry stored by the sync reader (no sourceText) is never a hit for a caller that supplies text', async () => {
		expect(
			readCachedParsedFileSync(
				file,
				'ns',
				() => readFileSync(file, 'utf-8'),
				parse,
			),
		).toEqual({ v: 'disk' });
		expect(getSwarmArtifactCacheStats().parseCount).toBe(1);

		const result = await readCachedParsedFile(
			file,
			'ns',
			() => readFile(file, 'utf-8'),
			parse,
			'{"v":"disk"}',
		);
		expect(result).toEqual({ v: 'disk' });
		const stats = getSwarmArtifactCacheStats();
		expect(stats.parsedCacheHitCount).toBe(0);
		expect(stats.parseCount).toBe(2);
	});
});
