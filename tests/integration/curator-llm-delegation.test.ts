import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import { CuratorConfigSchema } from '../../src/config/schema';
import {
	_internals,
	type CuratorLLMDelegate,
	parseKnowledgeRecommendations,
	runCuratorInit,
	runCuratorPhase,
} from '../../src/hooks/curator';
import type { CuratorConfig } from '../../src/hooks/curator-types';
import { fileTempRoot } from '../helpers/file-temp-root';

const ROOT = fileTempRoot('curator-llm-');

// Mock file I/O
vi.mock('../../src/hooks/utils', () => ({
	readSwarmFileAsync: vi.fn().mockResolvedValue(null),
	validateSwarmPath: vi
		.fn()
		.mockReturnValue(`${ROOT}/.swarm/curator-summary.json`),
}));
vi.mock('../../src/hooks/knowledge-store', () => ({
	readKnowledge: vi.fn().mockResolvedValue([]),
	appendKnowledge: vi.fn().mockResolvedValue(undefined),
	rewriteKnowledge: vi.fn().mockResolvedValue(undefined),
	resolveSwarmKnowledgePath: vi
		.fn()
		.mockReturnValue(`${ROOT}/.swarm/knowledge.jsonl`),
	enforceKnowledgeCap: async () => {},
	sweepAgedEntries: async () => {},
	sweepStaleTodos: async () => {},
	bumpKnowledgeConfidenceBatch: async () => {},
	transactFile: async (
		_filePath: string,
		_read: (filePath: string) => Promise<unknown>,
		_write: (filePath: string, data: unknown) => Promise<void>,
		mutate: (data: unknown) => unknown,
	) => {
		mutate({ summary: null, dirty: false });
		return true;
	},
}));
vi.mock('../../src/background/event-bus', () => ({
	getGlobalEventBus: vi.fn().mockReturnValue({ publish: vi.fn() }),
}));

const defaultConfig: CuratorConfig = CuratorConfigSchema.parse({});
const defaultTransactFile = _internals.transactFile;

const transactFileStub = async (
	_filePath: string,
	_read: (filePath: string) => Promise<unknown>,
	_write: (filePath: string, data: unknown) => Promise<void>,
	mutate: (data: unknown) => unknown,
): Promise<boolean> => {
	mutate({ summary: null, dirty: false });
	return true;
};

describe('curator LLM delegation', () => {
	beforeEach(() => {
		_internals.transactFile =
			transactFileStub as typeof _internals.transactFile;
	});
	afterEach(() => {
		_internals.transactFile = defaultTransactFile;
	});

	test('runCuratorPhase invokes llmDelegate in CURATOR_PHASE mode', async () => {
		const delegate: CuratorLLMDelegate = vi
			.fn()
			.mockResolvedValue(
				'OBSERVATIONS:\n- new candidate: good lesson with enough durable detail\n',
			);
		const result = await runCuratorPhase(
			ROOT,
			1,
			['coder', 'reviewer'],
			defaultConfig,
			{},
			delegate,
		);
		expect(delegate).toHaveBeenCalledTimes(1);
		expect(result.knowledge_recommendations.length).toBeGreaterThanOrEqual(1);
	});

	test('runCuratorInit invokes llmDelegate in CURATOR_INIT mode', async () => {
		const delegate: CuratorLLMDelegate = vi
			.fn()
			.mockResolvedValue('BRIEFING:\nSome analysis\n');
		const result = await runCuratorInit(ROOT, defaultConfig, delegate);
		expect(delegate).toHaveBeenCalledTimes(1);
		expect(result.briefing).toContain('LLM-Enhanced Analysis');
	});

	test('LLM failure falls back to data-only mode with warning', async () => {
		const delegate: CuratorLLMDelegate = vi
			.fn()
			.mockRejectedValue(new Error('LLM_ERROR'));
		const result = await runCuratorPhase(
			ROOT,
			1,
			['coder'],
			defaultConfig,
			{},
			delegate,
		);
		expect(delegate).toHaveBeenCalledTimes(1);
		expect(result.knowledge_recommendations).toEqual([]);
		expect(result.summary_updated).toBe(true);
	});

	test('curator enabled by default', () => {
		const config = CuratorConfigSchema.parse({});
		expect(config.enabled).toBe(true);
	});

	test('parseKnowledgeRecommendations parses promote actions', () => {
		const output =
			'OBSERVATIONS:\n- new candidate: good lesson with enough durable detail\n- entry 550e8400-e29b-41d4-a716-446655440000 appears stale: outdated\n';
		const recs = parseKnowledgeRecommendations(output);
		expect(recs).toHaveLength(2);
		expect(recs[0].action).toBe('promote');
		expect(recs[1].action).toBe('archive');
	});

	test('parseKnowledgeRecommendations returns empty for no section', () => {
		const recs = parseKnowledgeRecommendations(
			'No knowledge updates section here',
		);
		expect(recs).toHaveLength(0);
	});
});
