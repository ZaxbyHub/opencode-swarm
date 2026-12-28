import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import {
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from '../../../src/hooks/knowledge-injector.js';
import {
	invalidateKnowledgeStoreDirCache,
	resolveLinkDir,
	writeLinkPointer,
} from '../../../src/hooks/knowledge-link.js';
import {
	appendKnowledge,
	resolveSwarmKnowledgePath,
} from '../../../src/hooks/knowledge-store.js';
import type {
	MessageWithParts,
	SwarmKnowledgeEntry,
} from '../../../src/hooks/knowledge-types.js';
// (#1849) Identity is recovered from swarmState.activeAgent (primary) or the
// last user message's info.agent (fallback) — never from a role:'system'
// message. The fixture sets swarmState.activeAgent and stamps a consistent
// sessionID on every message.
import { swarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const SESSION_ID = 'linked-injection-session';

function makeEntry(
	overrides: Partial<SwarmKnowledgeEntry>,
): SwarmKnowledgeEntry {
	return {
		id: 'linked-inject-lesson',
		tier: 'swarm',
		lesson: 'linked worktrees must read sibling lessons before closing work',
		category: 'process',
		tags: ['linked-store'],
		scope: 'global',
		confidence: 0.95,
		status: 'established',
		confirmed_by: [],
		retrieval_outcomes: {
			applied_count: 0,
			succeeded_after_count: 0,
			failed_after_count: 0,
		},
		schema_version: 2,
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		project_name: 'linked-project',
		triggers: ['linked worktrees'],
		applies_to_agents: ['architect'],
		required_actions: ['read sibling lessons before closing work'],
		directive_priority: 'high',
		...overrides,
	};
}

describe('knowledge injector linked-store regression', () => {
	let dataEnvKey: 'HOME' | 'LOCALAPPDATA' | 'XDG_DATA_HOME';
	let previousDataEnv: string | undefined;
	let dataCleanup: () => void;

	beforeEach(() => {
		invalidateKnowledgeStoreDirCache();
		const data = createSafeTestDir('knowledge-injector-link-data-');
		dataCleanup = data.cleanup;
		dataEnvKey =
			process.platform === 'win32'
				? 'LOCALAPPDATA'
				: process.platform === 'darwin'
					? 'HOME'
					: 'XDG_DATA_HOME';
		previousDataEnv = process.env[dataEnvKey];
		process.env[dataEnvKey] = data.dir;
	});

	afterEach(() => {
		if (previousDataEnv === undefined) delete process.env[dataEnvKey];
		else process.env[dataEnvKey] = previousDataEnv;
		invalidateKnowledgeStoreDirCache();
		swarmState.activeAgent.delete(SESSION_ID);
		dataCleanup?.();
	});

	test('injects a lesson written by a sibling worktree linked to the same store', async () => {
		const a = createSafeTestDir('knowledge-injector-link-a-');
		const b = createSafeTestDir('knowledge-injector-link-b-');
		try {
			for (const dir of [a.dir, b.dir]) {
				fs.mkdirSync(path.join(dir, '.git'));
				await writeLinkPointer(dir, {
					version: 1,
					linkId: 'team-lessons',
					createdAt: '2026-01-01T00:00:00.000Z',
					source: 'manual',
				});
			}

			expect(path.dirname(resolveSwarmKnowledgePath(a.dir))).toBe(
				resolveLinkDir('team-lessons'),
			);
			expect(resolveSwarmKnowledgePath(a.dir)).toBe(
				resolveSwarmKnowledgePath(b.dir),
			);

			await appendKnowledge(
				resolveSwarmKnowledgePath(a.dir),
				makeEntry({
					id: 'sibling-linked-lesson',
					lesson:
						'linked worktrees must read sibling lessons before closing work',
				}),
			);

			const output: { messages: MessageWithParts[] } = {
				messages: [
					{
						info: {
							role: 'system',
							agent: 'architect',
							sessionID: SESSION_ID,
						},
						parts: [{ type: 'text', text: 'system prompt' }],
					},
					{
						info: { role: 'user', sessionID: SESSION_ID },
						parts: [
							{
								type: 'text',
								text: 'Please finish the linked worktrees regression safely.',
							},
						],
					},
				],
			};

			// (#1849) Map the session to the architect so identity resolves.
			swarmState.activeAgent.set(SESSION_ID, 'architect');

			const hook = createKnowledgeInjectorHook(
				b.dir,
				KnowledgeConfigSchema.parse({}),
			);
			await hook({}, output);

			const injectedText = output.messages
				.flatMap((message) => message.parts ?? [])
				.map((part) => part.text ?? '')
				.join('\n');
			expect(injectedText).toContain(
				'linked worktrees must read sibling lessons before closing work',
			);
			expect(fs.existsSync(path.join(b.dir, '.swarm', 'knowledge.jsonl'))).toBe(
				false,
			);
			expect(
				fs.existsSync(
					path.join(b.dir, '.swarm', 'knowledge-receipts-v2.jsonl'),
				),
			).toBe(true);
			expect(
				fs.existsSync(
					path.join(a.dir, '.swarm', 'knowledge-receipts-v2.jsonl'),
				),
			).toBe(false);
		} finally {
			await drainKnowledgeInjectionWrites(b.dir);
			a.cleanup();
			b.cleanup();
		}
	});
});
