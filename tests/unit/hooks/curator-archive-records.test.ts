/**
 * Curator archive records follow the recommendation that was applied, not the
 * entry id. The transaction applies at most one recommendation per entry.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	applyCuratorKnowledgeUpdates,
} from '../../../src/hooks/curator.js';
import type { KnowledgeRecommendation } from '../../../src/hooks/curator-types.js';
import {
	readKnowledgeEvents,
	resolveKnowledgeEventsPath,
} from '../../../src/hooks/knowledge-events.js';
import { redirectHiveHome } from '../../helpers/hive-home.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import { waitFor } from '../../helpers/wait-for.js';
import {
	knowledgeConfig,
	knowledgeEntry,
	readKnowledge,
	seedKnowledge,
} from '../services/_recommendation-dedup-fixtures.js';

let dir: string;
let cleanup: () => void;
let restoreHive: () => void;
const realReadKnowledge = _internals.readKnowledge;

beforeEach(() => {
	({ dir, cleanup } = createSafeTestDir('curator-archive-records-'));
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	restoreHive = redirectHiveHome(path.join(dir, 'home'));
});

afterEach(() => {
	_internals.readKnowledge = realReadKnowledge;
	restoreHive();
	cleanup();
});

function rec(
	action: KnowledgeRecommendation['action'],
	entryId: string,
	reason = 'observed',
): KnowledgeRecommendation {
	return { action, entry_id: entryId, lesson: '', reason };
}

async function archivedRecordIds(): Promise<string[]> {
	const ids: string[] = [];
	for (const event of await readKnowledgeEvents(dir)) {
		if (event.type === 'archived') ids.push(event.entry_id);
	}
	return ids;
}

function skillDir(slug: string): string {
	return path.join(dir, '.opencode', 'skills', 'generated', slug);
}

function seedSkill(slug: string, sourceId: string): void {
	fs.mkdirSync(skillDir(slug), { recursive: true });
	fs.writeFileSync(
		path.join(skillDir(slug), 'SKILL.md'),
		`---\nname: ${slug}\nsource_knowledge_ids:\n  - ${sourceId}\n---\nBody\n`,
		'utf-8',
	);
}

function staleBatchNames(slug: string): boolean {
	const file = resolveKnowledgeEventsPath(dir);
	if (!fs.existsSync(file)) return false;
	return fs
		.readFileSync(file, 'utf-8')
		.split('\n')
		.some((line) => line.includes('skill-stale-batch') && line.includes(slug));
}

describe('applyCuratorKnowledgeUpdates archive records', () => {
	test('an archive that lost to a promote leaves no record and no skill change', async () => {
		seedKnowledge(dir, [
			knowledgeEntry('entry-x', 'Lesson of the entry that stays live', {
				generated_skill_slug: 'skill-x',
			}),
			knowledgeEntry('entry-y', 'Lesson of the entry that is archived'),
		]);
		seedSkill('skill-x', 'entry-x');
		// Control: its retirement shows that the background invalidation ran.
		seedSkill('skill-y', 'entry-y');

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[
				rec('promote', 'entry-x'),
				rec('archive', 'entry-x'),
				rec('archive', 'entry-y'),
			],
			knowledgeConfig,
		);
		await waitFor(
			() => staleBatchNames('skill-y'),
			10_000,
			'skill-y invalidation',
		);

		expect(
			fs.existsSync(path.join(skillDir('skill-y'), 'retired.marker')),
		).toBe(true);
		expect(
			fs.existsSync(path.join(skillDir('skill-x'), 'retired.marker')),
		).toBe(false);
		expect(fs.existsSync(path.join(skillDir('skill-x'), 'stale.marker'))).toBe(
			false,
		);
		const entryX = readKnowledge(dir).find((e) => e.id === 'entry-x');
		expect(entryX?.status).toBe('candidate');
		expect(entryX?.generated_skill_slug).toBe('skill-x');
		expect(await archivedRecordIds()).toEqual(['entry-y']);
		expect(result).toEqual({ applied: 2, skipped: 1 });
	});

	test('two archive recommendations for one entry give one record', async () => {
		seedKnowledge(dir, [knowledgeEntry('entry-x', 'Lesson to archive')]);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', 'entry-x', 'first'), rec('archive', 'entry-x', 'second')],
			knowledgeConfig,
		);

		expect(await archivedRecordIds()).toEqual(['entry-x']);
		expect(result).toEqual({ applied: 1, skipped: 1 });
	});

	test('a single archive gives its record', async () => {
		seedKnowledge(dir, [knowledgeEntry('entry-x', 'Lesson to archive')]);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', 'entry-x')],
			knowledgeConfig,
		);

		expect(await archivedRecordIds()).toEqual(['entry-x']);
		expect(readKnowledge(dir)[0]?.status).toBe('archived');
		expect(result).toEqual({ applied: 1, skipped: 0 });
	});

	test('counts both recommendations when the first one hits revision drift', async () => {
		const entry = knowledgeEntry('entry-x', 'Lesson that drifts', {
			revision: 2,
		});
		seedKnowledge(dir, [entry]);
		// The authorization snapshot is one revision behind the locked read.
		_internals.readKnowledge = (async () => [
			{ ...entry, revision: 1 },
		]) as typeof _internals.readKnowledge;

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', 'entry-x'), rec('promote', 'entry-x')],
			knowledgeConfig,
		);

		expect(result).toEqual({ applied: 0, skipped: 2 });
		expect(await archivedRecordIds()).toEqual([]);
		expect(readKnowledge(dir)[0]?.status).toBe('candidate');
	});
});
