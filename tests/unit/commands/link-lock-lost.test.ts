/**
 * A link or unlink that stops because its lock was lost has not changed the link
 * state. The text for the user must say that, and that the command can run again.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleLinkCommand } from '../../../src/commands/link';
import {
	handleMemoryLinkCommand,
	handleMemoryUnlinkCommand,
} from '../../../src/commands/memory-link';
import { handleUnlinkCommand } from '../../../src/commands/unlink';
import {
	invalidateKnowledgeStoreDirCache,
	readLinkPointer,
} from '../../../src/hooks/knowledge-link';
import { readMemoryLinkPointer } from '../../../src/memory/memory-link';
import { clearPool } from '../../../src/memory/provider-pool';
import { redirectHiveHome } from '../../helpers/hive-home';
import { withLosableLocks } from '../../helpers/losable-locks';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const NAME = 'lost-lock-cohort';

let root: string;
let project: string;
let restoreHome: () => void;
let consoleWarn: ReturnType<typeof spyOn>;

beforeEach(() => {
	root = canonicalMkdtemp('link-lock-lost-');
	project = path.join(root, 'project');
	fs.mkdirSync(path.join(project, '.opencode'), { recursive: true });
	fs.writeFileSync(
		path.join(project, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({ memory: { enabled: true, link: { enabled: true } } }),
	);
	restoreHome = redirectHiveHome(path.join(root, 'home'));
	invalidateKnowledgeStoreDirCache();
	consoleWarn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	consoleWarn.mockRestore();
	clearPool();
	invalidateKnowledgeStoreDirCache();
	restoreHome();
	removeTreeWithRetry(root);
});

const commands = [
	{
		kind: 'knowledge',
		link: () => handleLinkCommand(project, [NAME]),
		unlink: () => handleUnlinkCommand(project, []),
		linkId: () => readLinkPointer(project)?.linkId,
	},
	{
		kind: 'memory',
		link: () => handleMemoryLinkCommand(project, [NAME]),
		unlink: () => handleMemoryUnlinkCommand(project, []),
		linkId: () => readMemoryLinkPointer(project)?.linkId,
	},
];

test.each(commands)('$kind: a stopped link and unlink say what to do', async ({
	link,
	unlink,
	linkId,
}) => {
	const HINT = 'The link state is unchanged. Run the command again.';
	const withLostLock = async (run: () => Promise<string>): Promise<string> => {
		let text = '';
		await withLosableLocks(async () => {
			text = await run();
		});
		return text;
	};

	expect(await withLostLock(link)).toEndWith(HINT);
	expect(linkId()).toBeUndefined();
	expect(await link()).toContain('Linked');
	expect(linkId()).toBe(NAME);

	expect(await withLostLock(unlink)).toEndWith(HINT);
	expect(linkId()).toBe(NAME);
	expect(await unlink()).toContain('Unlinked');
	expect(linkId()).toBeUndefined();
}, 30_000);
