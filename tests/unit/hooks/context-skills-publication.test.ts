import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	skillPropagationGateBefore,
} from '../../../src/hooks/skill-propagation-gate';
import {
	_internals as atomicInternals,
	atomicWriteSwarmFileSync,
} from '../../../src/utils/atomic-write';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const original = { ..._internals };
const originalRename = atomicInternals.renameSync;
const initial = '# Context\n\n## Notes\nKeep these notes.\n';
let directory: string;
let contextPath: string;

beforeEach(() => {
	directory = canonicalMkdtemp('skills-publication-');
	contextPath = path.join(directory, '.swarm', 'context.md');
	fs.mkdirSync(path.dirname(contextPath), { recursive: true });
	const skillPath = path.join(
		directory,
		'.claude',
		'skills',
		'publication-fixture',
		'SKILL.md',
	);
	fs.mkdirSync(path.dirname(skillPath), { recursive: true });
	fs.writeFileSync(
		skillPath,
		'---\nname: publication-fixture\ndescription: Publication fixture.\n---\n',
	);
	fs.writeFileSync(contextPath, initial);
});

afterEach(() => {
	Object.assign(_internals, original);
	atomicInternals.renameSync = originalRename;
	fs.rmSync(directory, { recursive: true, force: true });
});

function runGate() {
	return skillPropagationGateBefore(
		directory,
		{
			tool: 'Task',
			agent: 'architect',
			sessionID: 'skills-publication',
			args: { subagent_type: 'coder', prompt: 'SKILLS: none\nDo work.' },
		},
		{ enabled: true },
	);
}

function readContext(): string {
	return fs.readFileSync(contextPath, 'utf-8');
}

function expectNoStagingFiles(): void {
	expect(
		fs
			.readdirSync(path.dirname(contextPath))
			.filter((name) => name.endsWith('.tmp')),
	).toEqual([]);
}

