import { test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { getProjectDb } from '../../../../src/db/project-db';
import { cliChildEnv } from '../../../helpers/cli-child-env';
import { fileTempRoot } from '../../../helpers/file-temp-root';

test('leaves temp folders for the run to remove', () => {
	const root = fileTempRoot('temp-cleanup-');
	// An open database is what kept these folders on Windows.
	getProjectDb(root);
	// A write that nothing awaits, as learning-health.json is.
	setTimeout(() => mkdirSync(`${root}/late`, { recursive: true }), 50);
	console.log(`DIRS=${JSON.stringify([cliChildEnv().HOME, root])}`);
});
