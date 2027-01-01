import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
	type CloseStageContext,
	_internals as closeInternals,
	closeReceiptLifecycleInternals,
	runFinalizeStage,
} from '../../../src/commands/close.js';
import { KnowledgeConfigSchema } from '../../../src/config/schema.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const realClosePlanTerminalState = closeInternals.closePlanTerminalState;
const realCurateAndStoreSwarm = closeInternals.curateAndStoreSwarm;
const realCreateCuratorLLMDelegate = closeInternals.createCuratorLLMDelegate;
const realRunCuratorPostMortem = closeInternals.runCuratorPostMortem;
const realRecordPhaseCloseIntent =
	closeReceiptLifecycleInternals.recordPhaseCloseIntent;
const realReconcilePhaseClose =
	closeReceiptLifecycleInternals.reconcilePhaseClose;

let directory: string;

function makeContext(): CloseStageContext {
	const phases = [
		{
			id: 1,
			name: 'Research',
			status: 'pending' as const,
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'pending' as const,
					size: 'small' as const,
					description: 'Research task',
					depends: [],
					files_touched: [],
				},
			],
		},
		{
			id: 2,
			name: 'Canonical implementation',
			status: 'in_progress' as const,
			tasks: [
				{
					id: '2.1',
					phase: 2,
					status: 'in_progress' as const,
					size: 'small' as const,
					description: 'Implementation task',
					depends: [],
					files_touched: [],
				},
			],
		},
	];
	return {
		directory,
		swarmDir: path.join(directory, '.swarm'),
		planData: {
			title: 'Receipt lifecycle',
			schema_version: '1.0.0',
			current_phase: 2,
			phases,
		},
		planExists: true,
		planAlreadyDone: false,
		config: KnowledgeConfigSchema.parse({ enabled: true, hive_enabled: false }),
		projectName: 'Receipt lifecycle',
		warnings: [],
		closedPhases: [],
		closedTasks: [],
		sessionStart: undefined,
		isForced: false,
		runSkillReview: false,
		options: {},
		phases,
		inProgressPhases: [],
		curationSucceeded: false,
		curationResult: undefined,
		allLessons: [],
		explicitLessons: [],
		retroLessons: [],
		knowledgeSkillHint: '',
		skillReviewSummary: '',
		postMortemSummary: '',
		sessionReflection: undefined,
		hivePromoted: 0,
		sessionKnowledgeCreated: 0,
		fallbackKnowledgeCreated: 0,
		dedupDropped: 0,
		dedupAvailable: true,
		retroLessonTotal: 0,
		fullAuto: false,
		originalStatuses: new Map(),
		guaranteeResult: { closedPhaseIds: [], closedTaskIds: [] },
		archiveResult: '',
		archivedFileCount: 0,
		archivedActiveStateFiles: new Set(),
		archivedActiveStateDirs: new Set(),
		archiveFailureReasons: new Map(),
		archiveResults: [],
		archiveStageFailed: false,
		timestamp: '',
		archiveDir: '',
		archiveSuffix: '',
		args: [],
	};
}

beforeEach(() => {
	directory = canonicalMkdtemp('close-receipt-lifecycle-');
	mkdirSync(path.join(directory, '.swarm'));
	closeInternals.curateAndStoreSwarm = mock(async () => ({
		stored: 0,
	})) as never;
	closeInternals.createCuratorLLMDelegate = mock(() => null) as never;
	closeInternals.runCuratorPostMortem = mock(async () => ({
		success: true,
		summary: '',
		warnings: [],
	})) as never;
});

afterEach(() => {
	closeInternals.closePlanTerminalState = realClosePlanTerminalState;
	closeInternals.curateAndStoreSwarm = realCurateAndStoreSwarm;
	closeInternals.createCuratorLLMDelegate = realCreateCuratorLLMDelegate;
	closeInternals.runCuratorPostMortem = realRunCuratorPostMortem;
	closeReceiptLifecycleInternals.recordPhaseCloseIntent =
		realRecordPhaseCloseIntent;
	closeReceiptLifecycleInternals.reconcilePhaseClose = realReconcilePhaseClose;
	rmSync(directory, { recursive: true, force: true });
});

test('records canonical intents before durable plan close and reconciles afterward', async () => {
	const order: string[] = [];
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(
		async (_directory, phase) => {
			order.push(`intent:${phase}`);
			return { ok: true, event_id: 'intent' } as never;
		},
	);
	closeInternals.closePlanTerminalState = mock(async () => {
		order.push('plan');
	}) as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = mock(
		async (_directory, phase) => {
			order.push(`closed:${phase}`);
			return { ok: true, reconciled: true };
		},
	);

	await runFinalizeStage(makeContext());

	expect(order).toEqual([
		'intent:Phase 1: Research [PENDING]',
		'intent:Phase 2: Canonical implementation [IN PROGRESS]',
		'plan',
		'closed:Phase 1: Research [PENDING]',
		'closed:Phase 2: Canonical implementation [IN PROGRESS]',
	]);
});

