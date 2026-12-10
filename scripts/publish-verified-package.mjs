#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { lstat, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { npmInvocation } from './package-smoke.mjs';
import { assertPackageIdentity, validPackageIntegrity, validReleaseVersion, verifyPackageArchive } from './verified-package-artifact.mjs';

const NPM_REGISTRY = 'https://registry.npmjs.org/';
const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 16 * 1024;
const REGISTRY_TIMEOUT_MS = 8000;
const PUBLISH_TIMEOUT_MS = 90_000;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

class RegistryUnavailable extends Error {}

function record(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createRegistryReader(registryUrl) {
	const url = new URL(registryUrl);
	const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port;
	if ((url.href !== NPM_REGISTRY && !loopback) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
		throw new Error('Unexpected npm registry URL');
	}
	return {
		async readPackage(name) {
			const response = await fetch(new URL(encodeURIComponent(name), url), {
				headers: {
					accept: 'application/vnd.npm.install-v1+json',
					'cache-control': 'no-cache, no-store',
					pragma: 'no-cache',
				},
				redirect: 'error',
				cache: 'no-store',
				signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				if (response.status === 404) return null;
				const Failure = RETRYABLE_STATUS.has(response.status) ? RegistryUnavailable : Error;
				throw new Failure('Indeterminate npm registry response: HTTP ' + response.status);
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder('utf-8', { fatal: true });
			let bytes = 0;
			let raw = '';
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					bytes += value.byteLength;
					if (bytes > MAX_REGISTRY_BYTES) throw new Error('Registry metadata exceeded its byte limit');
					raw += decoder.decode(value, { stream: true });
				}
				return JSON.parse(raw + decoder.decode());
			} finally {
				await reader.cancel();
			}
		},
	};
}

function packageVersionIntegrity(versions, name, version) {
	if (!Object.hasOwn(versions, version)) return null;
	const entry = versions[version];
	if (entry?.name !== name || entry?.version !== version || !validPackageIntegrity(entry.dist?.integrity)) {
		throw new Error('Registry version metadata does not establish an exact package identity');
	}
	return entry.dist.integrity;
}

async function readSelection(registry, { name, version, tag }) {
	const info = await registry.readPackage(name);
	if (info === null) return { selectedVersion: null, selectedIntegrity: null, candidateIntegrity: null, versions: {} };
	const versions = info?.versions;
	const tags = info?.['dist-tags'];
	if (info?.name !== name || !record(versions) || !record(tags)) {
		throw new Error('Registry metadata does not establish the requested package');
	}
	const selectedVersion = Object.hasOwn(tags, tag) ? tags[tag] : null;
	if (selectedVersion !== null && !validReleaseVersion(selectedVersion)) {
		throw new Error('Registry tag does not select a stable package version');
	}
	const selectedIntegrity = selectedVersion === null ? null : packageVersionIntegrity(versions, name, selectedVersion);
	if (selectedVersion !== null && selectedIntegrity === null) {
		throw new Error('Registry returned an unresolved tag selection');
	}
	return { selectedVersion, selectedIntegrity, candidateIntegrity: packageVersionIntegrity(versions, name, version), versions };
}

function exactPublication(selection, artifact) {
	if (selection.candidateIntegrity === null) return false;
	if (selection.candidateIntegrity !== artifact.integrity || selection.selectedVersion !== artifact.version) {
		throw new Error('Published package digest or exact tag differs from the verified package');
	}
	return true;
}

function publicationReceipt(artifact, previous) {
	return {
		schemaVersion: 1,
		name: artifact.name,
		version: artifact.version,
		tag: artifact.tag,
		integrity: artifact.integrity,
		previousVersion: previous?.selectedVersion ?? null,
		previousIntegrity: previous?.selectedIntegrity ?? null,
		rollbackEligible: previous !== null,
	};
}

async function attemptPublication(publish, mode, artifact) {
	await verifyPackageArchive(artifact);
	try {
		await publish(mode, artifact);
		return null;
	} catch (error) {
		return error instanceof Error ? error : new Error('npm publication failed');
	}
}

async function observePublication(registry, artifact, settleAbsent = false) {
	for (let attempt = 0; ; attempt++) {
		let selection;
		try {
			selection = await readSelection(registry, artifact);
		} catch (error) {
			const transient = error instanceof RegistryUnavailable || error instanceof TypeError || error?.name === 'TimeoutError';
			if (!transient || attempt >= 2) throw error;
			await delay(500);
			continue;
		}
		if (!settleAbsent || selection.candidateIntegrity !== null || attempt >= 2) return selection;
		await delay(500);
	}
}

function olderThan(candidate, selected) {
	if (selected === null) return false;
	const parts = candidate.split('.').map(BigInt);
	const current = selected.split('.').map(BigInt);
	const difference = parts.findIndex((value, index) => value !== current[index]);
	return difference !== -1 && parts[difference] < current[difference];
}

export async function publishVerifiedPackage({ artifact, registry, publish, checkpoint }) {
	await verifyPackageArchive(artifact);
	const saved = await checkpoint?.read();
	if (saved != null) assertRestoreReceipt(artifact, saved);
	const previous = await readSelection(registry, artifact);
	if (exactPublication(previous, artifact)) return saved ?? publicationReceipt(artifact, null);
	if (saved != null) throw new Error('An earlier publication intent has no exact registry result yet');
	if (olderThan(artifact.version, previous.selectedVersion)) {
		throw new Error('Refusing to replace the latest selection with an older release');
	}
	const receipt = publicationReceipt(artifact, previous);
	await checkpoint?.write(receipt);

	const firstError = await attemptPublication(publish, 'oidc', artifact);
	// Acknowledged writes get bounded read-only settling and never a retry write.
	const afterOidc = await observePublication(registry, artifact, firstError === null);
	if (exactPublication(afterOidc, artifact)) return receipt;
	if (!firstError) throw new Error('OIDC publish reported success without an exact registry match');
	if (afterOidc.selectedVersion !== previous.selectedVersion || afterOidc.selectedIntegrity !== previous.selectedIntegrity) {
		throw new Error('The registry tag changed while publishing');
	}

	const secondError = await attemptPublication(publish, 'token', artifact);
	// A token failure can be a rejected duplicate after a stale read following OIDC.
	const settled = await observePublication(registry, artifact, true);
	if (exactPublication(settled, artifact)) return receipt;
	throw new Error('Publication did not settle to the verified package and exact tag', { cause: secondError ?? firstError });
}

function assertRestoreReceipt(artifact, receipt) {
	if (
		receipt?.schemaVersion !== 1 || receipt.rollbackEligible !== true ||
		receipt.name !== artifact.name || receipt.version !== artifact.version ||
		receipt.tag !== artifact.tag || receipt.integrity !== artifact.integrity ||
		(receipt.previousVersion === null
			? receipt.previousIntegrity !== null
			: !validReleaseVersion(receipt.previousVersion) || receipt.previousVersion === receipt.version ||
				!validPackageIntegrity(receipt.previousIntegrity))
	) throw new Error('Receipt does not establish a restorable previous selection');
}

export async function previewRegistryRestore({ artifact, receipt, registry }) {
	assertPackageIdentity(artifact);
	assertRestoreReceipt(artifact, receipt);

	const live = await readSelection(registry, artifact);
	if (live.candidateIntegrity !== artifact.integrity) throw new Error('Published version no longer matches the receipt');
	if (live.selectedVersion === receipt.previousVersion && live.selectedIntegrity === receipt.previousIntegrity) return null;
	if (live.selectedVersion !== artifact.version) throw new Error('The registry tag moved after publication');
	if (receipt.previousVersion !== null &&
		packageVersionIntegrity(live.versions, artifact.name, receipt.previousVersion) !== receipt.previousIntegrity
	) throw new Error('The previous release no longer matches the receipt');

	return receipt.previousVersion === null
		? ['dist-tag', 'rm', artifact.name, artifact.tag]
		: ['dist-tag', 'add', artifact.name + '@' + receipt.previousVersion, artifact.tag];
}

async function readReceipt(file) {
	const info = await lstat(file);
	if (!info.isFile() || info.size > MAX_RECEIPT_BYTES) throw new Error('Invalid or oversized package receipt');
	const handle = await open(file, 'r');
	try {
		const bytes = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== info.size) throw new Error('Package receipt changed while being read');
		return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
	} finally {
		await handle.close();
	}
}

