import { test } from 'bun:test';
import { getProjectDb } from '../../../../src/db/project-db';
import { cliChildEnv } from '../../../helpers/cli-child-env';
import { fileTempRoot } from '../../../helpers/file-temp-root';

test('leaves temp folders for the run to remove', () => {
	const root = fileTempRoot('temp-cleanup-');
	// An open database is what kept these folders on Windows.
	getProjectDb(root);
	console.log(`DIRS=${JSON.stringify([cliChildEnv().HOME, root])}`);
});
