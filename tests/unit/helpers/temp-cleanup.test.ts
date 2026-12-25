import { expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs } from '../../helpers/temp-cleanup';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

test('a finished bun test run leaves no helper temp folders', () => {
	const run = spawnSync(
		process.execPath,
		['test', './tests/unit/helpers/fixtures/temp-cleanup.fixture.ts'],
		{ cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
	);

	expect(run.status).toBe(0);
	const dirs = JSON.parse(
		/DIRS=(.*)/.exec(run.stdout)?.[1] ?? '[]',
	) as string[];
	expect(dirs).toHaveLength(2);
	expect(dirs.filter((dir) => existsSync(dir))).toEqual([]);
}, 90_000);

test('a folder that cannot be removed is named in a warning', () => {
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		removeTempDirs(['held', 'free'], (dir) => {
			if (dir === 'held') throw new Error('EBUSY');
		});

		expect(warn.mock.calls).toEqual([
			['temp-cleanup: could not remove held: Error: EBUSY'],
		]);
	} finally {
		warn.mockRestore();
	}
});
