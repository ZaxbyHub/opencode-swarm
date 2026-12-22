import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import '../../../src/lang/backends';
import {
	clearDispatchCache,
	_internals as dispatchInternals,
	pickBackend,
} from '../../../src/lang/dispatch';
import { MANIFEST_FILES } from '../../../src/lang/manifest-files';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

// Keep this acceptance ceiling aligned with findManifestRoot's documented
// maximum upward search. This discriminating check counts every sync and async
// filesystem API used by dispatch: the historical base fails its zero-sync
// assertion, while the current async implementation stays within the ceiling.
const MAX_MANIFEST_SEARCH_DEPTH = 32;
// Beyond the bounded trace validation, a warm lookup performs at most two
// async realpath operations, one root directory listing, and one async stat
// for each known manifest. The ceiling intentionally counts every filesystem
// API used by the implementation, not just the operations this fixture needs.
const MAX_WARM_LOOKUP_FS_OPS =
	MAX_MANIFEST_SEARCH_DEPTH + MANIFEST_FILES.length + 3;

describe('language dispatch manifest-root cache invalidation (#2489)', () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = canonicalMkdtemp('dispatch-manifest-root-invalidation-');
		clearDispatchCache();
	});

	afterEach(() => {
		clearDispatchCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test('a newly added closer Cargo.toml changes dispatch from typescript to rust', async () => {
		const packageRoot = path.join(tempDir, 'package-root');
		const closerRoot = path.join(packageRoot, 'packages', 'worker');
		const sourceDir = path.join(closerRoot, 'src');
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(
			path.join(packageRoot, 'package.json'),
			'{"name":"workspace"}',
		);

		expect((await pickBackend(sourceDir))?.id).toBe('typescript');

		// The cached ancestor must not hide a manifest created closer to the caller.
		fs.writeFileSync(
			path.join(closerRoot, 'Cargo.toml'),
			'[package]\nname = "worker"\n',
		);
		expect((await pickBackend(sourceDir))?.id).toBe('rust');
	});

	test('a manifest created beyond the first two trace entries invalidates the warm root', async () => {
		const packageRoot = path.join(tempDir, 'deep-package-root');
		const closerRoot = path.join(packageRoot, 'a', 'b');
		const sourceDir = path.join(closerRoot, 'c', 'd', 'e', 'f');
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(
			path.join(packageRoot, 'package.json'),
			'{"name":"deep-workspace"}',
		);

		// Use whole-second metadata so the restoration does not itself change
		// mtime through filesystem timestamp quantization.
		const stableRootTime = new Date(
			Math.floor(fs.statSync(closerRoot).mtimeMs / 1000) * 1000,
		);
		fs.utimesSync(closerRoot, stableRootTime, stableRootTime);
		expect((await pickBackend(sourceDir))?.id).toBe('typescript');
		// Creating an entry would ordinarily advance directory mtime/size. Restore
		// the cached timestamps to prove freshness comes from the live listing.
		const cachedRootStamp = fs.statSync(closerRoot);
		fs.writeFileSync(
			path.join(closerRoot, 'Cargo.toml'),
			'[package]\nname = "deep-worker"\n',
		);
		fs.utimesSync(closerRoot, cachedRootStamp.atime, cachedRootStamp.mtime);
		expect((await pickBackend(sourceDir))?.id).toBe('rust');
	});

	test('deleting the cached closer Cargo.toml falls back to ancestor package.json', async () => {
		const packageRoot = path.join(tempDir, 'package-root');
		const closerRoot = path.join(packageRoot, 'packages', 'worker');
		const sourceDir = path.join(closerRoot, 'src');
		const cargoManifest = path.join(closerRoot, 'Cargo.toml');
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(
			path.join(packageRoot, 'package.json'),
			'{"name":"workspace"}',
		);
		fs.writeFileSync(cargoManifest, '[package]\nname = "worker"\n');

		expect((await pickBackend(sourceDir))?.id).toBe('rust');

		// Losing the cached manifest root must resume the ancestor search.
		fs.unlinkSync(cargoManifest);
		expect((await pickBackend(sourceDir))?.id).toBe('typescript');
	});

	test('preserves: editing the selected ancestor manifest re-runs language detection', async () => {
		const packageRoot = path.join(tempDir, 'package-root');
		const sourceDir = path.join(packageRoot, 'src', 'nested');
		const packageManifest = path.join(packageRoot, 'package.json');
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(packageManifest, '{"name":"before"}');

		const realDetect = dispatchInternals.detectProjectLanguages;
		let detectCalls = 0;
		dispatchInternals.detectProjectLanguages = async (dir) => {
			detectCalls++;
			return realDetect(dir);
		};
		try {
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			expect(detectCalls).toBe(1);

			fs.writeFileSync(
				packageManifest,
				'{"name":"after-with-a-different-size"}',
			);
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			expect(detectCalls).toBe(2);
		} finally {
			dispatchInternals.detectProjectLanguages = realDetect;
		}
	});

	test('preserves: unchanged repeats reuse the detected backend', async () => {
		const packageRoot = path.join(tempDir, 'package-root');
		const sourceDir = path.join(packageRoot, 'src', 'nested');
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(
			path.join(packageRoot, 'package.json'),
			'{"name":"unchanged"}',
		);

		const realDetect = dispatchInternals.detectProjectLanguages;
		let detectCalls = 0;
		dispatchInternals.detectProjectLanguages = async (dir) => {
			detectCalls++;
			return realDetect(dir);
		};
		try {
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			expect(detectCalls).toBe(1);
		} finally {
			dispatchInternals.detectProjectLanguages = realDetect;
		}
	});

	test('unchanged warm lookups keep manifest validation filesystem work bounded', async () => {
		const packageRoot = path.join(tempDir, 'package-root');
		const sourceDir = path.join(
			packageRoot,
			...Array.from({ length: 30 }, (_, index) => `d${index.toString(36)}`),
		);
		fs.mkdirSync(sourceDir, { recursive: true });
		fs.writeFileSync(
			path.join(packageRoot, 'package.json'),
			'{"name":"unchanged-bound"}',
		);

		const syncReaddirSpy = spyOn(fs, 'readdirSync');
		const syncStatSpy = spyOn(fs, 'statSync');
		const asyncReaddirSpy = spyOn(fs.promises, 'readdir');
		const asyncStatSpy = spyOn(fs.promises, 'stat');
		const asyncRealpathSpy = spyOn(fs.promises, 'realpath');
		try {
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');

			syncReaddirSpy.mockClear();
			syncStatSpy.mockClear();
			asyncReaddirSpy.mockClear();
			asyncStatSpy.mockClear();
			asyncRealpathSpy.mockClear();
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			const secondLookupOps =
				syncReaddirSpy.mock.calls.length +
				syncStatSpy.mock.calls.length +
				asyncReaddirSpy.mock.calls.length +
				asyncStatSpy.mock.calls.length +
				asyncRealpathSpy.mock.calls.length;

			syncReaddirSpy.mockClear();
			syncStatSpy.mockClear();
			asyncReaddirSpy.mockClear();
			asyncStatSpy.mockClear();
			asyncRealpathSpy.mockClear();
			expect((await pickBackend(sourceDir))?.id).toBe('typescript');
			const thirdLookupOps =
				syncReaddirSpy.mock.calls.length +
				syncStatSpy.mock.calls.length +
				asyncReaddirSpy.mock.calls.length +
				asyncStatSpy.mock.calls.length +
				asyncRealpathSpy.mock.calls.length;

			expect(secondLookupOps).toBeGreaterThan(0);
			expect(secondLookupOps).toBeLessThanOrEqual(MAX_WARM_LOOKUP_FS_OPS);
			expect(thirdLookupOps).toBe(secondLookupOps);
			expect(syncReaddirSpy).not.toHaveBeenCalled();
			expect(syncStatSpy).not.toHaveBeenCalled();
		} finally {
			syncReaddirSpy.mockRestore();
			syncStatSpy.mockRestore();
			asyncReaddirSpy.mockRestore();
			asyncStatSpy.mockRestore();
			asyncRealpathSpy.mockRestore();
		}
	});
});
