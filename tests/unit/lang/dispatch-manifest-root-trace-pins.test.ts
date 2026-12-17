/**
 * Pins for the manifest-root cache's live-listing validation and its upward
 * search bound (PR #4180 Stage B mutation pass). Observed only through the
 * public pickBackend API on real temp directories.
 *
 *  - a traced directory LOSING an entry (the `.git` boundary) must invalidate
 *    the warm root (a check that only asks whether the live listing is a
 *    subset of the recorded one would miss it);
 *  - a traced directory with the SAME number of entries but different names
 *    must invalidate it (a size-only comparison would miss it);
 *  - a traced directory that disappears must invalidate it;
 *  - the walk visits exactly MAX_MANIFEST_SEARCH_DEPTH (32) directories: a
 *    manifest 31 ancestors up is found, one 32 ancestors up is not.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import '../../../src/lang/backends';
import { clearDispatchCache, pickBackend } from '../../../src/lang/dispatch';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

describe('dispatch manifest-root trace validation pins', () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = canonicalMkdtemp('dispatch-trace-pin-');
		clearDispatchCache();
	});

	afterEach(() => {
		clearDispatchCache();
		safeRmRecursive(tempDir);
	});

	function projectUnderParentManifest(): { proj: string; src: string } {
		const parent = path.join(tempDir, 'parent');
		const proj = path.join(parent, 'proj');
		const src = path.join(proj, 'src');
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(parent, 'package.json'), '{"name":"parent"}');
		fs.mkdirSync(path.join(proj, '.git'));
		return { proj, src };
	}

	test('removing the .git boundary from a traced directory invalidates the warm root', async () => {
		const { proj, src } = projectUnderParentManifest();
		// The .git boundary stops the walk at `proj`, which has no manifest.
		const before = await pickBackend(src);
		expect(before?.id).not.toBe('typescript');

		fs.rmSync(path.join(proj, '.git'), { recursive: true });

		// Boundary gone: the walk now reaches the parent's package.json.
		expect((await pickBackend(src))?.id).toBe('typescript');
	});

	test('swapping the start directory entry for another of equal count invalidates the warm root', async () => {
		const parent = path.join(tempDir, 'swap-parent');
		const start = path.join(parent, 'start');
		fs.mkdirSync(start, { recursive: true });
		fs.writeFileSync(path.join(parent, 'package.json'), '{"name":"p"}');
		fs.writeFileSync(path.join(start, 'a.txt'), 'x');
		expect((await pickBackend(start))?.id).toBe('typescript');

		// start listing {a.txt} -> {Cargo.toml}: same size, different name. The
		// closer manifest must now win over the cached parent root.
		fs.rmSync(path.join(start, 'a.txt'));
		fs.writeFileSync(path.join(start, 'Cargo.toml'), '[package]\nname = "s"\n');

		expect((await pickBackend(start))?.id).toBe('rust');
	});

	test('a traced directory that disappears invalidates the warm root', async () => {
		const parent = path.join(tempDir, 'gone-parent');
		const child = path.join(parent, 'child');
		fs.mkdirSync(child, { recursive: true });
		fs.writeFileSync(path.join(parent, 'package.json'), '{"name":"p"}');
		expect((await pickBackend(child))?.id).toBe('typescript');

		fs.rmSync(child, { recursive: true });

		// The cached root (parent) was proven through `child`'s listing; with
		// `child` gone the lookup must not keep serving it.
		expect((await pickBackend(child))?.id).not.toBe('typescript');
	});

	test('the upward search visits exactly 32 directories', async () => {
		const build = (name: string, levels: number): string => {
			const top = path.join(tempDir, name);
			fs.mkdirSync(top, { recursive: true });
			fs.writeFileSync(path.join(top, 'package.json'), '{"name":"deep"}');
			let cur = top;
			for (let i = 0; i < levels; i++) cur = path.join(cur, 'd');
			fs.mkdirSync(cur, { recursive: true });
			return cur;
		};
		// Manifest 31 ancestors above the start: the 32nd directory visited.
		expect((await pickBackend(build('edge-in', 31)))?.id).toBe('typescript');
		// 32 ancestors above: beyond the bound, never reached.
		expect((await pickBackend(build('edge-out', 32)))?.id).not.toBe(
			'typescript',
		);
	});
});
