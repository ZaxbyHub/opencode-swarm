import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const PACKAGE_NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;
const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

export function validReleaseVersion(version) {
	return typeof version === 'string' && version.length <= 64 && RELEASE_VERSION.test(version);
}

export function validPackageIntegrity(integrity) {
	return typeof integrity === 'string' && SHA512_INTEGRITY.test(integrity);
}

export function assertPackageIdentity({ name, version, tag, integrity }) {
	if (
		typeof name !== 'string' || !PACKAGE_NAME.test(name) ||
		!validReleaseVersion(version) || tag !== 'latest' ||
		!validPackageIntegrity(integrity)
	) {
		throw new Error('Invalid release package identity');
	}
}

export async function packageIntegrity(archive) {
	if (typeof archive !== 'string' || !path.isAbsolute(archive) || !archive.endsWith('.tgz')) {
		throw new Error('The verified archive must be an absolute .tgz path');
	}
	const info = await lstat(archive);
	if (!info.isFile() || info.size === 0 || info.size > MAX_ARCHIVE_BYTES) {
		throw new Error('The verified archive is not a bounded regular file');
	}
	const hash = createHash('sha512');
	let bytes = 0;
	for await (const chunk of createReadStream(archive)) {
		bytes += chunk.length;
		if (bytes > MAX_ARCHIVE_BYTES) throw new Error('The verified archive exceeded its size limit');
		hash.update(chunk);
	}
	if (bytes !== info.size) throw new Error('The verified archive changed size while being read');
	return 'sha512-' + hash.digest('base64');
}

export async function verifyPackageArchive(artifact) {
	assertPackageIdentity(artifact);
	if (await packageIntegrity(artifact.path) !== artifact.integrity) {
		throw new Error('The archive no longer matches the verified package digest');
	}
}
