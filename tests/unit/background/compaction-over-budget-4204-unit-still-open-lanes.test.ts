/**
 * #4204 — the sweep of a settlement has a time limit, so an abort or a
 * completion can clear the gate while lanes are still open in the rows. These
 * cases use a limit of 0: every sweep closes exactly one row.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from 'bun:test';
import * as nodeFs from 'node:fs';
import { handleAbortPrWorkflowCommand } from '../../../src/commands/abort-pr-workflow.js';
import {
	activatePrWorkflow,
	_test_exports as gate,
	type PrWorkflowCompletionStatus,
	readPrWorkflowGateState,
	reportStillOpenPrWorkflowLanes,
} from '../../../src/hooks/pr-workflow-gate.js';
import { handleStatusCommand } from '../../../src/services/status-service.js';
import {
	abort_pr_workflow,
	executeAbortPrWorkflow,
} from '../../../src/tools/abort-pr-workflow.js';
import {
	complete_pr_workflow,
	_internals as completeTool,
	executeCompletePrWorkflow,
} from '../../../src/tools/complete-pr-workflow.js';
import {
	backdatePrWorkflowLane,
	laneStatusOnDisk,
	recordOpenPrWorkflowLane,
	STALE_LANE_AGE_MS,
} from '../../helpers/pr-workflow-lane-fixtures.js';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import {
	createPublicationFixture,
	type PublicationFixture,
} from '../hooks/pr-workflow-publication.test-fixtures.js';
import {
	getProjectDb,
	makeStore,
	NOW,
	pd,
	putRows,
	type Rec,
	restoreNow,
	setNow,
	swarmPath,
} from './_compaction-over-budget-4204-helpers';
import { dispatch } from './_compaction-over-budget-4204-row-limit';

const SESSION = 'sess-open';
const LANES = ['c-1', 'c-2', 'c-3'];
const store = makeStore('swarm-bg-4204-lanes-');
const { lockedSweepBudgetMs } = pd._internals;
const gateSeams = { ...gate };
const { completePrWorkflow } = completeTool;

beforeEach(() => {
	store.reset();
	setNow(NOW);
	gate.resetTrackedStateCache();
	gate.resolveCurrentGitHead = () => 'abc123';
	gate.resolveCurrentGitHeadAsync = async () => 'abc123';
	gate.resolveIsWorkingTreeClean = () => true;
	gate.resolveIsWorkingTreeCleanAsync = async () => true;
	gate.getSessionOps = () => null;
	pd._internals.lockedSweepBudgetMs = 0;
});
afterEach(() => {
	pd._internals.lockedSweepBudgetMs = lockedSweepBudgetMs;
	completeTool.completePrWorkflow = completePrWorkflow;
	Object.assign(gate, gateSeams);
	gate.resetTrackedStateCache();
	restoreNow();
});
afterAll(store.dispose);

async function staleLanes(dir: string, ids = LANES): Promise<void> {
	for (const [index, id] of ids.entries()) {
		await recordOpenPrWorkflowLane(dir, SESSION, `lane-${id}`, id);
		await backdatePrWorkflowLane(dir, id, STALE_LANE_AGE_MS + 1_000 - index);
	}
}
async function staleLanesUnderGate(ids = LANES): Promise<string> {
	await activatePrWorkflow(store.dir, SESSION, 'PR_REVIEW');
	await staleLanes(store.dir, ids);
	return store.dir;
}
const open = (dir: string, ids = LANES) =>
	ids.filter((id) => laneStatusOnDisk(dir, id) === 'pending');

function stillOpenEvents(dir: string): Array<Record<string, unknown>> {
	const file = swarmPath(dir, 'events.jsonl');
	if (!nodeFs.existsSync(file)) return [];
	return nodeFs
		.readFileSync(file, 'utf-8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((event) => event.type === 'pr_workflow_lanes_still_open');
}

const abortCommand = (dir: string) =>
	handleAbortPrWorkflowCommand(dir, ['PR_REVIEW', 'wedged'], SESSION);
const tool = async (dir: string, args: Record<string, unknown>) =>
	JSON.parse(await executeAbortPrWorkflow(args, dir, { sessionID: SESSION }));
const abortTool = (dir: string) =>
	tool(dir, { kind: 'recovery', reason: 'lanes are long dead' });
async function completeCall(dir: string, status: PrWorkflowCompletionStatus) {
	completeTool.completePrWorkflow = async () => status;
	return JSON.parse(
		await executeCompletePrWorkflow(
			{ mode: 'PR_REVIEW', pr_head_sha: 'abc123', report_verdict: 'APPROVE' },
			dir,
			{ sessionID: SESSION },
		),
	);
}

/** Everything the operator needs in the text: which lanes, and what to run. */
function expectNames(text: string, ids: readonly string[]): void {
	expect(text).toContain(
		`${ids.length} PR workflow delegation record(s) for this session are still open (correlationId: ${ids.join(', ')})`,
	);
	expect(text).toContain('Run /swarm status');
	expect(text).toContain('hooks.background_subagents');
}

