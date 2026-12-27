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

// UUIDs, as in production: id resolution then copies the recommendation
// objects, so a record needs the resolved object and not the caller's.
const ENTRY_X = '3f1c2b7a-5d4e-4c8b-9a61-0e7d2f8b4c15';
const ENTRY_Y = '8a92d6e4-17b3-4f0c-b5d8-6c3e9a1f7b20';
const ENTRY_Z = 'c5e07a19-2f64-4d8a-8b3c-91d4a6f02e7b';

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

function seedSkill(slug: string, ...sourceIds: string[]): void {
	fs.mkdirSync(skillDir(slug), { recursive: true });
	fs.writeFileSync(
		path.join(skillDir(slug), 'SKILL.md'),
		`---\nname: ${slug}\nsource_knowledge_ids:\n${sourceIds.map((id) => `  - ${id}\n`).join('')}---\nBody\n`,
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
			knowledgeEntry(ENTRY_X, 'Lesson of the entry that stays live', {
				generated_skill_slug: 'skill-x',
			}),
			knowledgeEntry(ENTRY_Y, 'Lesson of the entry that is archived'),
		]);
		seedSkill('skill-x', ENTRY_X);
		// Control: its retirement shows that the background invalidation ran.
		seedSkill('skill-y', ENTRY_Y);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[
				rec('promote', ENTRY_X),
				rec('archive', ENTRY_X),
				rec('archive', ENTRY_Y),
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
		const entryX = readKnowledge(dir).find((e) => e.id === ENTRY_X);
		expect(entryX?.status).toBe('candidate');
		expect(entryX?.generated_skill_slug).toBe('skill-x');
		expect(await archivedRecordIds()).toEqual([ENTRY_Y]);
		expect(result).toEqual({ applied: 2, skipped: 1 });
	}, 30_000);

	test('an archive that lost does not mark a multi-source skill stale', async () => {
		seedKnowledge(dir, [
			knowledgeEntry(ENTRY_X, 'Lesson of the entry that stays live'),
			knowledgeEntry(ENTRY_Y, 'Lesson of the entry that is archived'),
			knowledgeEntry(ENTRY_Z, 'Lesson of the second source of the skill'),
		]);
		seedSkill('skill-xz', ENTRY_X, ENTRY_Z);
		// Control: its retirement shows that the background invalidation ran.
		seedSkill('skill-y', ENTRY_Y);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[
				rec('promote', ENTRY_X),
				rec('archive', ENTRY_X),
				rec('archive', ENTRY_Y),
			],
			knowledgeConfig,
		);
		await waitFor(
			() => staleBatchNames('skill-y'),
			10_000,
			'skill-y invalidation',
		);

		expect(fs.existsSync(path.join(skillDir('skill-xz'), 'stale.marker'))).toBe(
			false,
		);
		expect(
			fs.existsSync(path.join(skillDir('skill-xz'), 'retired.marker')),
		).toBe(false);
		expect(await archivedRecordIds()).toEqual([ENTRY_Y]);
		expect(result).toEqual({ applied: 2, skipped: 1 });
	}, 30_000);

	test('two archive recommendations for one entry give one record', async () => {
		seedKnowledge(dir, [knowledgeEntry(ENTRY_X, 'Lesson to archive')]);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', ENTRY_X, 'first'), rec('archive', ENTRY_X, 'second')],
			knowledgeConfig,
		);

		const reasons: string[] = [];
		for (const event of await readKnowledgeEvents(dir)) {
			if (event.type === 'archived') reasons.push(event.reason ?? '');
		}
		expect(reasons).toEqual(['first']);
		expect(await archivedRecordIds()).toEqual([ENTRY_X]);
		expect(result).toEqual({ applied: 1, skipped: 1 });
	});

	test('a single archive gives its record', async () => {
		seedKnowledge(dir, [knowledgeEntry(ENTRY_X, 'Lesson to archive')]);

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', ENTRY_X)],
			knowledgeConfig,
		);

		expect(await archivedRecordIds()).toEqual([ENTRY_X]);
		expect(readKnowledge(dir)[0]?.status).toBe('archived');
		expect(result).toEqual({ applied: 1, skipped: 0 });
	});

	test('counts both recommendations when the first one hits revision drift', async () => {
		const entry = knowledgeEntry(ENTRY_X, 'Lesson that drifts', {
			revision: 2,
		});
		seedKnowledge(dir, [entry]);
		// The authorization snapshot is one revision behind the locked read.
		_internals.readKnowledge = (async () => [
			{ ...entry, revision: 1 },
		]) as typeof _internals.readKnowledge;

		const result = await applyCuratorKnowledgeUpdates(
			dir,
			[rec('archive', ENTRY_X), rec('promote', ENTRY_X)],
			knowledgeConfig,
		);

		expect(result).toEqual({ applied: 0, skipped: 2 });
		expect(await archivedRecordIds()).toEqual([]);
		expect(readKnowledge(dir)[0]?.status).toBe('candidate');
	});
});
