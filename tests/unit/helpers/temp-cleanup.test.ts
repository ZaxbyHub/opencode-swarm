import { expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs } from '../../helpers/temp-cleanup';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

test('a finished bun test run leaves no helper temp folders', () => {
	const run = spawnSync(
		process.execPath,
		['test', './tests/unit/helpers/fixtures/temp-cleanup.fixture.ts'],
		{
			cwd: REPO_ROOT,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 60_000,
		},
	);

	expect(run.status).toBe(0);
	const dirs = JSON.parse(
		/DIRS=(.*)/.exec(run.stdout)?.[1] ?? '[]',
	) as string[];
	expect(dirs).toHaveLength(2);
	expect(dirs.filter((dir) => fs.existsSync(dir))).toEqual([]);
}, 90_000);

function warningsFrom(run: () => void): string[] {
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		run();
		return warn.mock.calls.map((call) => String(call[0]));
	} finally {
		warn.mockRestore();
	}
}

test('a folder that cannot be removed is named in a warning', () => {
	const warnings = warningsFrom(() =>
		removeTempDirs(['held', 'free'], (dir) => {
			if (dir === 'held') throw new Error('EBUSY');
		}),
	);

	expect(warnings).toEqual([
		'temp-cleanup: could not remove held: Error: EBUSY',
	]);
});

test('a removal that reports success but leaves the folder is named', () => {
	const dir = canonicalMkdtemp('temp-cleanup-left-');
	const rm = spyOn(fs, 'rmSync').mockImplementation(() => {});
	let warnings: string[];
	try {
		warnings = warningsFrom(() => removeTempDirs([dir]));
	} finally {
		rm.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	}

	expect(warnings).toHaveLength(1);
	expect(warnings[0]).toContain(dir);
});

test('the single attempt also names a folder that stays', () => {
	const dir = canonicalMkdtemp('temp-cleanup-once-');
	const rm = spyOn(fs, 'rmSync').mockImplementation(() => {});
	let warnings: string[];
	try {
		warnings = warningsFrom(() =>
			removeTempDirs([...'abcde', dir], () => {
				throw new Error('EBUSY');
			}),
		);
	} finally {
		rm.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	}

	expect(warnings).toHaveLength(6);
	expect(warnings[5]).toContain(`still present after removal: ${dir}`);
});

test('after five failures the other folders get one attempt', () => {
	const retried: string[] = [];
	const once: string[] = [];
	const held = (seen: string[]) => (dir: string) => {
		seen.push(dir);
		throw new Error('EBUSY');
	};

	warningsFrom(() => removeTempDirs([...'abcdefg'], held(retried), held(once)));

	expect(retried).toEqual([...'abcde']);
	expect(once).toEqual(['f', 'g']);
});

test('a mocked existsSync does not turn a removal into a warning', () => {
	const retried = canonicalMkdtemp('temp-cleanup-mocked-');
	const once = canonicalMkdtemp('temp-cleanup-mocked-');
	const exists = spyOn(fs, 'existsSync').mockReturnValue(true);
	let warnings: string[];
	try {
		// Five failures first, so `once` takes the single-attempt path.
		warnings = warningsFrom(() => {
			removeTempDirs([retried]);
			removeTempDirs([...'abcde', once], () => {
				throw new Error('EBUSY');
			});
		});
	} finally {
		exists.mockRestore();
	}

	expect(warnings).toHaveLength(5);
	expect([retried, once].filter((dir) => fs.existsSync(dir))).toEqual([]);
});

test('a folder that is back after its removal is named', () => {
	const first = canonicalMkdtemp('temp-cleanup-back-');
	const second = canonicalMkdtemp('temp-cleanup-back-');
	let warnings: string[];
	try {
		warnings = warningsFrom(() =>
			removeTempDirs([first, second], (dir) => {
				fs.rmSync(dir, { recursive: true, force: true });
				if (dir === second) fs.mkdirSync(first);
			}),
		);
	} finally {
		fs.rmSync(first, { recursive: true, force: true });
	}

	expect(warnings).toEqual([
		`temp-cleanup: folder is back after removal: ${first}`,
	]);
});

test('a slow database checkpoint does not time out the preload hook', () => {
	const dir = canonicalMkdtemp('temp-cleanup-busy-');
	try {
		const run = spawnSync(
			process.execPath,
			['test', './tests/unit/helpers/fixtures/temp-cleanup-busy.fixture.ts'],
			{
				cwd: REPO_ROOT,
				env: { ...process.env, BUSY_PROJECT_DIR: dir },
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 60_000,
			},
		);

		expect(run.stderr).not.toContain('timed out');
		expect(run.status).toBe(0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}, 90_000);