describe('#4204 lanes that the settlement sweep did not reach', () => {
	it('a force abort clears the gate and names them in its output and one event', async () => {
		const dir = await staleLanesUnderGate();

		const output = await abortCommand(dir);

		expect(await readPrWorkflowGateState(dir, SESSION)).toBeNull();
		const left = open(dir);
		expect(left).toEqual(['c-2', 'c-3']);
		expect(output).toContain('Aborted active PR_REVIEW mechanical gate');
		expect(output.split('WARNING:')).toHaveLength(2);
		expectNames(output, left);
		const events = stillOpenEvents(dir);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			sessionID: SESSION,
			mode: 'PR_REVIEW',
			trigger: 'abort',
			stillOpenLaneCount: 2,
			stillOpenLanes: left,
		});
		expectNames(String(events[0].disclosure), left);
	});

	it('a recovery abort names them in its tool result, though it calls them settled', async () => {
		const dir = await staleLanesUnderGate();

		const result = await abortTool(dir);

		expect(result.success).toBe(true);
		expect(result.presumed_stale_lanes).toHaveLength(3);
		expect(result.still_open_lanes).toEqual(['c-2', 'c-3']);
		expectNames(result.still_open_lanes_disclosure, ['c-2', 'c-3']);
		expect(stillOpenEvents(dir)).toHaveLength(1);
		expect(abort_pr_workflow.description).toContain('still_open_lanes');
	});

	it('a completion names them after the clear, and not while the gate stands', async () => {
		const dir = store.dir;
		await staleLanes(dir, [...LANES, 'c-4']);

		const blocked = await completeCall(dir, 'ready-to-publish');
		expect(blocked.gate_cleared).toBe(false);
		expect(blocked).not.toHaveProperty('still_open_lanes');
		expect(stillOpenEvents(dir)).toEqual([]);

		const left = open(dir, [...LANES, 'c-4']).slice(1);
		const result = await completeCall(dir, 'completed');
		expect(result.gate_cleared).toBe(true);
		expect(left.length).toBeGreaterThan(0);
		expect(open(dir, [...LANES, 'c-4'])).toEqual(left);
		expect(result.still_open_lanes).toEqual(left);
		expectNames(result.still_open_lanes_disclosure, left);
		expect(stillOpenEvents(dir)).toMatchObject([
			{ trigger: 'completion', stillOpenLanes: left },
		]);
		expect(complete_pr_workflow.description).toContain('still_open_lanes');
	});

	it('nothing is said when the sweep reached every lane', async () => {
		pd._internals.lockedSweepBudgetMs = lockedSweepBudgetMs;
		const dir = await staleLanesUnderGate();
		const output = await abortCommand(dir);
		expect(open(dir)).toEqual([]);
		expect(output).toContain('Aborted active PR_REVIEW');
		expect(output).not.toContain('WARNING');

		await activatePrWorkflow(dir, SESSION, 'PR_REVIEW');
		const viaTool = await abortTool(dir);
		expect(viaTool.success).toBe(true);
		const completed = await completeCall(dir, 'completed');
		for (const result of [viaTool, completed]) {
			expect(result).not.toHaveProperty('still_open_lanes');
			expect(result).not.toHaveProperty('still_open_lanes_disclosure');
		}
		expect(stillOpenEvents(dir)).toEqual([]);
	});

	it('rows that cannot be read are reported as unknown, not as zero lanes', () => {
		putRows(store.dir, [
			{ correlationId: 'drift', status: 'pending', generation: 1 } as Rec,
		]);

		const report = reportStillOpenPrWorkflowLanes(store.dir, {
			sessionID: SESSION,
			mode: 'PR_REVIEW',
			trigger: 'abort',
		});

		expect(report.laneIds).toEqual([]);
		expect(report.disclosure).toContain('is UNKNOWN');
		const [event] = stillOpenEvents(store.dir);
		expect(event.laneStateUnknown).toBe(true);
		expect(event).not.toHaveProperty('stillOpenLaneCount');
	});

	it('an event that cannot be written does not hide the lanes', async () => {
		const dir = store.dir;
		await staleLanes(dir);
		nodeFs.mkdirSync(swarmPath(dir, 'events.jsonl'), { recursive: true });
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(
				reportStillOpenPrWorkflowLanes(dir, {
					sessionID: SESSION,
					mode: 'PR_REVIEW',
					trigger: 'abort',
				}).laneIds,
			).toEqual(LANES);
		} finally {
			warn.mockRestore();
		}
	});
});

