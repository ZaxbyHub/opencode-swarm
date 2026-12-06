/** Regression for issue #3927 AC4: removed fallback counters must leave all non-test TypeScript source. */
import { describe, expect, it } from 'bun:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const identifiers = ['model_fallback_index', 'modelFallbackExhausted'];
const maxSourceFiles = 2000;
const maxSourceBytes = 32 * 1024 * 1024;
async function sourceFiles(
	directory: string,
	files: string[] = [],
): Promise<string[]> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) await sourceFiles(path, files);
		else if (
			entry.isFile() &&
			entry.name.endsWith('.ts') &&
			!entry.name.endsWith('.test.ts')
		) {
			files.push(path);
			if (files.length > maxSourceFiles)
				throw new Error('src TypeScript file scan exceeded its bound');
		}
	}
	return files;
}

describe('model fallback session fields — #3927 AC4', () => {
	it('removes the legacy field names from every non-test TypeScript source file', async () => {
		const srcRoot = fileURLToPath(new URL('../../../src/', import.meta.url));
		const paths = await sourceFiles(srcRoot);
		let totalBytes = 0;
		const occurrences: string[] = [];
		for (const path of paths) {
			const size = (await stat(path)).size;
			totalBytes += size;
			if (totalBytes > maxSourceBytes)
				throw new Error('src TypeScript scan exceeded its byte bound');
			const contents = await readFile(path, 'utf8');
			for (const identifier of identifiers) {
				if (contents.includes(identifier))
					occurrences.push(relative(srcRoot, path) + ': ' + identifier);
			}
		}
		expect(occurrences).toEqual([]);
	});
});