describe('skills context publication — regression: lost updates (#4290, PC-1)', () => {
	test('re-renders through two conflicts before publishing on the third attempt', async () => {
		// The old overwrite discarded notes added after rendering; one retry also
		// loses the refresh when a second writer wins the next attempt.
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			attempts++;
			if (attempts <= 2) fs.appendFileSync(contextPath, `\nNote ${attempts}\n`);
			atomicWriteSwarmFileSync(target, content, options);
		};
		expect((await runGate()).blocked).toBe(false);
		expect(attempts).toBe(3);
		expect(readContext()).toContain('Note 1\n\nNote 2');
		expect(readContext()).toContain('publication-fixture');
		expect(readContext()).toContain('Keep these notes.');
		expectNoStagingFiles();
	});

	test('persistent contention stops after exactly two retries and keeps the latest bytes', async () => {
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			fs.appendFileSync(contextPath, `\nConcurrent ${++attempts}\n`);
			atomicWriteSwarmFileSync(target, content, options);
		};
		expect((await runGate()).blocked).toBe(false);
		expect(attempts).toBe(3);
		expect(readContext()).toBe(
			`${initial}\nConcurrent 1\n\nConcurrent 2\n\nConcurrent 3\n`,
		);
		expectNoStagingFiles();
	});

	test.each([
		'delete',
		'truncate',
	] as const)('refuses observed %s without republishing an empty baseline', async (change) => {
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			attempts++;
			if (change === 'delete') fs.unlinkSync(contextPath);
			else fs.writeFileSync(contextPath, '');
			atomicWriteSwarmFileSync(target, content, options);
		};
		expect((await runGate()).blocked).toBe(false);
		expect(attempts).toBe(1);
		if (change === 'delete') expect(fs.existsSync(contextPath)).toBe(false);
		else expect(readContext()).toBe('');
		expectNoStagingFiles();
	});

	test.each([
		'delete',
		'truncate',
	] as const)('does not forget a previous snapshot when the file is changed (%s) between retries', async (change) => {
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			attempts++;
			fs.appendFileSync(contextPath, '\nConcurrent note\n');
			try {
				atomicWriteSwarmFileSync(target, content, options);
			} finally {
				// The first attempt conflicted, before the next baseline.
				if (change === 'delete') fs.unlinkSync(contextPath);
				else fs.writeFileSync(contextPath, '');
			}
		};
		expect((await runGate()).blocked).toBe(false);
		expect(attempts).toBe(1);
		if (change === 'delete') expect(fs.existsSync(contextPath)).toBe(false);
		else expect(readContext()).toBe('');
		expectNoStagingFiles();
	});

	test('creates skills content when context is absent', async () => {
		fs.unlinkSync(contextPath);
		expect((await runGate()).blocked).toBe(false);
		expect(readContext()).toContain('publication-fixture');
		expectNoStagingFiles();
	});

	test('leaves an existing empty context alone', async () => {
		fs.writeFileSync(contextPath, '');
		expect((await runGate()).blocked).toBe(false);
		expect(readContext()).toBe('');
		expectNoStagingFiles();
	});

	test('preserves a save that started before the first snapshot', async () => {
		const saved = '# Context\n\n## Notes\n' + 'Saved editor text. '.repeat(30);
		let publications = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			publications++;
			atomicWriteSwarmFileSync(target, content, options);
		};
		const editor = fs.openSync(contextPath, 'w');
		try {
			expect((await runGate()).blocked).toBe(false);
			fs.writeFileSync(editor, saved, 'utf8');
		} finally {
			fs.closeSync(editor);
		}
		expect(readContext()).toBe(saved);
		expect(publications).toBe(0);
		expectNoStagingFiles();
	});

	test('does not replace an empty context created before publication', async () => {
		fs.unlinkSync(contextPath);
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			if (++attempts === 1) fs.writeFileSync(contextPath, '');
			atomicWriteSwarmFileSync(target, content, options);
		};
		expect((await runGate()).blocked).toBe(false);
		expect(readContext()).toBe('');
		expect(attempts).toBe(1);
		expectNoStagingFiles();
	});

	test('re-renders a concurrently created file instead of treating absence as unchanged', async () => {
		fs.unlinkSync(contextPath);
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			if (++attempts === 1) fs.writeFileSync(contextPath, initial);
			atomicWriteSwarmFileSync(target, content, options);
		};
		await runGate();
		expect(attempts).toBe(2);
		expect(readContext()).toContain('Keep these notes.');
		expect(readContext()).toContain('publication-fixture');
		expectNoStagingFiles();
	});

	test('detects changed bytes even when stat observations are identical', async () => {
		const stamp = fs.lstatSync(contextPath);
		_internals.lstatSync = ((target: fs.PathLike) =>
			String(target) === contextPath
				? stamp
				: original.lstatSync(target)) as typeof original.lstatSync;
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			if (++attempts === 1) {
				fs.writeFileSync(contextPath, initial.replace('Keep', 'Save'));
			}
			atomicWriteSwarmFileSync(target, content, options);
		};
		await runGate();
		expect(attempts).toBe(2);
		expect(readContext()).toContain('Save these notes.');
		expectNoStagingFiles();
	});

	test('detects replacement identity even when the bytes match', async () => {
		let attempts = 0;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			if (++attempts === 1) {
				const replacement = path.join(directory, 'replacement.md');
				fs.writeFileSync(replacement, initial);
				fs.renameSync(replacement, contextPath);
			}
			atomicWriteSwarmFileSync(target, content, options);
		};
		await runGate();
		expect(attempts).toBe(2);
		expect(readContext()).toContain('publication-fixture');
		expectNoStagingFiles();
	});

	test('revalidates again after a transient rename failure', async () => {
		let renames = 0;
		atomicInternals.renameSync = (from, to) => {
			if (to === contextPath && ++renames === 1) {
				fs.appendFileSync(contextPath, '\nWritten during rename retry\n');
				throw Object.assign(new Error('scanner lock'), { code: 'EBUSY' });
			}
			return originalRename(from, to);
		};
		await runGate();
		expect(renames).toBe(2);
		expect(readContext()).toContain('Written during rename retry');
		expect(readContext()).toContain('publication-fixture');
		expectNoStagingFiles();
	});
});