describe('#4204 the advice in the text', () => {
	const status = (dir: string, options?: { backgroundSubagents?: boolean }) =>
		handleStatusCommand(dir, {}, SESSION, options);

	it('repeated /swarm status closes the lanes while background tracking is on', async () => {
		const dir = await staleLanesUnderGate();
		await abortCommand(dir);

		const seen: string[][] = [];
		for (let run = 0; run < 2; run++) {
			await status(dir, { backgroundSubagents: true });
			seen.push(open(dir));
		}
		expect(seen).toEqual([['c-3'], []]);
	});

	it('with tracking off it does not, but the next background delegation does', async () => {
		const dir = await staleLanesUnderGate(['c-1', 'c-2']);
		await abortCommand(dir);

		await status(dir);
		expect(open(dir)).toEqual(['c-2']);

		expect(await dispatch(dir, 'new-1')).toBe(true);
		expect(open(dir)).toEqual([]);
	});
});

describe('#4204 an armed publication', () => {
	let fixture: PublicationFixture;
	beforeEach(async () => {
		// The fixture walks its ladder on the real clock.
		restoreNow();
		pd._internals.lockedSweepBudgetMs = lockedSweepBudgetMs;
		fixture = await createPublicationFixture();
		await fixture.prepareArmedGeneration(SESSION);
		await staleLanes(fixture.directory);
		pd._internals.lockedSweepBudgetMs = 0;
	});
	afterEach(() => fixture.teardown());

	const cancel = () =>
		handleAbortPrWorkflowCommand(
			fixture.directory,
			['PR_FEEDBACK', '--cancel-publication', 'operator', 'stops', 'it'],
			SESSION,
		);

	it('a cancellation names the open lanes', async () => {
		const output = await cancel();
		const left = open(fixture.directory);
		expect(left.length).toBeGreaterThan(0);
		expect(output).toContain('cancelled_without_publication');
		expectNames(output, left);
		expect(stillOpenEvents(fixture.directory)).toHaveLength(1);
	});

	it('a cancellation names them also when the gate state is already gone', async () => {
		safeRmRecursive(fixture.fixtureStatePath(SESSION));
		getProjectDb(fixture.directory).run(
			"DELETE FROM coordination_state WHERE namespace LIKE 'pr-workflow.state:%'",
		);
		gate.resetTrackedStateCache();
		const result = await tool(fixture.directory, {
			kind: 'cancel-publication',
			cancel_publication: true,
			reason: 'the operator stops it',
		});
		const left = open(fixture.directory);
		// This path runs no sweep at all: all three are open.
		expect(left).toEqual(LANES);
		expect(result.still_open_lanes).toEqual(LANES);
		expectNames(result.still_open_lanes_disclosure, LANES);
	});

	it('an armed recovery keeps the gate and says nothing; the abort that clears it does', async () => {
		const dir = fixture.directory;
		const state = await readPrWorkflowGateState(dir, SESSION);
		const recovered = await tool(dir, {
			kind: 'armed_recovery',
			reason: 'the revision moved',
			armed_recovery: {
				pr_head_sha: state?.prHeadSha,
				revision_digest: state?.prFeedbackReadyToPublish?.revisionDigest,
				generation: state?.revision,
				...(state?.prReviewBaseSha ? { base_sha: state.prReviewBaseSha } : {}),
				...(state?.workflowInstanceId
					? { workflow_instance_id: state.workflowInstanceId }
					: {}),
			},
		});
		expect(recovered).toMatchObject({ success: true, gate_preserved: true });
		expect(recovered).not.toHaveProperty('still_open_lanes');
		expect(await readPrWorkflowGateState(dir, SESSION)).not.toBeNull();
		expect(open(dir).length).toBeGreaterThan(1);
		expect(stillOpenEvents(dir)).toEqual([]);

		const aborted = await abortTool(dir);
		expect(aborted.gate_cleared).toBe(true);
		expect(open(dir).length).toBeGreaterThan(0);
		expect(aborted.still_open_lanes).toEqual(open(dir));
		expect(stillOpenEvents(dir)).toHaveLength(1);
	});
});
