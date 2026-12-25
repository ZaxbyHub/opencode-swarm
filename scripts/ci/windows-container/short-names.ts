import { realpathSync } from 'node:fs';
import { mkdtemp, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shortPathOf } from '../../../tests/helpers/win-short-path';
import type { parseBunIdentities } from './bun-identities';

// Exact decoded JUnit names; partition by current file inventory, not fixed shard numbers.
export const requiredShortNames = [
	{
		file: 'tests/unit/cli/install-config-dir-short-names.test.ts',
		title: [
			'regression: 8.3 short-name aliases compared unequal to their long form',
			'a leftover linked to the short alias of the live prompts dir is not reported (isSameExistingPath)',
		],
	},
	{
		file: 'tests/unit/cli/install-config-dir-short-names.test.ts',
		title: [
			'regression: 8.3 short-name aliases compared unequal to their long form',
			'an override that is the short alias of the plugin dir reports nothing (isSameConfigDir + isSameExistingPath)',
		],
	},
	{
		file: 'tests/unit/cli/install-config-dir-short-names.test.ts',
		title: [
			'regression: 8.3 short-name aliases compared unequal to their long form',
			'the short alias of ~/.opencode is the home tree, not a project dir (isSameConfigDir)',
		],
	},
	{
		file: 'tests/unit/cli/uninstall-config-dir-split.test.ts',
		title: [
			'CLI uninstall --clean — host vs plugin config directories',
			'regression: refuses a prompts directory holding an 8.3 short-name override (P29-15)',
		],
	},
	{
		file: 'tests/unit/cli/uninstall-linked-leftover.test.ts',
		title: [
			'CLI uninstall --clean — linked live and leftover prompts',
			'pairs a junction when the host root uses a short path',
		],
	},
];

type Rows = ReturnType<typeof parseBunIdentities>;
export function assertShortNamePasses(
	inventory: string[],
	selected: string[],
	rows: Rows,
): void {
	for (const { file, title } of requiredShortNames) {
		if (!inventory.includes(file))
			throw new Error(`Missing short-name inventory: ${file}`);
		if (!selected.includes(file)) continue;
		const matches = rows.filter(
			(row) =>
				row.file === file &&
				JSON.stringify(row.title) === JSON.stringify(title),
		);
		if (
			matches.length !== 1 ||
			matches[0].occurrence !== 1 ||
			matches[0].status !== 'pass'
		) {
			throw new Error(
				`Expected exactly one ordinary pass: ${file}: ${title.join(' > ')}`,
			);
		}
	}
}

export async function probeShortNames(): Promise<void> {
	const root = 'C:\\swtmp';
	if (
		process.platform !== 'win32' ||
		[process.env.TEMP, process.env.TMP, tmpdir()].some(
			(p) => p?.toLowerCase() !== root.toLowerCase(),
		)
	)
		throw new Error('Expected Windows unit temp bind');
	const dir = await mkdtemp(path.join(root, 'swarm-long-directory-probe-'));
	const link = `${dir}-junction`;
	try {
		const short = await shortPathOf(dir);
		const leaf = path.basename(short);
		const native = (p: string) => realpathSync.native(p).toLowerCase();
		if (
			path.dirname(short).toLowerCase() !== root.toLowerCase() ||
			leaf.toLowerCase() === path.basename(dir).toLowerCase() ||
			!/^[^\\. ]{1,8}$/.test(leaf) ||
			native(short) !== native(dir)
		)
			throw new Error('Bind did not project a genuine short directory name');
		await symlink(short, link, 'junction');
		try {
			if (native(link) !== native(dir))
				throw new Error('Short-name junction target mismatch');
		} finally {
			await rmdir(link);
		}
	} finally {
		await rmdir(dir);
	}
	console.log('Windows unit bind verified: native 8.3 leaf and junction');
}
