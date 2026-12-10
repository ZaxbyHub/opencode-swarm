/**
 * Issue #3829 acceptance. Registry reads use an in-memory loopback server.
 * No real credentials or remote registry are used.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';

setDefaultTimeout(120_000);

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
	createRegistryReader,
	previewRegistryRestore,
	publishVerifiedPackage,
} from '../../scripts/publish-verified-package.mjs';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const NAME = 'fixture-release-3829';
const VERSION = '2.0.0';
const PREVIOUS = '1.0.0';
const TAG = 'latest';
const sha512 = (bytes: Buffer) =>
	'sha512-' + createHash('sha512').update(bytes).digest('base64');

let archives: Record<string, Buffer>;
let server: Server;
let directory: string;
let artifact: {
	path: string;
	name: string;
	version: string;
	integrity: string;
	tag: string;
};
let packument: any;
let baseUrl: string;
let readFailure: number | null;
let tagWrites: Array<[string, string, string | null]>;
let publishes: string[];

beforeEach(async () => {
	directory = canonicalMkdtemp('audit-3829-');
	const previousBytes = tarball(PREVIOUS, 'module.exports = "previous";');
	const bytes = tarball(VERSION, 'module.exports = "verified";');
	archives = { [PREVIOUS]: previousBytes, [VERSION]: bytes };
	const file = path.join(directory, 'verified.tgz');
	writeFileSync(file, bytes);
	artifact = {
		path: file,
		name: NAME,
		version: VERSION,
		integrity: sha512(bytes),
		tag: TAG,
	};
	packument = {
		name: NAME,
		versions: {
			[PREVIOUS]: {
				name: NAME,
				version: PREVIOUS,
				dist: { integrity: sha512(previousBytes) },
			},
		},
		'dist-tags': { [TAG]: PREVIOUS },
	};
	readFailure = null;
	tagWrites = [];
	publishes = [];
	server = createServer((req, res) => {
		if (req.method === 'GET' && req.url?.startsWith('/tar/')) {
			const version = req.url.slice('/tar/'.length);
			if (!archives[version]) {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			res.end(archives[version]);
			return;
		}
		if (req.method !== 'GET' || req.url !== '/' + NAME) {
			res.writeHead(404).end();
			return;
		}
		if (readFailure !== null) {
			res.writeHead(readFailure).end();
			return;
		}
		if (packument === null) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(packument));
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const address = server.address();
	if (
		!address ||
		typeof address === 'string' ||
		address.address !== '127.0.0.1'
	) {
		throw new Error('expected a disposable IPv4 loopback registry');
	}
	baseUrl = 'http://127.0.0.1:' + address.port;
	packument.versions[PREVIOUS].dist.tarball = baseUrl + '/tar/' + PREVIOUS;
});

afterEach(async () => {
	if (server)
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	if (directory) safeRmRecursive(directory);
});

function tarball(version: string, text: string): Buffer {
	const entries: Array<[string, Buffer]> = [
		[
			'package/package.json',
			Buffer.from(JSON.stringify({ name: NAME, version, main: 'index.js' })),
		],
		['package/index.js', Buffer.from(text)],
	];
	const blocks: Buffer[] = [];
	for (const [name, data] of entries) {
		const header = Buffer.alloc(512);
		header.write(name, 0, 100, 'utf8');
		header.write('0000644\0', 100, 8, 'ascii');
		header.write('0000000\0', 108, 8, 'ascii');
		header.write('0000000\0', 116, 8, 'ascii');
		header.write(
			data.length.toString(8).padStart(11, '0') + '\0',
			124,
			12,
			'ascii',
		);
		header.write('00000000000\0', 136, 12, 'ascii');
		header.fill(32, 148, 156);
		header.write('0', 156, 1, 'ascii');
		header.write('ustar\0', 257, 6, 'ascii');
		header.write('00', 263, 2, 'ascii');
		const sum = header.reduce((total, byte) => total + byte, 0);
		header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
		blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks));
}

async function npmInstallSelected(dir: string): Promise<string> {
	mkdirSync(dir);
	writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ private: true, name: 'consumer-3829', version: '1.0.0' }),
	);
	const npmBin = Bun.which('npm');
	const nodeBin = Bun.which('node');
	if (!npmBin || !nodeBin)
		throw new Error(
			'npm and node are required for the consumer acceptance test',
		);
	const npmCli =
		process.platform === 'win32'
			? path.join(
					path.dirname(npmBin),
					'node_modules',
					'npm',
					'bin',
					'npm-cli.js',
				)
			: realpathSync(npmBin);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key, value]) =>
				value !== undefined &&
				!/^(npm_config_|npm_token$|node_auth_token$)/i.test(key),
		),
	) as Record<string, string>;
	env.NPM_CONFIG_USERCONFIG = path.join(dir, '.npmrc');
	env.NPM_CONFIG_GLOBALCONFIG = path.join(dir, '.npmrc-global');
	env.NPM_CONFIG_CACHE = path.join(dir, 'cache');
	writeFileSync(env.NPM_CONFIG_USERCONFIG, '');
	writeFileSync(env.NPM_CONFIG_GLOBALCONFIG, '');
	const args = [
		npmCli,
		'install',
		NAME + '@' + TAG,
		'--registry',
		baseUrl,
		'--ignore-scripts',
		'--no-audit',
		'--no-fund',
		'--no-package-lock',
		'--fetch-retries=0',
	];
	await new Promise<void>((resolve, reject) => {
		const child = spawn(nodeBin, args, {
			cwd: dir,
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
		});
		let capturedBytes = 0;
		let failure: Error | undefined;
		const timer = setTimeout(() => {
			failure = new Error('npm install timed out');
			child.kill();
		}, 30_000);
		function consume(chunk: Buffer) {
			capturedBytes += chunk.length;
			if (capturedBytes > 1024 * 1024 && !failure) {
				failure = new Error('npm output limit exceeded');
				child.kill();
			}
		}
		child.stdout.on('data', consume);
		child.stderr.on('data', consume);
		child.once('error', (error) => {
			failure = error;
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			if (failure) reject(failure);
			else if (code !== 0)
				reject(new Error('npm install failed with exit code ' + code));
			else resolve();
		});
	});
	return readFileSync(path.join(dir, 'node_modules', NAME, 'index.js'), 'utf8');
}

function adapter() {
	const reader = createRegistryReader(baseUrl);
	return {
		readPackage: (name: string) => reader.readPackage(name),
		setTag: async (name: string, tag: string, version: string | null) => {
			tagWrites.push([name, tag, version]);
			if (version === null) delete packument['dist-tags'][tag];
			else packument['dist-tags'][tag] = version;
		},
	};
}

function storePublication(a: typeof artifact) {
	const bytes = readFileSync(a.path);
	packument.versions[a.version] = {
		name: a.name,
		version: a.version,
		dist: { integrity: sha512(bytes), tarball: baseUrl + '/tar/' + a.version },
	};
	packument['dist-tags'][a.tag] = a.version;
}

describe('issue #3829 verified package and disposable-registry reconciliation', () => {
	test('a lost OIDC acknowledgement reconciles the exact bytes once and restores the earlier tag', async () => {
		const registry = adapter();
		const previousIntegrity = packument.versions[PREVIOUS].dist.integrity;
		const receipt = await publishVerifiedPackage({
			artifact,
			registry,
			publish: async (mode: string, a: typeof artifact) => {
				publishes.push(mode);
				storePublication(a);
				throw new Error('simulated acknowledgement loss after registry commit');
			},
		});
		expect(publishes).toEqual(['oidc']);
		expect(receipt).toMatchObject({
			name: NAME,
			version: VERSION,
			integrity: artifact.integrity,
			tag: TAG,
			previousVersion: PREVIOUS,
			previousIntegrity,
		});
		expect((await registry.readPackage(NAME))['dist-tags'][TAG]).toBe(VERSION);
		expect(await npmInstallSelected(path.join(directory, 'consumer-new'))).toBe(
			'module.exports = "verified";',
		);

		const action = await previewRegistryRestore({
			artifact,
			receipt,
			registry,
		});
		expect(action).toEqual(['dist-tag', 'add', NAME + '@' + PREVIOUS, TAG]);
		await registry.setTag(NAME, TAG, PREVIOUS);
		const restored = await registry.readPackage(NAME);
		expect(restored['dist-tags'][TAG]).toBe(PREVIOUS);
		expect(restored.versions[PREVIOUS].dist.integrity).toBe(previousIntegrity);
		expect(restored.versions[VERSION].dist.integrity).toBe(artifact.integrity);
		expect(
			await npmInstallSelected(path.join(directory, 'consumer-restored')),
		).toBe('module.exports = "previous";');
		expect(tagWrites).toEqual([[NAME, TAG, PREVIOUS]]);
		expect(
			await previewRegistryRestore({ artifact, receipt, registry }),
		).toBeNull();
		expect(tagWrites).toEqual([[NAME, TAG, PREVIOUS]]);
	});

	test('only an absent version and unchanged tag permit the existing token fallback', async () => {
		const registry = adapter();
		await publishVerifiedPackage({
			artifact,
			registry,
			publish: async (mode: string, a: typeof artifact) => {
				publishes.push(mode);
				if (mode === 'oidc') throw new Error('definite failed publish');
				storePublication(a);
			},
		});
		expect(publishes).toEqual(['oidc', 'token']);
		const selected = await registry.readPackage(NAME);
		expect(selected['dist-tags'][TAG]).toBe(VERSION);
		expect(selected.versions[VERSION].dist.integrity).toBe(artifact.integrity);
	});

	test('wrong bytes at the same package version never receive a fallback or tag mutation', async () => {
		const registry = adapter();
		await expect(
			publishVerifiedPackage({
				artifact,
				registry,
				publish: async (mode: string) => {
					publishes.push(mode);
					packument.versions[VERSION] = {
						name: NAME,
						version: VERSION,
						dist: { integrity: sha512(Buffer.from('wrong bytes')) },
					};
					packument['dist-tags'][TAG] = VERSION;
					throw new Error('lost acknowledgement');
				},
			}),
		).rejects.toThrow();
		expect(publishes).toEqual(['oidc']);
		expect(tagWrites).toEqual([]);
	});

	test('a changed tag blocks retry after a failed first publication', async () => {
		const registry = adapter();
		await expect(
			publishVerifiedPackage({
				artifact,
				registry,
				publish: async (mode: string) => {
					publishes.push(mode);
					packument['dist-tags'][TAG] = '3.0.0';
					throw new Error('first publication failed');
				},
			}),
		).rejects.toThrow();
		expect(publishes).toEqual(['oidc']);
		expect(packument['dist-tags'][TAG]).toBe('3.0.0');
		expect(tagWrites).toEqual([]);
	});

	test('indeterminate registry reads do not trigger a second publication', async () => {
		const registry = adapter();
		await expect(
			publishVerifiedPackage({
				artifact,
				registry,
				publish: async (mode: string) => {
					publishes.push(mode);
					readFailure = 503;
					throw new Error('ambiguous publication failure');
				},
			}),
		).rejects.toThrow();
		expect(publishes).toEqual(['oidc']);
		expect(tagWrites).toEqual([]);
	});

	test('rejects a changed local artifact before any publication', async () => {
		const registry = adapter();
		writeFileSync(artifact.path, 'different bytes after verification');
		await expect(
			publishVerifiedPackage({
				artifact,
				registry,
				publish: async (mode: string) => {
					publishes.push(mode);
				},
			}),
		).rejects.toThrow();
		expect(publishes).toEqual([]);
		expect(packument['dist-tags'][TAG]).toBe(PREVIOUS);
	});

	test('refuses rollback if another publisher has changed the tag', async () => {
		const registry = adapter();
		const receipt = await publishVerifiedPackage({
			artifact,
			registry,
			publish: async (_mode: string, a: typeof artifact) => storePublication(a),
		});
		packument['dist-tags'][TAG] = '3.0.0';
		await expect(
			previewRegistryRestore({ artifact, receipt, registry }),
		).rejects.toThrow();
		expect(packument['dist-tags'][TAG]).toBe('3.0.0');
		expect(tagWrites).toEqual([]);
	});
	test('rejects metadata for a different package identity without publishing or changing selection', async () => {
		const registry = adapter();
		packument.name = 'different-package';
		await expect(
			publishVerifiedPackage({
				artifact,
				registry,
				publish: async (mode: string) => {
					publishes.push(mode);
				},
			}),
		).rejects.toThrow();
		expect(publishes).toEqual([]);
		expect(packument['dist-tags'][TAG]).toBe(PREVIOUS);
		expect(tagWrites).toEqual([]);
	});

	test('recognizes an already committed exact package and tag without publishing again', async () => {
		const registry = adapter();
		storePublication(artifact);
		await publishVerifiedPackage({
			artifact,
			registry,
			publish: async (mode: string) => {
				publishes.push(mode);
			},
		});
		expect(publishes).toEqual([]);
		expect(packument['dist-tags'][TAG]).toBe(VERSION);
	});
	test('refuses rollback if the previous package identity has changed', async () => {
		const registry = adapter();
		const receipt = await publishVerifiedPackage({
			artifact,
			registry,
			publish: async (_mode: string, a: typeof artifact) => storePublication(a),
		});
		packument.versions[PREVIOUS].dist.integrity = sha512(
			Buffer.from('replaced historical bytes'),
		);
		await expect(
			previewRegistryRestore({ artifact, receipt, registry }),
		).rejects.toThrow();
		expect(packument['dist-tags'][TAG]).toBe(VERSION);
		expect(tagWrites).toEqual([]);
	});
});

test('an acknowledged OIDC publish waits for stale metadata without a token write', async () => {
	const registry = adapter();
	const before = structuredClone(packument);
	let reads = 0;
	const observed = {
		...registry,
		async readPackage(name: string) {
			reads += 1;
			if (reads === 2) return before;
			return registry.readPackage(name);
		},
	};
	const receipt = await publishVerifiedPackage({
		artifact,
		registry: observed,
		publish: async (mode: string, next: typeof artifact) => {
			publishes.push(mode);
			storePublication(next);
		},
	});
	expect(publishes).toEqual(['oidc']);
	expect(reads).toBe(3);
	expect(receipt.integrity).toBe(artifact.integrity);
	expect(receipt.previousVersion).toBe(PREVIOUS);
});
