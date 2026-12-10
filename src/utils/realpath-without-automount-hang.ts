import * as fs from 'node:fs';
import * as path from 'node:path';

const MAX_INPUT_BYTES = 16_384;
const MAX_RESULT_BYTES = 32_768;
const MAX_PENDING_COMPONENTS = 512;
const MAX_VISITED_COMPONENTS = 4096;
const MAX_SYMLINK_EXPANSIONS = 40;

interface PosixFilesystem {
	lstatSync(path: string): Pick<fs.Stats, 'isSymbolicLink' | 'isDirectory'>;
	readlinkSync(path: string): string;
}

const filesystem: PosixFilesystem = {
	lstatSync: (candidate) => fs.lstatSync(candidate),
	readlinkSync: (candidate) => fs.readlinkSync(candidate),
};

/**
 * Resolve POSIX pathnames without invoking realpath on an automount root.
 * Windows uses the existing native resolver to preserve junction semantics.
 */
export function realpathWithoutAutomountHang(
	input: string,
	allowMissing = false,
): string {
	if (process.platform === 'win32') return fs.realpathSync.native(input);
	try {
		return _internals.resolvePosixPath(input, allowMissing, filesystem);
	} catch (error) {
		if (!allowMissing && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
			throw error;
		}
		throw pathError('SWARM_PATH_UNSAFE', input);
	}
}

/**
 * Split only after enforcing both the byte and component limits. The stack is
 * reversed so consuming and expanding components use pop/push rather than
 * repeatedly shifting the remaining entries.
 */
function boundedComponents(value: string, available: number): string[] {
	if (Buffer.byteLength(value, 'utf8') > MAX_INPUT_BYTES || available < 1) {
		throw pathError('ELOOP', value);
	}
	let count = 1;
	for (const character of value) {
		if (character === '/' && ++count > available) {
			throw pathError('ELOOP', value);
		}
	}
	return value.split('/').reverse();
}

function resolvePosixPath(
	input: string,
	allowMissing: boolean,
	source: PosixFilesystem,
): string {
	if (input.length === 0) throw pathError('ENOENT', input);
	if (Buffer.byteLength(input, 'utf8') > MAX_INPUT_BYTES) {
		throw pathError('ELOOP', input);
	}

	const absolute = input.startsWith('/')
		? input
		: `${path.resolve('.')}/${input}`;
	const pending: Array<string | { requireDirectory: boolean }> =
		boundedComponents(absolute, MAX_PENDING_COMPONENTS);
	const resolved: string[] = [];
	let resolvedBytes = 1;
	let expansions = 0;
	let pendingLinks = 0;
	let visited = 0;
	let lastWasDirectory = true;

	while (pending.length > 0) {
		if (++visited > MAX_VISITED_COMPONENTS) throw pathError('ELOOP', input);
		const component = pending.pop();
		if (component !== undefined && typeof component !== 'string') {
			pendingLinks -= 1;
			if (component.requireDirectory && !lastWasDirectory) {
				throw pathError('ENOTDIR', input);
			}
			continue;
		}
		if (component === undefined || component === '') continue;
		// Check before consuming '.' and '..': file/. is ENOTDIR.
		if (!lastWasDirectory) throw pathError('ENOTDIR', input);
		if (component === '.') continue;
		if (component === '..') {
			const removed = resolved.pop();
			if (removed !== undefined) {
				resolvedBytes -= Buffer.byteLength(removed, 'utf8');
				if (resolved.length > 0) resolvedBytes -= 1;
			}
			continue;
		}
		const componentBytes = Buffer.byteLength(component, 'utf8');
		const candidateBytes =
			resolvedBytes + (resolved.length > 0 ? 1 : 0) + componentBytes;
		if (candidateBytes > MAX_RESULT_BYTES) throw pathError('ELOOP', input);
		const candidate = `/${[...resolved, component].join('/')}`;
		let entry: ReturnType<PosixFilesystem['lstatSync']>;
		try {
			entry = source.lstatSync(candidate);
		} catch (error) {
			const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT';
			if (allowMissing && missing && pendingLinks === 0) {
				// Do not normalize a missing component followed by '..': doing
				// so could skip an unexamined link or a missing directory.
				if (pending.some((part) => part === '..')) {
					throw pathError('ELOOP', candidate);
				}
				const suffix = pending
					.slice()
					.reverse()
					.filter(
						(part): part is string =>
							typeof part === 'string' && part !== '' && part !== '.',
					);
				const suffixBytes = suffix.reduce(
					(total, part) => total + 1 + Buffer.byteLength(part, 'utf8'),
					0,
				);
				if (candidateBytes + suffixBytes > MAX_RESULT_BYTES) {
					throw pathError('ELOOP', input);
				}
				return path.posix.join(candidate, ...suffix);
			}
			if (missing && pendingLinks > 0) throw pathError('ELOOP', candidate);
			throw error;
		}
		if (entry.isSymbolicLink()) {
			if (++expansions > MAX_SYMLINK_EXPANSIONS)
				throw pathError('ELOOP', input);
			const target = source.readlinkSync(candidate);
			if (target.length === 0) throw pathError('ELOOP', candidate);
			// One extra stack slot holds the end-of-link marker. Check limits
			// before allocating the split array or adding any entries.
			const components = boundedComponents(
				target,
				MAX_PENDING_COMPONENTS - pending.length - 1,
			);
			if (target.startsWith('/')) {
				resolved.length = 0;
				resolvedBytes = 1;
			}
			pendingLinks += 1;
			pending.push({ requireDirectory: target.endsWith('/') }, ...components);
			lastWasDirectory = true;
			continue;
		}
		resolved.push(component);
		resolvedBytes = candidateBytes;
		lastWasDirectory = entry.isDirectory();
	}
	if (input.endsWith('/') && !lastWasDirectory) {
		throw pathError('ENOTDIR', input);
	}
	return `/${resolved.join('/')}`;
}

function pathError(code: string, input: string): NodeJS.ErrnoException {
	const error = new Error(code) as NodeJS.ErrnoException;
	void input;
	error.code = code;
	return error;
}

/** Test the POSIX algorithm with a platform-independent fake filesystem. */
export const _internals = { resolvePosixPath };
