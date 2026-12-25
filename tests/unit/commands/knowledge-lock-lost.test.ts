/**
 * If the lock is lost after the last write, the work is complete although the
 * command fails. The answer must not send the user to check the entry ID.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	handleKnowledgeListCommand,
	handleKnowledgeQuarantineCommand,
	handleKnowledgeRestoreCommand,
} from '../../../src/commands/knowledge';
import { redirectHiveHome } from '../../helpers/hive-home';
import { losingAfterWrite } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const ENTRY = {
	id: '11111111-1111-4111-8111-111111111111',
	tier: 'swarm',
	lesson: 'Run the database migration smoke test before every merge.',
	category: 'process',
	tags: [],
	scope: 'global',
	confidence: 0.5,
	status: 'candidate',
	confirmed_by: [],
	retrieval_outcomes: {},
	schema_version: 2,
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z',
};
const PREFIX = ENTRY.id.slice(0, 12);

let root: string;
let restoreHome: () => void;
let consoleWarn: ReturnType<typeof spyOn>;

beforeEach(() => {
	root = canonicalMkdtemp('knowledge-lock-lost-');
	fs.mkdirSync(path.join(root, '.swarm'));
	restoreHome = redirectHiveHome(path.join(root, 'home'));
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	consoleWarn.mockRestore();
	restoreHome();
	removeTreeWithRetry(root);
});

const seed = (name: string, row: object): void =>
	fs.writeFileSync(path.join(root, '.swarm', name), `${JSON.stringify(row)}\n`);

/** Loses the lock after the last of `writes` atomic writes. */
async function losingAtTheEnd(
	writes: number,
	command: () => Promise<string>,
): Promise<string> {
	let answer = '';
	const made = await losingAfterWrite(writes, async () => {
		answer = await command();
	});
	expect(made).toBe(writes);
	expect(answer).toContain('lock');
	expect(answer).toContain('may already be complete');
	expect(answer).not.toContain('Check the entry ID');
	expect(answer).not.toContain(root);
	return answer;
}

test('quarantine says how to check the result', async () => {
	seed('knowledge.jsonl', ENTRY);
	expect(await handleKnowledgeListCommand(root, [])).toContain(PREFIX);

	const answer = await losingAtTheEnd(1, () =>
		handleKnowledgeQuarantineCommand(root, [ENTRY.id]),
	);
	expect(answer).toContain('`/swarm knowledge`');
	expect(await handleKnowledgeListCommand(root, [])).not.toContain(PREFIX);
});

test.each([
	['a quarantined', 'knowledge-quarantined.jsonl', 'quarantined', 2],
	['an archived', 'knowledge.jsonl', 'archived', 1],
] as const)('restore of %s entry says how to check the result', async (_name, file, status, writes) => {
	seed(file, { ...ENTRY, status, original_status: 'candidate' });
	const restore = () => handleKnowledgeRestoreCommand(root, [ENTRY.id]);

	const answer = await losingAtTheEnd(writes, restore);
	expect(answer).toContain(`\`/swarm knowledge restore ${ENTRY.id}\``);

	const store = path.join(root, '.swarm', 'knowledge.jsonl');
	const restored = fs.readFileSync(store, 'utf-8');
	expect(await restore()).toContain(
		"neither archived nor quarantined (status: 'candidate')",
	);
	expect(fs.readFileSync(store, 'utf-8')).toBe(restored);
});
