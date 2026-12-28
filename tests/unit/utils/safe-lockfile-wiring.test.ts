/**
 * Ratchet: `src/utils/safe-lockfile.ts` is the only production module that may
 * load `proper-lockfile`. A direct import brings back the default
 * `onCompromised`, which throws from a timer.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

const SRC = path.resolve(import.meta.dir, '..', '..', '..', 'src');
const WRAPPER = 'utils/safe-lockfile.ts';
/** Static, dynamic, `require` and type imports. `declare module` is allowed. */
const LOADS_LIBRARY =
	/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`]proper-lockfile(?:\/[^'"`]*)?['"`]/;

function productionFiles(): string[] {
	return readdirSync(SRC, { recursive: true, encoding: 'utf-8' })
		.map((file) => file.replaceAll('\\', '/'))
		.filter((file) => /\.[cm]?[jt]sx?$/.test(file))
		.filter((file) => !/(?:\.test\.|(?:^|\/)__tests__\/)/.test(file));
}

describe('proper-lockfile is only used through safe-lockfile', () => {
	test('no other production module loads the library', () => {
		const loaders = productionFiles().filter((file) =>
			LOADS_LIBRARY.test(readFileSync(path.join(SRC, file), 'utf-8')),
		);
		expect(loaders).toEqual([WRAPPER]);
		// Reads all of src: 11.3 s was measured on a first run with a cold cache.
	}, 60_000);

	test.each([
		"import lockfile from 'proper-lockfile';",
		"import {\n\tlock,\n} from 'proper-lockfile';",
		"const l = (await import('proper-lockfile')).default;",
		"type L = typeof import('proper-lockfile')['lock'];",
		"const l = require('proper-lockfile');",
		'import l from "proper-lockfile/lib/lockfile.js";',
		"import 'proper-lockfile';",
	])('the scan finds %j', (source) => {
		expect(LOADS_LIBRARY.test(source)).toBe(true);
	});

	test.each([
		"declare module 'proper-lockfile' {",
		'// uses proper-lockfile underneath',
	])('the scan ignores %j', (source) => {
		expect(LOADS_LIBRARY.test(source)).toBe(false);
	});
});

test('a pull request that changes the lock module runs on all platforms', () => {
	const workflow = readFileSync(
		path.join(SRC, '../.github/workflows/ci.yml'),
		'utf-8',
	);
	const filters = [...workflow.matchAll(/grep -E '(\^\(src\/[^']+)'/g)];
	expect(filters).toHaveLength(1);
	const platformPaths = new RegExp(filters[0][1]);
	expect('src/utils/safe-lockfile.ts').toMatch(platformPaths);
	expect('src/utils/logger.ts').not.toMatch(platformPaths);
});
