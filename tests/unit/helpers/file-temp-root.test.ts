import { describe, expect, test } from 'bun:test';
import { mkdirSync, statSync } from 'node:fs';
import { fileTempRoot, unwritablePath } from '../../helpers/file-temp-root';
import { canonicalTmpDir } from '../../helpers/tmpdir';

const root = fileTempRoot('file-temp-root-');
const blocked = unwritablePath('file-temp-root-blocked-');

describe('file-temp-root', () => {
	test('returns a directory under the temp directory, not a drive root', () => {
		expect(statSync(root).isDirectory()).toBe(true);
		expect(root).toStartWith(canonicalTmpDir().replaceAll('\\', '/'));
	});

	test('unwritablePath cannot be created', () => {
		expect(() => mkdirSync(blocked, { recursive: true })).toThrow();
	});
});
