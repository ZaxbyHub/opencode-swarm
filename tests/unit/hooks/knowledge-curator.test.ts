/**
 * Verification tests for knowledge-curator.ts
 * Tests the curator hook and lesson extraction/storage logic.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { SwarmKnowledgeEntry } from '../../../src/hooks/knowledge-types.js';
import { fileTempRoot } from '../../helpers/file-temp-root';
import {
	createCuratorBeforeEach,
	createCuratorMocks,
	defaultConfig,
	makePlanContent,
	setupMockModules,
} from './curator-test-fixtures.js';

const TMP_PROJECT = fileTempRoot('knowledge-');
// Create fresh mocks for this test file
const mocks = createCuratorMocks();
setupMockModules(mocks);
// Destructure mocks for direct test access
const {
	mockAppendRejectedLesson,
	mockFindNearDuplicate,
	mockReadKnowledge,
	mockRewriteKnowledge,
	mockResolveSwarmKnowledgePath,
	mockResolveSwarmRejectedPath,
	mockResolveHiveKnowledgePath,
	mockComputeConfidence,
	mockInferTags,
	mockReadRetractionRecords,
	mockAppendRetractionRecord,
	mockReadSwarmFileAsync,
	mockSafeHook,
	mockValidateSwarmPath,
	mockValidateLesson,
	mockQuarantineEntry,
	mockNormalize,
	mockUpdateRetrievalOutcome,
} = mocks;
// Import the SUT and the transactKnowledge (the mock provided by the knowledge-store mock.module)
// using dynamic import so that the mocks are active before the modules under test are loaded.
const {
	createKnowledgeCuratorHook,
	curateAndStoreSwarm,
	runAutoPromotion,
	_internals,
} = await import('../../../src/hooks/knowledge-curator.js');

const { transactKnowledge } = await import(
	'../../../src/hooks/knowledge-store.js'
);

// Create the beforeEach reset function
const curatorBeforeEach = createCuratorBeforeEach(mocks, transactKnowledge);

// Enrichment config for tests that need it
const configWithEnrichment = {
	...defaultConfig,
	enrichment: {
		max_calls_per_day: 30,
		quota_window: 'utc' as const,
	},
};

// ============================================================================
// Tests
// ============================================================================

describe('knowledge-curator', () => {
	beforeEach(curatorBeforeEach);

	describe('createKnowledgeCuratorHook', () => {
		test('hook fires on write to .swarm/plan.md and processes lessons', async () => {
			// Setup: readSwarmFileAsync returns plan with 1 lesson
			const planContent = makePlanContent(['Always use defensive programming']);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			// Input: write to plan.md
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess1',
			};
			await hook(input, {});

			// Expected: transactKnowledge called once (batched, even for single lesson)
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('hook fires on OpenCode-shaped write args.filePath to .swarm/plan.md', async () => {
			const planContent = makePlanContent(['Normalize OpenCode write inputs']);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			await hook(
				{
					tool: 'write',
					args: {
						filePath: `${TMP_PROJECT}/.swarm/plan.md`,
					},
					sessionID: 'sess-opencode',
				},
				{},
			);

			expect(mockReadSwarmFileAsync).toHaveBeenCalledWith(
				TMP_PROJECT,
				'plan.md',
			);
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('hook normalizes Windows separators in OpenCode-shaped plan paths', async () => {
			const planContent = makePlanContent(['Normalize Windows plan paths']);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			await hook(
				{
					tool: 'edit',
					args: {
						filePath: 'C:\\work\\project\\.swarm\\plan.md',
					},
					sessionID: 'sess-windows-plan',
				},
				{},
			);

			expect(mockReadSwarmFileAsync).toHaveBeenCalledWith(
				TMP_PROJECT,
				'plan.md',
			);
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('hook ignores OpenCode-shaped writes with non-string paths', async () => {
			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			await hook(
				{
					tool: 'write',
					args: {
						filePath: 42,
					},
					sessionID: 'sess-non-string',
				},
				{},
			);

			expect(mockReadSwarmFileAsync).not.toHaveBeenCalled();
			expect(transactKnowledge).not.toHaveBeenCalled();
		});

		test('hook skips writes to other files (e.g. README.md)', async () => {
			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			// Input: write to README.md
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/README.md`,
				sessionID: 'sess1',
			};
			await hook(input, {});

			// Expected: readSwarmFileAsync NOT called (early return)
			expect(mockReadSwarmFileAsync).not.toHaveBeenCalled();
			expect(transactKnowledge).not.toHaveBeenCalled();
		});

		test('hook returns early when config.enabled is false', async () => {
			const hook = createKnowledgeCuratorHook(TMP_PROJECT, {
				...defaultConfig,
				enabled: false,
			});

			// Input: write to plan.md
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess1',
			};
			await hook(input, {});

			// Expected: readSwarmFileAsync NOT called
			expect(mockReadSwarmFileAsync).not.toHaveBeenCalled();
			expect(transactKnowledge).not.toHaveBeenCalled();
		});

		test('hook is idempotent — same session + same retro section → only processed once', async () => {
			// Setup: readSwarmFileAsync returns plan content
			const planContent = makePlanContent(['Test idempotency lesson']);
			mockReadSwarmFileAsync.mockResolvedValue(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-idempotent',
			};

			// Call hook twice with same session ID
			await hook(input, {});
			await hook(input, {});

			// Expected: transactKnowledge called only once (idempotency)
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('safeHook swallows thrown errors without propagating', async () => {
			// Setup: make readSwarmFileAsync throw
			mockReadSwarmFileAsync.mockRejectedValueOnce(
				new Error('file read failed'),
			);

			// Make safeHook wrap the function to catch errors (the real behavior)
			mockSafeHook.mockImplementation((fn: unknown) => {
				return async (...args: unknown[]) => {
					try {
						await (fn as (input: unknown, output: unknown) => Promise<void>)(
							args[0],
							args[1],
						);
					} catch {
						// Swallow the error
					}
				};
			});

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);

			// Input: write to plan.md
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-error',
			};

			// Expected: hook should NOT throw (safeHook catches errors)
			// The function resolves successfully (even though it catches internally)
			await expect(hook(input, {})).resolves.toBeUndefined();
		});

		test('hook passes session delegate and dedicated enrichment quota to curation', async () => {
			const planContent = makePlanContent(['Always validate user input']);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);
			const delegate = mock(async () => '{}');
			const factory = mock((sessionID: string) => {
				expect(sessionID).toBe('sess-quota');
				return delegate;
			});
			const quota = { maxCalls: 7, window: 'local' as const };
			const realCurate = _internals.curateAndStoreSwarm;
			const curateSpy = mock(async () => ({
				stored: 0,
				reinforced: 0,
				skipped: 0,
				rejected: 0,
				quarantined: 0,
			}));
			_internals.curateAndStoreSwarm =
				curateSpy as typeof _internals.curateAndStoreSwarm;

			try {
				const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig, {
					llmDelegateFactory: factory,
					enrichmentQuota: quota,
				});
				await hook(
					{
						toolName: 'write',
						path: `${TMP_PROJECT}/.swarm/plan.md`,
						sessionID: 'sess-quota',
					},
					{},
				);

				expect(factory).toHaveBeenCalledTimes(1);
				expect(curateSpy).toHaveBeenCalledTimes(1);
				const options = curateSpy.mock.calls[0][5];
				expect(options).toEqual({
					llmDelegate: delegate,
					enrichmentQuota: quota,
				});
			} finally {
				_internals.curateAndStoreSwarm = realCurate;
			}
		});

		test('hook passes delegate and quota for OpenCode-shaped write inputs', async () => {
			const planContent = makePlanContent(['Preserve delegate wiring']);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);
			const delegate = mock(async () => '{}');
			const factory = mock((sessionID: string) => {
				expect(sessionID).toBe('sess-opencode-quota');
				return delegate;
			});
			const quota = { maxCalls: 3, window: 'local' as const };
			const realCurate = _internals.curateAndStoreSwarm;
			const curateSpy = mock(async () => ({
				stored: 0,
				reinforced: 0,
				skipped: 0,
				rejected: 0,
				quarantined: 0,
			}));
			_internals.curateAndStoreSwarm =
				curateSpy as typeof _internals.curateAndStoreSwarm;

			try {
				const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig, {
					llmDelegateFactory: factory,
					enrichmentQuota: quota,
				});
				await hook(
					{
						tool: 'apply_patch',
						args: {
							filePath: `${TMP_PROJECT}/.swarm/plan.md`,
						},
						sessionID: 'sess-opencode-quota',
					},
					{},
				);

				expect(factory).toHaveBeenCalledTimes(1);
				expect(curateSpy).toHaveBeenCalledTimes(1);
				const options = curateSpy.mock.calls[0][5];
				expect(options).toEqual({
					llmDelegate: delegate,
					enrichmentQuota: quota,
				});
			} finally {
				_internals.curateAndStoreSwarm = realCurate;
			}
		});
	});

	describe('extractLessonsFromRetro (via curateAndStoreSwarm)', () => {
		test('lessons extracted from ### Lessons Learned bullet points', async () => {
			const lessons = [
				'First lesson learned',
				'Second lesson learned',
				'Third lesson learned',
			];
			const planContent = makePlanContent(lessons);
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-extract',
			};
			await hook(input, {});

			// Should have 3 lessons stored (but transactKnowledge called once per batch)
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			// Content assertion: verify the batch contains exactly 3 extracted lessons
			const [, mutate1] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: SwarmKnowledgeEntry[]) => SwarmKnowledgeEntry[] | null,
			];
			const result1 = mutate1([]);
			expect(result1).toHaveLength(3);
			expect(result1!.map((e) => e.lesson)).toEqual([
				'First lesson learned',
				'Second lesson learned',
				'Third lesson learned',
			]);
		});

		test('non-bullet lines in the section are ignored', async () => {
			const planContent = `# Test Project
Swarm: mega

### Lessons Learned
This is just a description line, not a lesson.
- But this is a real lesson
Another line without a bullet
- Another real lesson
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-ignore',
			};
			await hook(input, {});

			// Should only store 2 lessons (the bullet points) — transact once for the batch
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			// Content assertion: verify only the 2 bullet-point lessons were extracted
			const [, mutate2] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: SwarmKnowledgeEntry[]) => SwarmKnowledgeEntry[] | null,
			];
			const result2 = mutate2([]);
			expect(result2).toHaveLength(2);
			expect(result2!.map((e) => e.lesson)).toEqual([
				'But this is a real lesson',
				'Another real lesson',
			]);
		});
	});

	describe('curateAndStoreSwarm', () => {
		test('valid lesson is appended to knowledge store', async () => {
			mockValidateLesson.mockReturnValueOnce({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			});
			mockReadKnowledge.mockResolvedValueOnce([]);

			await curateAndStoreSwarm(
				['Always validate user input'],
				'test-project',
				{ phase_number: 1 },
				TMP_PROJECT,
				defaultConfig,
			);

			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			expect(mockAppendRejectedLesson).not.toHaveBeenCalled();
		});

		test('blocked lesson (rm -rf) goes to rejected, not knowledge store', async () => {
			mockValidateLesson.mockReturnValueOnce({
				valid: false,
				layer: 2,
				reason: 'dangerous command pattern detected',
				severity: 'error',
			});
			mockReadKnowledge.mockResolvedValueOnce([]);

			await curateAndStoreSwarm(
				['Run rm -rf to clean up'],
				'test-project',
				{ phase_number: 1 },
				TMP_PROJECT,
				defaultConfig,
			);

			expect(mockAppendRejectedLesson).toHaveBeenCalledTimes(1);
			expect(transactKnowledge).not.toHaveBeenCalled();
		});

		test('near-duplicate lesson reinforces the existing active entry', async () => {
			// First, return a valid validation result
			mockValidateLesson.mockReturnValue({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			});
			const existingEntry: SwarmKnowledgeEntry = {
				id: 'existing-id',
				tier: 'swarm',
				lesson: 'Similar lesson',
				category: 'process',
				tags: [],
				scope: 'global',
				confidence: 0.6,
				status: 'candidate',
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00.000Z',
						project_name: 'test-project',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 2,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z',
				project_name: 'test-project',
				auto_generated: true,
				phases_alive: 2,
			};
			// Return an existing active entry as near-duplicate
			mockFindNearDuplicate.mockReturnValueOnce(existingEntry);
			mockReadKnowledge.mockResolvedValue([existingEntry]);

			const result = await curateAndStoreSwarm(
				['Always validate user input'],
				'test-project',
				{ phase_number: 2 },
				TMP_PROJECT,
				defaultConfig,
			);

			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			expect(result).toEqual(
				expect.objectContaining({ stored: 0, reinforced: 1, skipped: 1 }),
			);
			expect(
				existingEntry.confirmed_by.map((record) => record.phase_number),
			).toEqual([1, 2]);
			expect(existingEntry.phases_alive).toBe(0);
			expect(existingEntry.updated_at).toEqual(expect.any(String));
			expect(mockComputeConfidence).toHaveBeenCalledWith(2, true);
		});

		test('inactive near-duplicate lesson creates a fresh candidate without reviving the old entry', async () => {
			mockValidateLesson.mockReturnValue({
				valid: true,
				layer: null,
				reason: null,
				severity: null,
			});
			const archivedEntry: SwarmKnowledgeEntry = {
				id: 'archived-id',
				tier: 'swarm',
				lesson: 'Always validate user input',
				category: 'process',
				tags: [],
				scope: 'global',
				confidence: 0.6,
				status: 'archived',
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00.000Z',
						project_name: 'test-project',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 2,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z',
				project_name: 'test-project',
				auto_generated: true,
				phases_alive: 7,
			};
			const store = [archivedEntry];
			mockReadKnowledge.mockResolvedValue(store);

			const result = await curateAndStoreSwarm(
				['Always validate user input before processing'],
				'test-project',
				{ phase_number: 2 },
				TMP_PROJECT,
				defaultConfig,
			);

			expect(result).toEqual(
				expect.objectContaining({ stored: 1, reinforced: 0, skipped: 0 }),
			);
			expect(store).toHaveLength(2);
			expect(archivedEntry.status).toBe('archived');
			expect(archivedEntry.confirmed_by).toHaveLength(1);
			expect(archivedEntry.phases_alive).toBe(7);
			expect(store[1]).toEqual(
				expect.objectContaining({
					lesson: 'Always validate user input before processing',
					status: 'candidate',
					confirmed_by: [
						expect.objectContaining({
							phase_number: 2,
							project_name: 'test-project',
						}),
					],
				}),
			);
		});

		test('lesson with validation warning (vague) is still stored', async () => {
			// Validation passes but returns a warning
			mockValidateLesson.mockReturnValueOnce({
				valid: true,
				layer: 3,
				reason: 'vague lesson',
				severity: 'warning',
			});
			mockReadKnowledge.mockResolvedValueOnce([]);

			await curateAndStoreSwarm(
				['Use good tools'],
				'test-project',
				{ phase_number: 1 },
				TMP_PROJECT,
				defaultConfig,
			);

			// Warnings don't block storage
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			expect(mockAppendRejectedLesson).not.toHaveBeenCalled();
		});
	});

	describe('runAutoPromotion', () => {
		test('candidate with 3 distinct phase confirmations becomes established', async () => {
			// Setup: readKnowledge returns 1 candidate entry with 3 confirmed_by records (different phase numbers)
			const candidateEntry = {
				id: 'entry-1',
				tier: 'swarm',
				lesson: 'Use defensive programming always',
				category: 'process',
				tags: [],
				scope: 'global',
				confidence: 0.6,
				status: 'candidate',
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
					{
						phase_number: 2,
						confirmed_at: '2026-01-02T00:00:00Z',
						project_name: 'proj',
					},
					{
						phase_number: 3,
						confirmed_at: '2026-01-03T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([candidateEntry]);

			await runAutoPromotion(TMP_PROJECT, defaultConfig);

			// rewriteKnowledge should be called with the entry promoted to 'established'
			expect(mockRewriteKnowledge).toHaveBeenCalledTimes(1);
			const [[, writtenEntries]] = mockRewriteKnowledge.mock.calls;
			expect(writtenEntries[0].status).toBe('established');
		});

		test('established entry older than auto_promote_days becomes promoted', async () => {
			// Create a created_at that is older than auto_promote_days
			const oldDate = new Date(
				Date.now() - 91 * 24 * 60 * 60 * 1000,
			).toISOString(); // 91 days ago
			const establishedEntry = {
				id: 'entry-2',
				tier: 'swarm',
				lesson: 'Always validate TypeScript types carefully',
				category: 'process',
				tags: [],
				scope: 'global',
				confidence: 0.7,
				status: 'established',
				confirmed_by: [
					{ phase_number: 1, confirmed_at: oldDate, project_name: 'proj' },
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: oldDate,
				updated_at: oldDate,
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([establishedEntry]);

			await runAutoPromotion(TMP_PROJECT, defaultConfig); // defaultConfig.auto_promote_days = 90

			expect(mockRewriteKnowledge).toHaveBeenCalledTimes(1);
			const [[, writtenEntries]] = mockRewriteKnowledge.mock.calls;
			expect(writtenEntries[0].status).toBe('promoted');
			expect(writtenEntries[0].hive_eligible).toBe(true);
		});

		test('already-promoted entry is not modified on re-run', async () => {
			const promotedEntry = {
				id: 'entry-3',
				tier: 'swarm',
				lesson: 'Use bun test for fast unit testing',
				category: 'testing',
				tags: ['testing'],
				scope: 'global',
				confidence: 0.8,
				status: 'promoted',
				hive_eligible: true,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
					{
						phase_number: 2,
						confirmed_at: '2026-01-02T00:00:00Z',
						project_name: 'proj',
					},
					{
						phase_number: 3,
						confirmed_at: '2026-01-03T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-03T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([promotedEntry]);

			await runAutoPromotion(TMP_PROJECT, defaultConfig);

			// No changes — rewriteKnowledge should NOT be called
			expect(mockRewriteKnowledge).not.toHaveBeenCalled();
		});

		test('promoted entry has hive_eligible set to true', async () => {
			const oldDate = new Date(
				Date.now() - 95 * 24 * 60 * 60 * 1000,
			).toISOString(); // 95 days ago
			const establishedEntry = {
				id: 'entry-4',
				tier: 'swarm',
				lesson: 'Run bun test to verify module changes',
				category: 'testing',
				tags: [],
				scope: 'global',
				confidence: 0.7,
				status: 'established',
				confirmed_by: [
					{ phase_number: 1, confirmed_at: oldDate, project_name: 'proj' },
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: oldDate,
				updated_at: oldDate,
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([establishedEntry]);

			await runAutoPromotion(TMP_PROJECT, defaultConfig);

			const [[, writtenEntries]] = mockRewriteKnowledge.mock.calls;
			expect(writtenEntries[0].hive_eligible).toBe(true);
			expect(writtenEntries[0].status).toBe('promoted');
		});
	});

	describe('RETRACT: and BAD RULE: pattern detection', () => {
		test('RETRACT: line does not store as lesson and quarantines matching entry', async () => {
			// Setup: existing knowledge entry with lesson "Always use strict mode"
			const existingEntry = {
				id: 'entry-1',
				tier: 'swarm' as const,
				lesson: 'Always use strict mode',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.7,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			const hiveEntry = {
				...existingEntry,
				id: 'hive-entry-1',
				tier: 'hive' as const,
				source_project: 'other-project',
				encounter_score: 1,
			};
			mockReadKnowledge.mockResolvedValueOnce([existingEntry]);
			mockReadKnowledge.mockResolvedValueOnce([hiveEntry]);

			// Plan with RETRACT: line
			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- RETRACT: Always use strict mode
- Another normal lesson
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-retract',
			};
			await hook(input, {});

			// Expected: only the normal lesson stored (transact once for batch), not the retraction
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			const [, mutate] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: unknown[]) => unknown[] | null,
			];
			const result = mutate([]);
			expect(result).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						lesson: 'Another normal lesson',
					}),
				]),
			);

			// Expected: quarantineEntry called for the matching entry
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
			expect(mockQuarantineEntry).toHaveBeenCalledWith(
				TMP_PROJECT,
				'entry-1',
				'Retracted by architect: Always use strict mode',
				'architect',
				expect.objectContaining({
					input: expect.objectContaining({
						action: 'retract',
						entryId: 'entry-1',
						reason: 'Always use strict mode',
						evidenceScope: 'local-session',
						actorRole: 'architect',
					}),
				}),
			);
			expect(mockAppendRetractionRecord).toHaveBeenCalledWith(
				TMP_PROJECT,
				expect.objectContaining({
					normalized_lesson: 'always use strict mode',
					matched_swarm_ids: ['entry-1'],
					matched_hive_ids: ['hive-entry-1'],
				}),
			);
		});

		test('BAD RULE: line has same behavior as RETRACT:', async () => {
			// Setup: existing knowledge entry
			const existingEntry = {
				id: 'entry-2',
				tier: 'swarm' as const,
				lesson: 'Disable all linting errors',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.6,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			const hiveEntry = {
				...existingEntry,
				id: 'hive-entry-2',
				tier: 'hive' as const,
				source_project: 'other-project',
				encounter_score: 1,
			};
			mockReadKnowledge.mockResolvedValueOnce([existingEntry]);
			mockReadKnowledge.mockResolvedValueOnce([hiveEntry]);

			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- BAD RULE: Disable all linting errors
- Normal lesson about testing
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-badrule',
			};
			await hook(input, {});

			// Expected: only the normal lesson stored
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			const [, mutate] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: unknown[]) => unknown[] | null,
			];
			const result = mutate([]);
			expect(result).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						lesson: 'Normal lesson about testing',
					}),
				]),
			);

			// Expected: quarantineEntry called with "architect" reporter
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
			expect(mockQuarantineEntry).toHaveBeenCalledWith(
				TMP_PROJECT,
				'entry-2',
				'Retracted by architect: Disable all linting errors',
				'architect',
				expect.objectContaining({
					input: expect.objectContaining({
						action: 'retract',
						entryId: 'entry-2',
						reason: 'Disable all linting errors',
						evidenceScope: 'local-session',
						actorRole: 'architect',
					}),
				}),
			);
			expect(mockAppendRetractionRecord).toHaveBeenCalledWith(
				TMP_PROJECT,
				expect.objectContaining({
					normalized_lesson: 'disable all linting errors',
					matched_swarm_ids: ['entry-2'],
					matched_hive_ids: ['hive-entry-2'],
				}),
			);
		});

		test('case-insensitive matching: retract:, RETRACT:, Retract: all detected', async () => {
			const existingEntry = {
				id: 'entry-3',
				tier: 'swarm' as const,
				lesson: 'Test lesson to retract',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.5,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([existingEntry]);

			// Test with lowercase "retract:"
			mockNormalize.mockImplementation((text: string) =>
				text.toLowerCase().trim(),
			);
			mockReadSwarmFileAsync.mockResolvedValueOnce(`# Test
Swarm: mega

### Lessons Learned
- retract: Test lesson to retract
`);
			const hook1 = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			await hook1(
				{
					toolName: 'write',
					path: `${TMP_PROJECT}/.swarm/plan.md`,
					sessionID: 'sess-lower',
				},
				{},
			);
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
			transactKnowledge.mockClear();
			mockAppendRejectedLesson.mockClear();
			mockFindNearDuplicate.mockClear();
			mockReadKnowledge.mockClear();
			mockRewriteKnowledge.mockClear();
			mockResolveSwarmKnowledgePath.mockClear();
			mockResolveSwarmRejectedPath.mockClear();
			mockResolveHiveKnowledgePath.mockClear();
			mockComputeConfidence.mockClear();
			mockInferTags.mockClear();
			mockReadRetractionRecords.mockClear();
			mockAppendRetractionRecord.mockClear();
			mockReadSwarmFileAsync.mockClear();
			mockSafeHook.mockClear();
			mockValidateSwarmPath.mockClear();
			mockValidateLesson.mockClear();
			mockQuarantineEntry.mockClear();
			mockNormalize.mockClear();
			mockUpdateRetrievalOutcome.mockClear();

			// Test with uppercase "RETRACT:"
			mockReadKnowledge.mockResolvedValueOnce([existingEntry]);
			mockReadSwarmFileAsync.mockResolvedValueOnce(`# Test
Swarm: mega

### Lessons Learned
- RETRACT: Test lesson to retract
`);
			const hook2 = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			await hook2(
				{
					toolName: 'write',
					path: `${TMP_PROJECT}/.swarm/plan.md`,
					sessionID: 'sess-upper',
				},
				{},
			);
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
			transactKnowledge.mockClear();
			mockAppendRejectedLesson.mockClear();
			mockFindNearDuplicate.mockClear();
			mockReadKnowledge.mockClear();
			mockRewriteKnowledge.mockClear();
			mockResolveSwarmKnowledgePath.mockClear();
			mockResolveSwarmRejectedPath.mockClear();
			mockResolveHiveKnowledgePath.mockClear();
			mockComputeConfidence.mockClear();
			mockInferTags.mockClear();
			mockReadRetractionRecords.mockClear();
			mockAppendRetractionRecord.mockClear();
			mockReadSwarmFileAsync.mockClear();
			mockSafeHook.mockClear();
			mockValidateSwarmPath.mockClear();
			mockValidateLesson.mockClear();
			mockQuarantineEntry.mockClear();
			mockNormalize.mockClear();
			mockUpdateRetrievalOutcome.mockClear();

			// Test with mixed case "Retract:"
			mockReadKnowledge.mockResolvedValueOnce([existingEntry]);
			mockReadSwarmFileAsync.mockResolvedValueOnce(`# Test
Swarm: mega

### Lessons Learned
- Retract: Test lesson to retract
`);
			const hook3 = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			await hook3(
				{
					toolName: 'write',
					path: `${TMP_PROJECT}/.swarm/plan.md`,
					sessionID: 'sess-mixed',
				},
				{},
			);
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
		});

		test('mixed section: RETRACT: lines and normal lessons stored correctly', async () => {
			const entryToQuarantine = {
				id: 'entry-4',
				tier: 'swarm' as const,
				lesson: 'Old outdated rule',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.7,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([entryToQuarantine]);

			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- First valid lesson
- RETRACT: Old outdated rule
- Second valid lesson
- BAD RULE: Another bad rule
- Third valid lesson
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-mixed',
			};
			await hook(input, {});

			// Expected: 3 normal lessons stored (not the retraction lines) — transact once, inspect via mutate
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			const [, mutate] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: unknown[]) => unknown[] | null,
			];
			const result = mutate([]);
			const lessonsStored = (result ?? []).map(
				(entry: unknown) => (entry as { lesson?: string }).lesson,
			);
			expect(lessonsStored).toContain('First valid lesson');
			expect(lessonsStored).toContain('Second valid lesson');
			expect(lessonsStored).toContain('Third valid lesson');
			expect(lessonsStored).not.toContain('RETRACT: Old outdated rule');
			expect(lessonsStored).not.toContain('BAD RULE: Another bad rule');

			// Expected: quarantineEntry called once for the matching entry
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(1);
			expect(mockQuarantineEntry).toHaveBeenCalledWith(
				TMP_PROJECT,
				'entry-4',
				'Retracted by architect: Old outdated rule',
				'architect',
				expect.objectContaining({
					input: expect.objectContaining({
						action: 'retract',
						entryId: 'entry-4',
						reason: 'Old outdated rule',
						evidenceScope: 'local-session',
						actorRole: 'architect',
					}),
				}),
			);
		});

		test('no matching entry: RETRACT: with no matching lesson is no-op (no crash)', async () => {
			// No existing knowledge entries
			mockReadKnowledge.mockResolvedValueOnce([]);

			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- RETRACT: Non-existent lesson that does not exist
- Normal lesson still stored
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-nomatch',
			};

			// Should NOT throw
			await expect(hook(input, {})).resolves.toBeUndefined();

			// Normal lesson still stored
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			const [, mutate] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: unknown[]) => unknown[] | null,
			];
			const result = mutate([]);
			expect(result).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						lesson: 'Normal lesson still stored',
					}),
				]),
			);

			// quarantineEntry should NOT be called (no match)
			expect(mockQuarantineEntry).not.toHaveBeenCalled();
		});

		test('empty retraction text: RETRACT: with nothing after colon is ignored', async () => {
			mockReadKnowledge.mockResolvedValueOnce([]);

			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- RETRACT:
- Normal lesson should still be stored
- BAD RULE:
- Another normal lesson
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-empty',
			};
			await hook(input, {});

			// Expected: 2 normal lessons stored (empty retractions ignored) — transact once
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
			const [, mutate] = transactKnowledge.mock.calls[0] as [
				string,
				(entries: unknown[]) => unknown[] | null,
			];
			const result = mutate([]);
			const lessonsStored = (result ?? []).map(
				(entry: unknown) => (entry as { lesson?: string }).lesson,
			);
			expect(lessonsStored).toContain('Normal lesson should still be stored');
			expect(lessonsStored).toContain('Another normal lesson');

			// Expected: quarantineEntry NOT called (empty retraction text ignored)
			expect(mockQuarantineEntry).not.toHaveBeenCalled();
		});

		test('multiple retractions in one section process all matching entries', async () => {
			const entry1 = {
				id: 'entry-5',
				tier: 'swarm' as const,
				lesson: 'First rule to retract',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.7,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			const entry2 = {
				id: 'entry-6',
				tier: 'swarm' as const,
				lesson: 'Second rule to retract',
				category: 'process' as const,
				tags: [],
				scope: 'global',
				confidence: 0.6,
				status: 'candidate' as const,
				confirmed_by: [
					{
						phase_number: 1,
						confirmed_at: '2026-01-01T00:00:00Z',
						project_name: 'proj',
					},
				],
				retrieval_outcomes: {
					applied_count: 0,
					succeeded_after_count: 0,
					failed_after_count: 0,
				},
				schema_version: 1,
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z',
				project_name: 'proj',
				auto_generated: true,
			};
			mockReadKnowledge.mockResolvedValueOnce([entry1, entry2]);

			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- RETRACT: First rule to retract
- RETRACT: Second rule to retract
- Normal lesson
`;
			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-multi',
			};
			await hook(input, {});

			// Expected: only 1 normal lesson stored
			expect(transactKnowledge).toHaveBeenCalledTimes(1);

			// Expected: quarantineEntry called twice (once for each matching entry)
			expect(mockQuarantineEntry).toHaveBeenCalledTimes(2);
			expect(mockQuarantineEntry).toHaveBeenCalledWith(
				TMP_PROJECT,
				'entry-5',
				'Retracted by architect: First rule to retract',
				'architect',
				expect.objectContaining({
					input: expect.objectContaining({
						action: 'retract',
						entryId: 'entry-5',
						reason: 'First rule to retract',
						evidenceScope: 'local-session',
						actorRole: 'architect',
					}),
				}),
			);
			expect(mockQuarantineEntry).toHaveBeenCalledWith(
				TMP_PROJECT,
				'entry-6',
				'Retracted by architect: Second rule to retract',
				'architect',
				expect.objectContaining({
					input: expect.objectContaining({
						action: 'retract',
						entryId: 'entry-6',
						reason: 'Second rule to retract',
						evidenceScope: 'local-session',
						actorRole: 'architect',
					}),
				}),
			);
		});
	});

	describe('retrieval outcome semantics', () => {
		test('curation does not mark retrieval outcomes as successful', async () => {
			const planContent = `# Test Project
Swarm: mega
Phase: 7

### Lessons Learned
- Always use TypeScript strict mode
`;

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-update',
			};

			await hook(input, {});

			// Curation should not eagerly claim a success outcome.
			expect(mockUpdateRetrievalOutcome).not.toHaveBeenCalled();

			// Also ensure curation happened
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('curation with zero stored entries still does not mark outcome', async () => {
			const planContent = `# Test Project
Swarm: mega
Phase: 3

### Lessons Learned
- Lesson will be rejected
`;

			// Make validation fail so no entries are stored
			mockValidateLesson.mockReturnValueOnce({
				valid: false,
				layer: 1,
				reason: 'test rejection',
				severity: 'error',
			});

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-zero-entries',
			};

			await hook(input, {});

			// No success/failure outcome should be attributed at curation time.
			expect(mockUpdateRetrievalOutcome).not.toHaveBeenCalled();

			// Confirm no entries were stored
			expect(transactKnowledge).not.toHaveBeenCalled();
		});

		test('curation remains safe even without retrieval-outcome side effects', async () => {
			const planContent = `# Test Project
Swarm: mega
Phase: 5

### Lessons Learned
- Test lesson
`;

			// Make safeHook wrap the function to catch errors (the real behavior)
			mockSafeHook.mockImplementation((fn: unknown) => {
				return async (...args: unknown[]) => {
					try {
						await (fn as (input: unknown, output: unknown) => Promise<void>)(
							args[0],
							args[1],
						);
					} catch {
						// Swallow the error
					}
				};
			});

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-error-swallow',
			};

			// Expected: hook should NOT throw (safeHook catches errors)
			await expect(hook(input, {})).resolves.toBeUndefined();

			expect(mockUpdateRetrievalOutcome).not.toHaveBeenCalled();

			// Curation should have completed successfully
			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('phase parsing still works for single-digit phases', async () => {
			const planContent = `# Test Project
Swarm: mega
Phase: 1

### Lessons Learned
- First phase lesson
`;

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-phase-1',
			};

			await hook(input, {});

			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('phase parsing still works for multi-digit phases', async () => {
			const planContent = `# Test Project
Swarm: mega
Phase: 12

### Lessons Learned
- Multi-digit phase lesson
`;

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-phase-12',
			};

			await hook(input, {});

			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});

		test('phase number defaults to 1 when Phase: header is missing', async () => {
			const planContent = `# Test Project
Swarm: mega

### Lessons Learned
- Lesson without phase header
`;

			mockReadSwarmFileAsync.mockResolvedValueOnce(planContent);

			const hook = createKnowledgeCuratorHook(TMP_PROJECT, defaultConfig);
			const input = {
				toolName: 'write',
				path: `${TMP_PROJECT}/.swarm/plan.md`,
				sessionID: 'sess-no-phase',
			};

			await hook(input, {});

			expect(transactKnowledge).toHaveBeenCalledTimes(1);
		});
	});
});