describe('skills context publication — regression: preserve unverifiable state (PC-1/2/6)', () => {
	test.each([
		'EACCES',
		'ELOOP',
	])('non-ENOENT stat failure %s never authorizes publication', async (code) => {
		let publications = 0;
		_internals.lstatSync = ((target: fs.PathLike) => {
			if (String(target) === contextPath) {
				throw Object.assign(new Error('unverifiable file'), { code });
			}
			return original.lstatSync(target);
		}) as typeof original.lstatSync;
		_internals.atomicWriteSwarmFileSync = () => {
			publications++;
		};
		expect((await runGate()).blocked).toBe(false);
		expect(publications).toBe(0);
		expect(readContext()).toBe(initial);
	});

	test.each([
		1, 2,
	])('unreadable context on read %s keeps existing bytes', async (failedRead) => {
		let reads = 0;
		_internals.readFileSync = ((
			...args: Parameters<typeof original.readFileSync>
		) => {
			if (String(args[0]) === contextPath && ++reads === failedRead) {
				throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
			}
			return original.readFileSync(...args);
		}) as typeof original.readFileSync;
		expect((await runGate()).blocked).toBe(false);
		expect(reads).toBe(failedRead);
		expect(readContext()).toBe(initial);
		expectNoStagingFiles();
	});

	test.skipIf(process.platform !== 'win32' && process.getuid?.() === 0)(
		'skips a read-only context before attempting publication',
		async () => {
			let publications = 0;
			_internals.atomicWriteSwarmFileSync = (target, content, options) => {
				publications++;
				atomicWriteSwarmFileSync(target, content, options);
			};
			fs.chmodSync(contextPath, 0o444);
			try {
				expect(fs.statSync(contextPath).mode & 0o222).toBe(0);
				expect((await runGate()).blocked).toBe(false);
				expect(publications).toBe(0);
				expect(readContext()).toBe(initial);
				expectNoStagingFiles();
			} finally {
				fs.chmodSync(contextPath, 0o644);
			}
		},
	);

	test('passes regular-file metadata to the publisher', async () => {
		const stamp = fs.statSync(contextPath);
		let checked = false;
		_internals.atomicWriteSwarmFileSync = (target, content, options) => {
			expect(options?.posixMetadata).toMatchObject({
				mode: stamp.mode,
				uid: stamp.uid,
				gid: stamp.gid,
			});
			checked = true;
			atomicWriteSwarmFileSync(target, content, options);
		};
		await runGate();
		expect(checked).toBe(true);
		expect(readContext()).toContain('publication-fixture');
	});

	test.skipIf(process.platform === 'win32')(
		'preserves POSIX mode, owner and group',
		async () => {
			fs.chmodSync(contextPath, 0o640);
			const before = fs.statSync(contextPath);
			await runGate();
			const after = fs.statSync(contextPath);
			expect(after.mode & 0o777).toBe(0o640);
			expect(after.uid).toBe(before.uid);
			expect(after.gid).toBe(before.gid);
			expect(readContext()).toContain('publication-fixture');
		},
	);

	test('failed ownership preservation leaves the context intact and the hook open', async () => {
		// Inject only the platform-dependent ownership refusal; successful real
		// publication and POSIX metadata application are covered above.
		let attempted = false;
		_internals.atomicWriteSwarmFileSync = (_target, _content, options) => {
			expect(options?.posixMetadata).toBeDefined();
			attempted = true;
			throw Object.assign(new Error('fchown denied for foreign owner'), {
				code: 'EPERM',
			});
		};
		expect((await runGate()).blocked).toBe(false);
		expect(attempted).toBe(true);
		expect(readContext()).toBe(initial);
		expectNoStagingFiles();
	});

	test.skipIf(process.platform === 'win32')(
		'does not write through a symlinked context target',
		async () => {
			const external = path.join(directory, 'external.md');
			fs.renameSync(contextPath, external);
			fs.symlinkSync(external, contextPath);
			expect((await runGate()).blocked).toBe(false);
			expect(fs.lstatSync(contextPath).isSymbolicLink()).toBe(true);
			expect(fs.readFileSync(external, 'utf-8')).toBe(initial);
			expectNoStagingFiles();
		},
	);

	test('does not write through a symlinked swarm root', async () => {
		const swarmRoot = path.dirname(contextPath);
		const external = path.join(directory, 'external-swarm');
		fs.renameSync(swarmRoot, external);
		fs.symlinkSync(
			external,
			swarmRoot,
			process.platform === 'win32' ? 'junction' : 'dir',
		);
		expect((await runGate()).blocked).toBe(false);
		expect(fs.lstatSync(swarmRoot).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(path.join(external, 'context.md'), 'utf-8')).toBe(
			initial,
		);
		expectNoStagingFiles();
	});
});
