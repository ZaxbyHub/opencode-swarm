/**
 * Integration regression: the ≥0.8 hard confidence pre-filter is removed
 * (Change 5 / Task 6.1).
 *
 * Before: the architect injector dropped every entry with confidence < 0.8, so
 * a fresh, in-scope, low-confidence directive could never surface (the
 * cold-start killer). After: confidence participates only via the hybrid score,
 * so a 0.55-confidence in-scope entry now appears in the injected block.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals as healthInternals } from '../../src/health/learning-health.js';
import {
	_internals,
	createKnowledgeInjectorHook,
	drainKnowledgeInjectionWrites,
} from '../../src/hooks/knowledge-injector.js';
import type {
	KnowledgeConfig,
	MessageWithParts,
} from '../../src/hooks/knowledge-types.js';
// (#1849) Identity is recovered from swarmState.activeAgent (primary) or the
// last user message's info.agent (fallback) — never from a role:'system'
// message. Fixtures set swarmState.activeAgent and stamp a consistent
// sessionID on every message.
import { swarmState } from '../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../helpers/tmpdir';

const SESSION_ID = 'cf-session';

// The hook starts these writes without awaiting them. Teardown must, or they
// still write into the project directory while it is removed.
const realWrites = {
	recordKnowledgeShown: _internals.recordKnowledgeShown,
	recordLessonsShown: _internals.recordLessonsShown,
	confirmEntriesPhase: _internals.confirmEntriesPhase,
};
// The hook's model-limit lookup also starts a learning-health write.
const realWriteArtifact = healthInternals.writeArtifact;
const pendingWrites: Promise<unknown>[] = [];

function tracked<A extends unknown[], R>(
	write: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
	return (...args) => {
		const result = write(...args);
		pendingWrites.push(result);
		return result;
	};
}

const PLAN = JSON.stringify({
	schema_version: '1.0.0',
	swarm: 'cf-test',
	title: 'Confidence Filter Test',
	current_phase: 1,
	phases: [{ id: 1, name: 'Phase 1', status: 'in_progress', tasks: [] }],
});

function entry(id: string, lesson: string, confidence: number): string {
	return JSON.stringify({
		id,
		tier: 'swarm',
		lesson,
		category: 'process',
		tags: ['test'],
		scope: 'global',
		confidence,
		status: 'established',
		confirmed_by: [
			{
				phase_number: 1,
				confirmed_at: '2024-01-01T00:00:00.000Z',
				project_name: 'test',
			},
		],
		retrieval_outcomes: {
			applied_count: 0,
			succeeded_after_count: 0,
			failed_after_count: 0,
		},
		schema_version: 1,
		created_at: '2024-01-01T00:00:00.000Z',
		updated_at: '2024-01-01T00:00:00.000Z',
		project_name: 'test',
	});
}

const CONFIG: KnowledgeConfig = {
	enabled: true,
	swarm_max_entries: 100,
	hive_max_entries: 200,
	auto_promote_days: 90,
	max_inject_count: 5,
	inject_char_budget: 2000,
	max_lesson_display_chars: 120,
	dedup_threshold: 0.6,
	scope_filter: ['global'],
	hive_enabled: false,
	rejected_max_entries: 20,
	validation_enabled: true,
	evergreen_confidence: 0.9,
	evergreen_utility: 0.8,
	low_utility_threshold: 0.3,
	min_retrievals_for_utility: 3,
	schema_version: 1,
	same_project_weight: 1.0,
	cross_project_weight: 0.5,
	min_encounter_score: 0.1,
	initial_encounter_score: 1.0,
	encounter_increment: 0.1,
	max_encounter_score: 10.0,
	default_max_phases: 10,
	todo_max_phases: 3,
	sweep_enabled: true,
};

function createTempProjectDir(): string {
	return canonicalMkdtemp('cf-filter-');
}

function architectMessages(): MessageWithParts[] {
	return [
		{
			info: { role: 'system', agent: 'architect', sessionID: SESSION_ID },
			parts: [{ type: 'text', text: 'System prompt for architect' }],
		},
		{
			info: { role: 'user', sessionID: SESSION_ID },
			parts: [{ type: 'text', text: 'do the work' }],
		},
	];
}

function injectedText(messages: MessageWithParts[]): string {
	return messages
		.flatMap((m) => m.parts ?? [])
		.map((p) => p.text ?? '')
		.join('\n');
}

describe('confidence filter removed (Task 6.1)', () => {
	let dir: string;

	beforeEach(() => {
		dir = createTempProjectDir();
		fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
		fs.writeFileSync(path.join(dir, '.swarm', 'plan.json'), PLAN);
		// (#1849) Map the session to the architect so identity resolves.
		swarmState.activeAgent.set(SESSION_ID, 'architect');
		_internals.recordKnowledgeShown = tracked(realWrites.recordKnowledgeShown);
		_internals.recordLessonsShown = tracked(realWrites.recordLessonsShown);
		_internals.confirmEntriesPhase = tracked(realWrites.confirmEntriesPhase);
		healthInternals.writeArtifact = tracked(realWriteArtifact);
	});

	afterEach(async () => {
		// The hook does not await its bookkeeping writes; they use this folder.
		await drainKnowledgeInjectionWrites(dir);
		await Promise.allSettled(pendingWrites.splice(0));
		Object.assign(_internals, realWrites);
		healthInternals.writeArtifact = realWriteArtifact;
		swarmState.activeAgent.delete(SESSION_ID);
		removeTreeWithRetry(dir);
	});

	it('surfaces a 0.55-confidence in-scope entry that the old filter would have dropped', async () => {
		fs.writeFileSync(
			path.join(dir, '.swarm', 'knowledge.jsonl'),
			entry(
				'low-1',
				'Prefer dependency injection over module mocks for seams',
				0.55,
			),
		);
		const hook = createKnowledgeInjectorHook(dir, CONFIG);
		const output = { messages: architectMessages() };
		await hook({} as Record<string, never>, output);

		const text = injectedText(output.messages);
		expect(text).toContain('dependency injection over module mocks');
	});

	it('still surfaces high-confidence entries alongside low-confidence ones', async () => {
		fs.writeFileSync(
			path.join(dir, '.swarm', 'knowledge.jsonl'),
			[
				entry(
					'low-1',
					'Low confidence but in-scope lesson about retries',
					0.55,
				),
				entry(
					'high-1',
					'High confidence lesson about idempotent handlers',
					0.95,
				),
			].join('\n'),
		);
		const hook = createKnowledgeInjectorHook(dir, CONFIG);
		const output = { messages: architectMessages() };
		await hook({} as Record<string, never>, output);

		const text = injectedText(output.messages);
		expect(text).toContain('idempotent handlers');
		expect(text).toContain('in-scope lesson about retries');
	});
});
