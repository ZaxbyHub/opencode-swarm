/** Supplemental issue #3829 CLI carry tests. All registry traffic is loopback only. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
	previewRegistryRestore,
	publishVerifiedPackage,
} from '../../scripts/publish-verified-package.mjs';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const NAME = 'fixture-release-3829';
const VERSION = '2.0.0';
const PREVIOUS = '1.0.0';
const sha512 = (bytes: Buffer) =>
	'sha512-' + createHash('sha512').update(bytes).digest('base64');
const NEW_SOURCE = 'module.exports = "new";';
function packageArchive(version: string, source: string): Buffer {
	const entries: Array<[string, Buffer]> = [
		[
			'package/package.json',
			Buffer.from(JSON.stringify({ name: NAME, version, main: 'index.js' })),
		],
		['package/index.js', Buffer.from(source)],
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
		header.write(
			header
				.reduce((sum, byte) => sum + byte, 0)
				.toString(8)
				.padStart(6, '0') + '\0 ',
			148,
			8,
			'ascii',
		);
		blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return gzipSync(Buffer.concat(blocks));
}
const INTEGRITY = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
let server: Server;
let directory: string;
let baseUrl: string;
let selectedVersion: string;
let packument: Record<string, unknown>;

beforeEach(async () => {
	directory = canonicalMkdtemp('carry-3829-');
	selectedVersion = VERSION;
	packument = {
		name: NAME,
		versions: {
			[PREVIOUS]: {
				name: NAME,
				version: PREVIOUS,
				dist: { integrity: INTEGRITY },
			},
			[VERSION]: {
				name: NAME,
				version: VERSION,
				dist: { integrity: INTEGRITY },
			},
		},
		'dist-tags': { latest: VERSION },
	};
	server = createServer((req, res) => {
		if (req.method !== 'GET' || req.url !== '/' + NAME) {
			res.writeHead(404).end();
			return;
		}
		(packument['dist-tags'] as Record<string, string>).latest = selectedVersion;
		res.writeHead(200, {
			'content-type': 'application/json',
			'cache-control': 'no-store',
		});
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
	)
		throw new Error('expected loopback fixture');
	baseUrl = 'http://127.0.0.1:' + address.port;
});

afterEach(async () => {
	if (server)
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	if (directory) safeRmRecursive(directory);
});

function receipt(overrides: Record<string, unknown> = {}) {
	return {
		schemaVersion: 1,
		name: NAME,
		version: VERSION,
		tag: 'latest',
		integrity: INTEGRITY,
		previousVersion: PREVIOUS,
		previousIntegrity: INTEGRITY,
		rollbackEligible: true,
		...overrides,
	};
}

async function runRestore(value: Record<string, unknown>) {
	const receiptFile = path.join(directory, 'publication.json');
	writeFileSync(receiptFile, JSON.stringify(value));
	const script = path.resolve(
		import.meta.dir,
		'../../scripts/publish-verified-package.mjs',
	);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!/^(npm_config_|npm_token$|node_auth_token$|actions_id_token_request_)/i.test(
					key,
				),
		),
	) as Record<string, string>;
	env.SWARM_RESTORE_PREVIEW_REGISTRY = baseUrl;
	return await new Promise<{
		code: number | null;
		stdout: string;
		stderr: string;
	}>((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[script, 'restore', '--receipt', receiptFile],
			{
				cwd: directory,
				env,
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true,
			},
		);
		let stdout = '';
		let stderr = '';
		let size = 0;
		let failure: Error | undefined;
		const timer = setTimeout(() => {
			failure = new Error('restore preview timed out');
			child.kill();
		}, 15_000);
		const consume = (target: 'stdout' | 'stderr', chunk: Buffer) => {
			size += chunk.length;
			if (size > 16 * 1024 && !failure) {
				failure = new Error('restore preview output limit exceeded');
				child.kill();
				return;
			}
			if (target === 'stdout') stdout += chunk.toString('utf8');
			else stderr += chunk.toString('utf8');
		};
		child.stdout.on('data', (chunk: Buffer) => consume('stdout', chunk));
		child.stderr.on('data', (chunk: Buffer) => consume('stderr', chunk));
		child.once('error', (error) => {
			failure = error;
		});
		child.once('close', (code) => {
			clearTimeout(timer);
			if (failure) reject(failure);
			else resolve({ code, stdout, stderr });
		});
	});
}

describe('issue #3829 verified publication carry cases', () => {
	test('a stale first registry probe followed by duplicate token rejection settles to the exact OIDC publication', async () => {
		const bytes = packageArchive(VERSION, NEW_SOURCE);
		const archive = path.join(directory, 'verified.tgz');
		writeFileSync(archive, bytes);
		const exactIntegrity = sha512(bytes);
		const previousIntegrity = INTEGRITY;
		const actual = {
			name: NAME,
			versions: {
				[PREVIOUS]: {
					name: NAME,
					version: PREVIOUS,
					dist: { integrity: previousIntegrity },
				},
				[VERSION]: {
					name: NAME,
					version: VERSION,
					dist: { integrity: exactIntegrity },
				},
			},
			'dist-tags': { latest: VERSION },
		};
		let reads = 0;
		let oidcCommitted = false;
		const registry = {
			async readPackage() {
				reads += 1;
				const stale = {
					name: NAME,
					versions: { [PREVIOUS]: actual.versions[PREVIOUS] },
					'dist-tags': { latest: PREVIOUS },
				};
				if (reads === 1 || reads === 2 || !oidcCommitted) return stale;
				return actual;
			},
		};
		const modes: string[] = [];
		const result = await publishVerifiedPackage({
			artifact: {
				path: archive,
				name: NAME,
				version: VERSION,
				integrity: exactIntegrity,
				tag: 'latest',
			},
			registry,
			publish: async (mode: string) => {
				modes.push(mode);
				if (mode === 'oidc') {
					oidcCommitted = true;
					throw new Error('OIDC acknowledgement lost after commit');
				}
				throw new Error('duplicate package version');
			},
		});
		expect(modes).toEqual(['oidc', 'token']);
		expect(reads).toBe(3);
		expect(result).toMatchObject({
			rollbackEligible: true,
			previousVersion: PREVIOUS,
			previousIntegrity,
		});
	});

	test('durable intent recovers the exact publication after every post-write registry read is unavailable', async () => {
		const bytes = packageArchive(VERSION, NEW_SOURCE);
		const archive = path.join(directory, 'verified-recovery.tgz');
		writeFileSync(archive, bytes);
		const exactIntegrity = sha512(bytes);
		const previousIntegrity = INTEGRITY;
		let published = false;
		let unavailable = true;
		let publishCalls = 0;
		let unavailableReads = 0;
		const intentPath = path.join(directory, 'publication-intent.json');
		const checkpoint = {
			async read() {
				return existsSync(intentPath)
					? JSON.parse(readFileSync(intentPath, 'utf8'))
					: null;
			},
			async write(receipt: unknown) {
				writeFileSync(intentPath, JSON.stringify(receipt), { flag: 'wx' });
			},
		};
		const registry = {
			async readPackage() {
				if (published && unavailable) {
					unavailableReads += 1;
					const error = new Error('registry lookup timed out');
					error.name = 'TimeoutError';
					throw error;
				}
				return {
					name: NAME,
					versions: {
						[PREVIOUS]: {
							name: NAME,
							version: PREVIOUS,
							dist: { integrity: previousIntegrity },
						},
						...(published
							? {
									[VERSION]: {
										name: NAME,
										version: VERSION,
										dist: { integrity: exactIntegrity },
									},
								}
							: {}),
					},
					'dist-tags': { latest: published ? VERSION : PREVIOUS },
				};
			},
		};
		const artifact = {
			path: archive,
			name: NAME,
			version: VERSION,
			integrity: exactIntegrity,
			tag: 'latest',
		};
		const publish = async () => {
			publishCalls += 1;
			expect(await checkpoint.read()).toMatchObject({
				schemaVersion: 1,
				name: NAME,
				version: VERSION,
				tag: 'latest',
				integrity: exactIntegrity,
				previousVersion: PREVIOUS,
				previousIntegrity,
				rollbackEligible: true,
			});
			published = true;
		};

		await expect(
			publishVerifiedPackage({ artifact, registry, publish, checkpoint }),
		).rejects.toThrow('registry lookup timed out');
		expect(publishCalls).toBe(1);
		expect(unavailableReads).toBe(3);
		expect(await checkpoint.read()).not.toBeNull();

		unavailable = false;
		const recovered = await publishVerifiedPackage({
			artifact,
			registry,
			publish,
			checkpoint,
		});
		expect(publishCalls).toBe(1);
		expect(recovered).toMatchObject({
			rollbackEligible: true,
			previousVersion: PREVIOUS,
			previousIntegrity,
		});
	});

	test('refuses a candidate older than the selected stable version without publishing', async () => {
		const bytes = packageArchive(VERSION, NEW_SOURCE);
		const archive = path.join(directory, 'verified-older-candidate.tgz');
		writeFileSync(archive, bytes);
		const publishCalls: string[] = [];
		const registry = {
			async readPackage() {
				return {
					name: NAME,
					versions: {
						'3.0.0': {
							name: NAME,
							version: '3.0.0',
							dist: { integrity: INTEGRITY },
						},
					},
					'dist-tags': { latest: '3.0.0' },
				};
			},
		};
		await expect(
			publishVerifiedPackage({
				artifact: {
					path: archive,
					name: NAME,
					version: VERSION,
					integrity: sha512(bytes),
					tag: 'latest',
				},
				registry,
				publish: async (mode: string) => {
					publishCalls.push(mode);
				},
			}),
		).rejects.toThrow('older release');
		expect(publishCalls).toEqual([]);
	});

	test('an already-committed exact package produces a non-rollback receipt that restore preview refuses', async () => {
		const bytes = packageArchive(VERSION, NEW_SOURCE);
		const archive = path.join(directory, 'verified-existing.tgz');
		writeFileSync(archive, bytes);
		const exactIntegrity = sha512(bytes);
		const registry = {
			async readPackage() {
				return {
					name: NAME,
					versions: {
						[VERSION]: {
							name: NAME,
							version: VERSION,
							dist: { integrity: exactIntegrity },
						},
					},
					'dist-tags': { latest: VERSION },
				};
			},
		};
		let publishCalls = 0;
		const artifact = {
			path: archive,
			name: NAME,
			version: VERSION,
			integrity: exactIntegrity,
			tag: 'latest',
		};
		const result = await publishVerifiedPackage({
			artifact,
			registry,
			publish: async () => {
				publishCalls += 1;
			},
		});
		expect(result.rollbackEligible).toBe(false);
		expect(result.previousVersion).toBeNull();
		expect(publishCalls).toBe(0);
		await expect(
			previewRegistryRestore({ artifact, receipt: result, registry }),
		).rejects.toThrow(
			'Receipt does not establish a restorable previous selection',
		);
	});
});

describe('issue #3829 real restore-preview CLI', () => {
	test('prints only the exact previous-version dist-tag action', async () => {
		const result = await runRestore(receipt());
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			action: ['npm', 'dist-tag', 'add', NAME + '@' + PREVIOUS, 'latest'],
		});
		expect(result.stderr).toBe('');
	});

	test('refuses a tag that moved after publication', async () => {
		selectedVersion = '3.0.0';
		(packument.versions as Record<string, unknown>)['3.0.0'] = {
			name: NAME,
			version: '3.0.0',
			dist: { integrity: INTEGRITY },
		};
		const result = await runRestore(receipt());
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('registry tag moved');
		expect(result.stdout).toBe('');
	});

	test('refuses preview when the publication receipt has no rollback history', async () => {
		const result = await runRestore(
			receipt({
				rollbackEligible: false,
				previousVersion: null,
				previousIntegrity: null,
			}),
		);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain(
			'Receipt does not establish a restorable previous selection',
		);
		expect(result.stdout).toBe('');
	});
});
