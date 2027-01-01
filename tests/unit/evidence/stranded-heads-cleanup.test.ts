import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	evidenceRecordBinding,
	removeStrandedAuthenticatedHeads,
	writeAuthenticatedRecordSync,
} from '../../../src/evidence/authenticated-file';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const RELATIVE_PATH = '.swarm/evidence/stranded-head-test.json';
let directory = '';
let cleanupProject = (): void => {};
let cleanupEnv = (): void => {};

beforeEach(() => {
	({ cleanup: cleanupEnv } = createIsolatedTestEnv());
	({ dir: directory, cleanup: cleanupProject } =
		createSafeTestDir('stranded-head-'));
});

afterEach(() => {
	cleanupProject();
	cleanupEnv();
});

function writeHead(recordFamily = 'test-record'): string {
	const binding = evidenceRecordBinding(directory, {
		phase: '1',
		recordFamily,
		relativePath: RELATIVE_PATH,
	});
	writeAuthenticatedRecordSync(binding, RELATIVE_PATH, Buffer.from('record'));
	const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
	const headFile = fs
		.readdirSync(headDir)
		.map((name) => path.join(headDir, name))
		.find((file) => {
			if (!file.endsWith('.json')) return false;
			const head = JSON.parse(fs.readFileSync(file, 'utf8')) as {
				binding?: { projectRoot?: string; recordFamily?: string };
			};
			return (
				head.binding?.projectRoot === fs.realpathSync(directory) &&
				head.binding.recordFamily === recordFamily &&
				head.binding.relativePath === RELATIVE_PATH
			);
		});
	if (!headFile) throw new Error('authenticated head not found');
	return headFile;
}

describe('removeStrandedAuthenticatedHeads (FC-2)', () => {
	test('removes the head when its workspace member is gone', () => {
		const headFile = writeHead();
		fs.unlinkSync(path.join(directory, ...RELATIVE_PATH.split('/')));

		expect(removeStrandedAuthenticatedHeads(directory)).toBe(1);
		expect(fs.existsSync(headFile)).toBe(false);
	});

	test('keeps the head when its workspace member survives', () => {
		const headFile = writeHead();

		expect(removeStrandedAuthenticatedHeads(directory)).toBe(0);
		expect(fs.existsSync(headFile)).toBe(true);
	});

	test('keeps heads for headless background settlements', () => {
		const headFile = writeHead('background-coder-settlement');
		fs.unlinkSync(path.join(directory, ...RELATIVE_PATH.split('/')));

		expect(removeStrandedAuthenticatedHeads(directory)).toBe(0);
		expect(fs.existsSync(headFile)).toBe(true);
	});
});