test('warns about child closes that did not fit in the receipt journal', async () => {
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(
		async () => ({ ok: true, event_id: 'intent' }) as never,
	);
	closeInternals.closePlanTerminalState = mock(async () => {}) as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = mock(
		async (_directory, phase: string) => ({
			ok: true as const,
			reconciled: true,
			...(phase.startsWith('Phase 2') ? { skipped_child_closes: 3 } : {}),
		}),
	);
	const ctx = makeContext();

	await runFinalizeStage(ctx);

	expect(ctx.warnings).toEqual([
		'The receipt journal is full: 3 phase close(s) for delegated child sessions of phase 2 were not recorded, so their critical receipts stay in the journal. repair_knowledge_receipt_ledger can make room only if the journal holds history that it can move, and it does not move those receipts. They stay until the same session closes phase 2 again, in a later plan.',
	]);
	expect(ctx.terminalizationError).toBeUndefined();
});

test('does not reconcile phase_closed when durable plan persistence fails', async () => {
	const closed = mock(async () => ({ ok: true, reconciled: true }));
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(
		async () => ({ ok: true, event_id: 'intent' }) as never,
	);
	closeInternals.closePlanTerminalState = mock(async () => {
		throw new Error('disk unavailable');
	}) as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = closed;
	const ctx = makeContext();

	await runFinalizeStage(ctx);

	expect(closed).not.toHaveBeenCalled();
	expect(ctx.warnings).toContain(
		'Failed to persist terminal plan state: disk unavailable',
	);
});

test('terminalizes a plan when no receipt lifecycle exists to close', async () => {
	const persist = mock(async () => {});
	const reconcile = mock(async () => ({
		ok: true,
		reconciled: false,
	}));
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(async () => ({
		ok: false,
		code: 'trace_not_found',
		detail: 'no exact receipt lifecycle scope exists for phase closure',
	})) as never;
	closeInternals.closePlanTerminalState = persist as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = reconcile;
	const ctx = makeContext();

	await runFinalizeStage(ctx);

	expect(persist).toHaveBeenCalledTimes(1);
	expect(reconcile).not.toHaveBeenCalled();
	expect(ctx.warnings).toEqual([]);
});

test('hard-stops finalize when receipt phase-close intent fails ambiguously', async () => {
	const persist = mock(async () => {});
	const reconcile = mock(async () => ({
		ok: true,
		reconciled: true,
	}));
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(async () => ({
		ok: false,
		code: 'store_unavailable',
		detail:
			'receipt lifecycle scope is ambiguous without an exact session identity',
	})) as never;
	closeInternals.closePlanTerminalState = persist as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = reconcile;
	const ctx = makeContext();

	await runFinalizeStage(ctx);

	expect(persist).not.toHaveBeenCalled();
	expect(reconcile).not.toHaveBeenCalled();
	expect(ctx.terminalizationError).toContain(
		'Receipt phase-close intent failed for phase 1',
	);
	expect(ctx.warnings).toContain(
		'Receipt phase-close intent failed for phase 1: receipt lifecycle scope is ambiguous without an exact session identity. Plan terminalization was not attempted.',
	);
});

test('hard-stops finalize when receipt phase-close reconciliation fails', async () => {
	const reconcile = mock(async (_directory, phase: string) => {
		if (phase.startsWith('Phase 2')) {
			return {
				ok: false,
				code: 'store_unavailable',
				detail: 'receipt archive contains an invalid authoritative summary',
			};
		}
		return { ok: true, reconciled: true };
	});
	closeReceiptLifecycleInternals.recordPhaseCloseIntent = mock(
		async () => ({ ok: true, event_id: 'intent' }) as never,
	);
	closeInternals.closePlanTerminalState = mock(async () => {}) as never;
	closeReceiptLifecycleInternals.reconcilePhaseClose = reconcile;
	const ctx = makeContext();

	await runFinalizeStage(ctx);

	expect(reconcile).toHaveBeenCalledTimes(2);
	expect(ctx.terminalizationError).toBe(
		'Receipt phase-close reconciliation failed for phase 2: receipt archive contains an invalid authoritative summary',
	);
	expect(ctx.warnings).toContain(
		'Receipt phase-close reconciliation failed for phase 2: receipt archive contains an invalid authoritative summary',
	);
});
