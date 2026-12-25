/**
 * Verification tests for Task 3.1 — curator pipeline output improvements
 *
 * Key behaviors tested:
 * 1. curateAndStoreSwarm returns { stored: N, skipped: M, rejected: K } for various input scenarios
 * 2. Empty lessons array → returns { 0, 0, 0 }
 * 3. All lessons valid → stored increments
 * 4. Duplicate lessons → skipped increments
 * 5. Invalid lessons → rejected increments
 * 6. Advisory message in phase-complete.ts includes "Knowledge: N applied, M skipped" text
 *
 * MOCK CONVERSION NOTES:
 * These use mock.module() (not _internals) because knowledge-store,
 * knowledge-validator and knowledge-reader are consumed via direct named
 * imports, and _internals seams exist only where explicitly designed.
 * In CI, per-file isolation prevents leakage; for local batch runs use
 * `bun test --isolate` (Bun >=1.3.13). beforeEach mockClear()s call state.
 *
 * MOCK MODULES (remain as mock.module):
 * - src/hooks/knowledge-store.js: all functions. `dedupeCapped` (#1821) is a bare ESM-resolution stub: this factory does not spread the real module, and its only consumer (insightCandidateToEntry) is not exercised here, so the stub is never called. Real coverage: knowledge-store-dedupe-capped.test.ts.
 * - src/hooks/knowledge-validator.js: validateLesson, quarantineEntry
 * - src/hooks/knowledge-reader.js: updateRetrievalOutcome
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KnowledgeConfig } from '../../../src/hooks/knowledge-types';
import {
	ensureAgentSession,
	recordPhaseAgentDispatch,
	resetSwarmState,
} from '../../../src/state';
import { fileTempRoot } from '../../helpers/file-temp-root';

const TMP_PROJECT = fileTempRoot('knowledge-');
// =============================================================================
// Mock modules using bun:test native mock.module
// =============================================================================
// Mock knowledge-store module
const mockTransactKnowledge = mock(
	async <T>(
		_filePath: string,
		mutate: (entries: T[]) => T[] | null,
	): Promise<boolean> => {
		const entries = (await mockReadKnowledge(_filePath)) as T[];
		const result = mutate(entries);
		return result !== null;
	},
);
const mockAppendRejectedLesson = mock(async () => {});
const mockEnforceKnowledgeCap = mock(async () => {});
const mockFindNearDuplicate = mock(() => undefined);
const mockReadKnowledge = mock(async () => []);
const mockRewriteKnowledge = mock(async () => {});
const mockResolveSwarmKnowledgePath = mock(() => '/mock/knowledge.jsonl');
const mockResolveSwarmRejectedPath = mock(() => '/mock/rejected.jsonl');
const mockResolveHiveKnowledgePath = mock(() => '/mock/hive-knowledge.jsonl');
const mockReadRetractionRecords = mock(async () => [] as const);
const mockAppendRetractionRecord = mock(async () => {});
const mockComputeConfidence = mock(() => 0.6);
const mockInferTags = mock(() => [] as string[]);
const mockNormalize = mock((text: string) => text.toLowerCase().trim());

mock.module('../../../src/hooks/knowledge-store.js', () => ({
	resolveSwarmKnowledgePath: mockResolveSwarmKnowledgePath,
	resolveSwarmRejectedPath: mockResolveSwarmRejectedPath,
	resolveHiveKnowledgePath: mockResolveHiveKnowledgePath,
	readKnowledge: mockReadKnowledge,
	readRetractionRecords: mockReadRetractionRecords,
	appendRetractionRecord: mockAppendRetractionRecord,
	transactKnowledge: mockTransactKnowledge,
	appendRejectedLesson: mockAppendRejectedLesson,
	findNearDuplicate: mockFindNearDuplicate,
	rewriteKnowledge: mockRewriteKnowledge,
	computeConfidence: mockComputeConfidence,
	dedupeCapped: (v: unknown) => (Array.isArray(v) ? v : []), // #1821 ESM stub
	inferTags: mockInferTags,
	normalize: mockNormalize,
	transactFile: async () => false,
	enforceKnowledgeCap: mockEnforceKnowledgeCap,
	sweepAgedEntries: async () => {},
	sweepStaleTodos: async () => {},
	bumpKnowledgeConfidenceBatch: async () => {},
	// #2038: wholesale mock, so a new export must be listed or import throws.
	bumpKnowledgeConfidenceBatchResult: async () => ({
		applied: 0,
		failed: false,
	}),
	computeOutcomeSignal: () => 0,
}));
// Mock knowledge-validator module
const mockValidateLesson = mock(() => ({
	valid: true,
	layer: null,
	reason: null,
	severity: null,
}));
const mockQuarantineEntry = mock(async () => {});

// Mock knowledge-reader module
const mockUpdateRetrievalOutcome = mock(async () => {});

mock.module('../../../src/hooks/knowledge-validator.js', () => ({
	validateLesson: mockValidateLesson,
	quarantineEntry: mockQuarantineEntry,
	// Layer-5 stubs (Change 4): suite tests output counts of layers 1-3, not the
	// actionability gate (dedicated suites exist). Keep the gate open.
	validateActionability: () => ({ actionable: true }),
	validateActionableFields: () => ({ valid: true, errors: [] }),
	appendUnactionable: async () => {},
}));

mock.module('../../../src/hooks/knowledge-reader.js', () => ({
	updateRetrievalOutcome: mockUpdateRetrievalOutcome,
}));

// Import after mocks are set up
const { curateAndStoreSwarm } = await import(
	'../../../src/hooks/knowledge-curator.js'
);

// =============================================================================
// Test data and helpers
// =============================================================================

const defaultConfig: KnowledgeConfig = {
	enabled: true,
	swarm_max_entries: 100,
	hive_max_entries: 200,
	auto_promote_days: 90,
	max_inject_count: 5,
	dedup_threshold: 0.6,
	scope_filter: ['global'],
	hive_enabled: true,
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
};

// =============================================================================
// Tests: curateAndStoreSwarm return value
// =============================================================================

describe('curateAndStoreSwarm return value verification (Task 3.1)', () => {
	beforeEach(() => {
		// Reset all mock states
		mockTransactKnowledge.mockClear();
		mockAppendRejectedLesson.mockClear();
		mockFindNearDuplicate.mockClear();
		mockReadKnowledge.mockClear();
		mockRewriteKnowledge.mockClear();
		mockValidateLesson.mockClear();
		mockQuarantineEntry.mockClear();
		mockUpdateRetrievalOutcome.mockClear();

		// Set default mock return values
		mockResolveSwarmKnowledgePath.mockReturnValue(
			`${TMP_PROJECT}/.swarm/knowledge.jsonl`,
		);
		mockResolveSwarmRejectedPath.mockReturnValue(
			`${TMP_PROJECT}/.swarm/rejected.jsonl`,
		);
		mockReadKnowledge.mockResolvedValue([]);
		mockAppendRejectedLesson.mockResolvedValue(undefined);
		mockFindNearDuplicate.mockReturnValue(undefined);
		mockRewriteKnowledge.mockResolvedValue(undefined);
		mockComputeConfidence.mockReturnValue(0.6);
		mockInferTags.mockReturnValue([]);
		mockNormalize.mockImplementation((text: string) =>
			text.toLowerCase().trim(),
		);
		mockValidateLesson.mockReturnValue({
			valid: true,
			layer: null,
			reason: null,
			severity: null,
		});
		mockQuarantineEntry.mockResolvedValue(undefined);
	});

	// =========================================================================
	// Test 1: Empty lessons array → returns { 0, 0, 0 }
	// =========================================================================
	test('empty lessons array returns { stored: 0, skipped: 0, rejected: 0, quarantined: 0 }', async () => {
		const result = await curateAndStoreSwarm(
			[],
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		// Realigned (Change 4): the result gained a `quarantined` count.
		expect(result).toEqual({
			stored: 0,
			reinforced: 0,
			skipped: 0,
			rejected: 0,
			quarantined: 0,
		});
		expect(mockTransactKnowledge).not.toHaveBeenCalled();
		expect(mockAppendRejectedLesson).not.toHaveBeenCalled();
	});

	// =========================================================================
	// Test 2: All lessons valid → stored increments
	// =========================================================================
	test('all valid lessons returns correct stored count', async () => {
		const lessons = [
			'Lesson one about testing',
			'Lesson two about security',
			'Lesson three about process',
		];

		// All lessons pass validation
		mockValidateLesson.mockReturnValue({
			valid: true,
			layer: null,
			reason: null,
			severity: null,
		});

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(3);
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(0);
		expect(result.rejected).toBe(0);
		expect(mockTransactKnowledge).toHaveBeenCalledTimes(1);
	});

	// =========================================================================
	// Test 3: Duplicate lessons → skipped increments
	// =========================================================================
	test('duplicate lessons are skipped and count is correct', async () => {
		const lessons = [
			'First unique lesson',
			'Second unique lesson',
			'Duplicate of first unique lesson',
		];

		// First two lessons pass validation
		mockValidateLesson.mockReturnValue({
			valid: true,
			layer: null,
			reason: null,
			severity: null,
		});

		// First call: no duplicate, Second call: no duplicate, Third call: is duplicate
		mockFindNearDuplicate
			.mockReturnValueOnce(undefined) // First lesson - not duplicate
			.mockReturnValueOnce(undefined) // Second lesson - not duplicate
			.mockReturnValueOnce({ id: 'existing-1', lesson: 'First unique lesson' }); // Third lesson - is duplicate

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(2);
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(1);
		expect(result.rejected).toBe(0);
		expect(mockTransactKnowledge).toHaveBeenCalledTimes(1);
	});

	// =========================================================================
	// Test 4: Invalid lessons → rejected increments
	// =========================================================================
	test('invalid lessons are rejected and count is correct', async () => {
		const lessons = [
			'Valid lesson one',
			'Invalid dangerous command lesson',
			'Another valid lesson',
		];

		// First and third lessons pass, second fails
		mockValidateLesson
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			})
			.mockReturnValueOnce({
				valid: false,
				layer: 2,
				reason: 'dangerous pattern detected',
				severity: 'error',
			})
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			});

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(2);
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(0);
		expect(result.rejected).toBe(1);
		expect(mockAppendRejectedLesson).toHaveBeenCalledTimes(1);
		expect(mockTransactKnowledge).toHaveBeenCalledTimes(1);
	});

	// =========================================================================
	// Test 5: Mixed valid, duplicate, and rejected lessons
	// =========================================================================
	test('mixed lessons return correct counts for all categories', async () => {
		const lessons = [
			'Valid lesson 1',
			'Rejected lesson',
			'Valid lesson 2',
			'Duplicate of valid lesson 1',
			'Valid lesson 3',
		];

		mockValidateLesson
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			}) // Valid 1
			.mockReturnValueOnce({
				valid: false,
				layer: 1,
				reason: 'bad pattern',
				severity: 'error',
			}) // Rejected
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			}) // Valid 2
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			}) // Duplicate
			.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			}); // Valid 3

		mockFindNearDuplicate
			.mockReturnValueOnce(undefined) // Valid 1 - stored
			.mockReturnValueOnce(undefined) // Rejected - no dedup check
			.mockReturnValueOnce(undefined) // Valid 2 - stored
			.mockReturnValueOnce({ id: 'existing-1', lesson: 'Valid lesson 1' }) // Duplicate - skipped
			.mockReturnValueOnce(undefined); // Valid 3 - stored

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(3); // Valid 1, Valid 2, Valid 3
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(1); // Duplicate
		expect(result.rejected).toBe(1); // Rejected
	});

	// =========================================================================
	// Test 6: All lessons rejected
	// =========================================================================
	test('all lessons rejected returns { stored: 0, skipped: 0, rejected: N }', async () => {
		const lessons = ['Bad lesson 1', 'Bad lesson 2', 'Bad lesson 3'];

		mockValidateLesson.mockReturnValue({
			valid: false,
			layer: 1,
			reason: 'invalid',
			severity: 'error',
		});

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(0);
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(0);
		expect(result.rejected).toBe(3);
		expect(mockTransactKnowledge).not.toHaveBeenCalled();
		expect(mockAppendRejectedLesson).toHaveBeenCalledTimes(3);
	});

	// =========================================================================
	// Test 7: All lessons skipped as duplicates
	// =========================================================================
	test('all lessons are duplicates returns { stored: 0, skipped: N, rejected: 0 }', async () => {
		const lessons = ['Lesson A', 'Lesson B', 'Lesson C'];

		mockValidateLesson.mockReturnValue({
			valid: true,
			layer: null,
			reason: null,
			severity: null,
		});

		// Reset the mock to clear any previous behavior, then set the return value
		mockFindNearDuplicate.mockReset();
		mockFindNearDuplicate.mockReturnValue({
			id: 'existing',
			lesson: 'existing',
		});

		const result = await curateAndStoreSwarm(
			lessons,
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		expect(result.stored).toBe(0);
		expect(result.reinforced).toBe(0);
		expect(result.skipped).toBe(3);
		expect(result.rejected).toBe(0);
	});

	// =========================================================================
	// Test 8: Return value shape is exact
	// =========================================================================
	test('return value has exact shape { stored: number, skipped: number, rejected: number }', async () => {
		const result = await curateAndStoreSwarm(
			['Test lesson'],
			'test-project',
			{ phase_number: 1 },
			TMP_PROJECT,
			defaultConfig,
		);

		// Verify exact shape
		expect(result).toHaveProperty('stored');
		expect(result).toHaveProperty('reinforced');
		expect(result).toHaveProperty('skipped');
		expect(result).toHaveProperty('rejected');

		// Verify types are numbers
		expect(typeof result.stored).toBe('number');
		expect(typeof result.reinforced).toBe('number');
		expect(typeof result.skipped).toBe('number');
		expect(typeof result.rejected).toBe('number');

		// Verify no extra properties (Change 4 added `quarantined`)
		expect(typeof result.quarantined).toBe('number');
		const keys = Object.keys(result);
		expect(keys).toEqual([
			'stored',
			'reinforced',
			'skipped',
			'rejected',
			'quarantined',
		]);
	});
});
