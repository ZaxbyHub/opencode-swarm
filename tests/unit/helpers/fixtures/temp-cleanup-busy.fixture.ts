/**
 * Run by temp-cleanup.test.ts in a child `bun test` at the default timeout. An
 * open read transaction makes the preload's WAL checkpoint wait out
 * `busy_timeout`.
 */
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { getProjectDb, projectDbPath } from '../../../../src/db/project-db';

let reader: Database | undefined;

test('leaves a read transaction open on a project database', () => {
	const dir = process.env.BUSY_PROJECT_DIR as string;
	const db = getProjectDb(dir);
	db.run('CREATE TABLE busy_probe (v INTEGER)');
	reader = new Database(projectDbPath(dir));
	reader.run('BEGIN');
	expect(reader.query('SELECT * FROM busy_probe').all()).toEqual([]);
	db.run('INSERT INTO busy_probe VALUES (1)');
});