function publishToNpm(mode, artifact) {
	const env = { ...process.env };
	delete env.NODE_AUTH_TOKEN;
	delete env.NPM_TOKEN;
	if (mode === 'token') {
		if (!process.env.NPM_TOKEN) throw new Error('The existing npm fallback token is unavailable');
		env.NODE_AUTH_TOKEN = process.env.NPM_TOKEN;
		delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
		delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
	}
	const { command, args } = npmInvocation([
		'publish', artifact.path, '--access', 'public', '--tag', artifact.tag,
		'--registry', NPM_REGISTRY, '--ignore-scripts', '--fetch-retries=0',
		...(mode === 'oidc' ? ['--provenance'] : []),
	]);
	const result = spawnSync(command, args, {
		cwd: path.dirname(artifact.path),
		env,
		stdio: 'ignore',
		timeout: PUBLISH_TIMEOUT_MS,
		windowsHide: true,
	});
	if (result.error || result.status !== 0) throw new Error(mode + ' publication returned an error');
}

async function main(args) {
	if (args[0] === 'restore' && args[1] === '--receipt' && args.length === 3) {
		const receipt = await readReceipt(args[2]);
		const registry = createRegistryReader(process.env.SWARM_RESTORE_PREVIEW_REGISTRY ?? NPM_REGISTRY);
		const action = await previewRegistryRestore({ artifact: receipt, receipt, registry });
		console.log(JSON.stringify({ action: action === null ? null : ['npm', ...action] }));
		return;
	}
	if (args.length !== 1 || !path.isAbsolute(args[0])) throw new Error('Expected the absolute verified package directory');
	const artifactDir = args[0];
	const artifact = await readReceipt(path.join(artifactDir, 'artifact.json'));
	if (
		artifact?.schemaVersion !== 1 || artifact.name !== 'opencode-swarm' ||
		artifact.filename !== 'opencode-swarm-' + artifact.version + '.tgz' ||
		path.basename(artifact.filename) !== artifact.filename
	) throw new Error('Invalid package smoke receipt');
	artifact.path = path.join(artifactDir, artifact.filename);
	const intentPath = path.join(artifactDir, 'publication-intent.json');
	const resultPath = path.join(artifactDir, 'publication.json');
	const receipt = await publishVerifiedPackage({
		artifact,
		registry: createRegistryReader(NPM_REGISTRY),
		publish: publishToNpm,
		checkpoint: {
			async read() {
				try {
					return await readReceipt(intentPath);
				} catch (error) {
					if (error?.code !== 'ENOENT') throw error;
					return null;
				}
			},
			async write(intent) {
				await writeFile(intentPath, JSON.stringify(intent, null, 2) + '\n', { flag: 'wx' });
			},
		},
	});
	try {
		await writeFile(resultPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
	} catch (error) {
		if (error?.code !== 'EEXIST' || JSON.stringify(await readReceipt(resultPath)) !== JSON.stringify(receipt)) throw error;
	}
	console.log('Verified npm publication for ' + receipt.name + '@' + receipt.version + ' (' + receipt.tag + ')');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : 'Verified package operation failed');
		process.exitCode = 1;
	});
}
