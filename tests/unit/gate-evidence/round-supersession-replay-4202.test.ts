/**
 * PR #4247 review F-3: a replay of an already-superseded coder dispatch
 * (A, then B, then A again) must leave round B open and the ring untouched,
 * so B's real completion is still admitted.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
	ev,
	resealEvidence,
	snap,
	step,
	thrown,
	useEvidenceDir,
} from './_audit-fixtures-4233';

const dispatch = (id: string) =>
	ev({ type: 'dispatch_attempted', agentType: 'coder' }, id);

describe('replay of a superseded coder dispatch (reducer)', () => {
	test('dispatch A, B, then a replay of A keeps B open and the ring [A]', () => {
		const afterB = step(
			step(snap('idle'), dispatch('coder:call-A')),
			dispatch('coder:call-B'),
		);
		expect(afterB.supersededCoderDispatchIds).toEqual(['coder:call-A']);

		const replayed = step(afterB, dispatch('coder:call-A'));
		expect(replayed.openCoderDispatchId).toBe('coder:call-B');
		expect(replayed.supersededCoderDispatchIds).toEqual(['coder:call-A']);
	});

	test('B settles after the replay of A', () => {
		const afterB = step(
			step(snap('idle'), dispatch('coder:call-A')),
			dispatch('coder:call-B'),
		);
		const replayed = step(afterB, dispatch('coder:call-A'));
		const settled = step(
			replayed,
			ev(
				{
					type: 'accepted_mutation',
					agentType: 'coder',
					context: { settlesCoderDispatchId: 'coder:call-B' },
				},
				'background-coder:b1',
			),
		);
		expect(settled.openCoderDispatchId).toBeUndefined();
	});

	test('a replay on a terminal task is still refused as TASK_WORKFLOW_TERMINAL', () => {
		const complete = snap('complete', {
			openCoderDispatchId: undefined,
			supersededCoderDispatchIds: ['coder:call-A'],
		});
		expect(
			thrown(() => step(complete, dispatch('coder:call-A'))).message,
		).toContain('TASK_WORKFLOW_TERMINAL');
	});
});

describe('replay of a superseded coder dispatch (evidence file)', () => {
	const fx = useEvidenceDir('round-supersession-replay-4202-');
	const { wf, t, bytes, raw, file } = fx;

	test('a replay on a terminal task is refused as TASK_WORKFLOW_TERMINAL, not swallowed', async () => {
		await t(
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:A', 0),
		);
		await t(
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:B', 0),
		);
		const evidence = raw();
		evidence.workflow.state = 'complete';
		fs.writeFileSync(file(), JSON.stringify(evidence));
		// #4240: re-seal the patched evidence pair so the reader accepts it.
		resealEvidence(fx.dir(), '1.1');
		const error = await t(
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:A', 0),
		).catch((e: unknown) => e as Error);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('TASK_WORKFLOW_TERMINAL');
	});

	test('B settles after A is replayed', async () => {
		await t(
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:A', 0),
		);
		await t(
			ev({ type: 'dispatch_attempted', agentType: 'coder' }, 'coder:B', 0),
		);
		const beforeReplay = bytes();
		await t(
			ev(
				{
					type: 'dispatch_attempted',
					agentType: 'coder',
					context: { testEngineerExempt: true },
				},
				'coder:A',
				0,
			),
		);
		// The replay leaves the evidence file byte-identical: no workflow,
		// required_gates or test_engineer_exempt change for the live round B.
		expect(bytes().equals(beforeReplay)).toBe(true);
		expect(wf().authoritative).toBeUndefined();
		expect(wf()).toMatchObject({
			openCoderDispatchId: 'coder:B',
			supersededCoderDispatchIds: ['coder:A'],
		});

		await t(
			ev(
				{
					type: 'accepted_mutation',
					agentType: 'coder',
					context: { settlesCoderDispatchId: 'coder:B' },
				},
				'background-coder:b1',
				0,
			),
		);
		expect(wf().openCoderDispatchId).toBeUndefined();

		expect(wf().supersededCoderDispatchIds).toEqual(['coder:A']);
	});
});
