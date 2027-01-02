import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	readAuthenticatedRecord,
	writeAuthenticatedRecord,
	writeAuthenticatedRecordSync,
} from '../../../src/evidence/authenticated-file.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

// #4240 R5/R6: the authenticated-file boundary keeps its key, heads, and locks
// in the user-scoped hive app-data dir (outside the project), serializes
// concurrent writers per binding, and fails closed when the hive resolves
// inside the project root. The recovery-mutex / ticket takeover interleaving
// (R24–R33) lives in authenticated-file-lock-interleaving.test.ts.

const REL = '.swarm/evidence/records/x.json';
const cleanups: Array<() => void> = [];

function project(): string {
	const { dir, cleanup } = createSafeTestDir('auth-boundary-');
	cleanups.push(cleanup);
	return dir;
}

function bindingFor(root: string) {
	return evidenceRecordBinding(root, {
		phase: '1',
		recordFamily: 'test-record',
		relativePath: REL,
	});
}

/** Depth-first search for the first entry named `name` under `root`. */
function findEntry(root: string, name: string): string | null {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const ent of entries) {
		const p = path.join(root, ent.name);
		if (ent.name === name) return p;
		if (ent.isDirectory()) {
			const found = findEntry(p, name);
			if (found) return found;
		}
	}
	return null;
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

describe('#4240 R6 — hive-scoped authenticated heads', () => {
	test('a written record round-trips and its head lives outside the project', () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const dir = project();
		const binding = bindingFor(dir);

		writeAuthenticatedRecordSync(binding, REL, Buffer.from('hello'));
		expect(readAuthenticatedRecord(binding, REL)?.toString()).toBe('hello');

		// The member is inside the project; the head is not.
		expect(fs.existsSync(path.join(dir, ...REL.split('/')))).toBe(true);
		expect(
			fs.existsSync(path.join(dir, '.swarm', 'stage-b-evidence-heads')),
		).toBe(false);
		const headDir = findEntry(env.configDir, 'stage-b-evidence-heads');
		expect(headDir).not.toBeNull();
		expect(
			fs.readdirSync(headDir!).filter((f) => f.endsWith('.json')).length,
		).toBeGreaterThan(0);
	});

	test('a hive that resolves inside the project root fails closed', () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const dir = project();
		// Point every platform hive root at a path inside the project.
		process.env.LOCALAPPDATA = path.join(dir, 'hive-local');
		process.env.XDG_DATA_HOME = path.join(dir, 'hive-xdg');
		process.env.HOME = dir;
		const binding = bindingFor(dir);
		expect(() =>
			writeAuthenticatedRecordSync(binding, REL, Buffer.from('x')),
		).toThrow('AUTHENTICATED_FILE_KEY_UNSAFE_PATH');
	});
});

describe('#4240 R5 — per-binding write lock', () => {
	test('concurrent writers to one binding serialize and release the lock', async () => {
		const env = createIsolatedTestEnv();
		cleanups.push(env.cleanup);
		const dir = project();
		const binding = bindingFor(dir);

		await Promise.all([
			writeAuthenticatedRecord(binding, REL, Buffer.from('a')),
			writeAuthenticatedRecord(binding, REL, Buffer.from('b')),
		]);

		// Both commits landed; the record is readable and authenticated.
		expect(readAuthenticatedRecord(binding, REL)).not.toBeNull();
		// The lock artifact is released: no .lock remains under the hive.
		const lockDir = findEntry(env.configDir, 'stage-b-evidence-locks');
		if (lockDir) {
			expect(
				fs.readdirSync(lockDir).filter((f) => f.endsWith('.lock')),
			).toHaveLength(0);
		}
	});
});
