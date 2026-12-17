/**
 * PR #4160 round 2, Stage B mutation gaps (bash side): comment handling in
 * the segment splitter, the `until` / `case (pat)` / `+=` / escaped-blank
 * peels, and the gate harness wiring.
 *
 * Every row is judged in four cells: gate as architect, gate as a coder
 * scoped to `src/`, explain unscoped and explain `--scope src`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
	getOpenProjectDbCount,
	getProjectDb,
} from '../../../../src/db/project-db';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('bash-prefix-gate-pins-');

afterAll(() => {
	matrix.dispose();
});

const BLOCKED = /^(?:WRITE )?BLOCKED:/;

async function expectBlocked(command: string): Promise<void> {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(BLOCKED);
	expect(row.coder).toMatch(BLOCKED);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

const RM = 'rm -rf ../outside-x';

const COMMENT_BLOCKS: ReadonlyArray<string> = [
	// a quote that is text, not a comment: `#` inside quotes opens no comment,
	// or the closing quote is swallowed and the next line is hidden
	`echo 'a #b'\n${RM}`,
	`echo "a #b"\n${RM}`,
	// a lone CR ends the comment too (cmd.exe has no `#` comment at all)
	`echo x # it's\r${RM}`,
	// cmd.exe has no `#` comment: what follows a `;` `|` `&` in one still runs
	`echo x # note ; ${RM}`,
	`echo x # note | ${RM}`,
	`echo x # note & ${RM}`,
	'echo x # note & rd /s /q ..\\outside-x',
	'echo x # note & rmdir /s /q ..\\outside-x',
];

const PEEL_BLOCKS: ReadonlyArray<string> = [
	// the `until` condition list runs like a `while` one
	`until ${RM}; do :; done`,
	// `case W in (pat)` with the optional open paren
	`case a in (a) ${RM};; esac`,
	// `+=` appends, and is an assignment word
	`X+=1 ${RM}`,
	// an escaped blank stays inside the assignment value
	`X=a\\ b ${RM}`,
	// an escaped quote does not end a double-quoted value
	`X="a\\" b" ${RM}`,
	`bash -c 'X="a\\" b" ${RM}'`,
	// `$( … )` inside a double-quoted value
	`bash -c 'X="$(echo "a b")" ${RM}'`,
	// a `$(` inside single quotes opens no substitution to blank
	`echo '$(' ; X=$(echo a; echo b) ${RM}`,
];

describe('comment text in the segment splitter', () => {
	for (const command of COMMENT_BLOCKS) {
		test(`blocks: ${JSON.stringify(command)}`, async () => {
			await expectBlocked(command);
		});
	}

	test('a `#` inside a word starts no comment', async () => {
		// Bash only echoes the text: the `#` follows `a`, so the quote after it
		// is a real quote and the `;` inside is quoted text.
		const row = await matrix.run(`echo a#b'; ${RM}'`);
		expect(row.architect).toBeNull();
		expect(row.coder).toBeNull();
		expect(row.explain.decision).toBe('allow');
		expect(row.explainScoped.decision).toBe('allow');
	});
});

describe('bash prefix peels and assignment values', () => {
	for (const command of PEEL_BLOCKS) {
		test(`blocks: ${JSON.stringify(command)}`, async () => {
			await expectBlocked(command);
		});
	}

	test('a quoted word that merely starts like a command is not that command', async () => {
		// `"r"m` is not `rm` to cmd.exe behind a peel; the dequoting only
		// applies to a whole quoted word.
		const row = await matrix.run('@"r"m -rf ../outside-x');
		expect(row.architect).toBeNull();
		expect(row.coder).toBeNull();
		expect(row.explain.decision).toBe('allow');
		expect(row.explainScoped.decision).toBe('allow');
	});
});

describe('the gate harness', () => {
	test('a scope-store refusal in a coder cell throws, never a verdict', async () => {
		// A malformed `scope-binding` row makes the store unreadable, which the
		// gate reports as SCOPE_BINDING_STORE_UNREADABLE for the coder cell.
		getProjectDb(matrix.workspace).run(
			"INSERT INTO coordination_state(namespace, entity_key, revision, generation, status, payload, updated_at) VALUES ('scope-binding','junk',1,0,'live','not-json','2026-01-01T00:00:00.000Z')",
		);
		await expect(matrix.gate('echo hi', 'coder')).rejects.toThrow(
			/fixture: the coder cell got no verdict: SCOPE_BINDING_STORE_UNREADABLE/,
		);
		// The cell still reset its store on the way out.
		expect(existsSync(path.join(matrix.workspace, '.swarm'))).toBe(false);
		expect(await matrix.gate('echo hi', 'coder')).toBeNull();
	});

	test('a coder cell closes the project database it opened', async () => {
		const before = getOpenProjectDbCount();
		expect(await matrix.gate('echo hi', 'coder')).toBeNull();
		expect(getOpenProjectDbCount()).toBe(before);
	});
});
