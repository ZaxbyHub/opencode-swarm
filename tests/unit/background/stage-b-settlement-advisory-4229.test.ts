/**
 * Issue #4229 (plan C.1 / C.2): the refusal advisories of the Stage-B
 * settlement-advance loop, route-receipt reasons.
 *
 * Pins:
 *  - the exact ROUTE_RECEIPT_INCOMPLETE text: the dedupe key carries the
 *    sorted unbound slot ids, the body is conditional and non-imperative
 *    ("still running, wait" before "dispatch");
 *  - dedupe: an identical second refusal queues nothing new, while a refusal
 *    naming a different unbound slot set queues a second advisory;
 *  - no advisory on a normal partial settlement (a required gate class not yet
 *    durable) and none on a settlement that advances;
 *  - a blocked completion decision keys on its ROUTE_RECEIPT_* code.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { _test_exports } from '../../../src/background/stage-b-gates';
import { markStageBRouteRequired, swarmState } from '../../../src/state';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
	durableState4229,
	type Fixture4229,
	HEAD,
	liveState4229,
	persistReceipt4229,
	settle4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

const PREFIX = '[stageb-settlement-refused:';

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-advisory-4229-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

function refusalAdvisories(): string[] {
	const session = swarmState.agentSessions.get(HEAD);
	return (session?.pendingAdvisoryMessages ?? []).filter((message) =>
		message.startsWith(PREFIX),
	);
}

function incompleteText(agent: string, slots: string[]): string {
	return (
		`[stageb-settlement-refused:ROUTE_RECEIPT_INCOMPLETE:${TASK}:${slots.join(':')}] ` +
		`Stage-B ${agent} verdict for task ${TASK} is recorded, but route slot(s) ${slots.join(', ')} ` +
		'have no settled evidence, so the task stays at reviewer_run. If a dispatch for those ' +
		'slot(s) is still running, wait for it; a completed dispatch advances the task. ' +
		'If none is running, dispatch the named slot(s).'
	);
}

describe('#4229 settlement advisories: ROUTE_RECEIPT_INCOMPLETE', () => {
	test('a stranded settlement queues the exact conditional advisory, keyed by its unbound slots', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 2);
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'test_engineer', 'adv-te1');
		// Partial settlement (the reviewer gate is not durable yet): no advisory.
		expect(refusalAdvisories()).toEqual([]);

		await settle4229(directory, 'reviewer', 'adv-rv');

		expect(refusalAdvisories()).toEqual([
			incompleteText('reviewer', [`${TASK}:test_engineer:2`]),
		]);
		expect(liveState4229()).not.toBe('tests_run');
	});

	test('an identical second refusal is deduped; a different unbound slot set queues a second advisory', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 3);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'adv3-te1');
		await settle4229(directory, 'reviewer', 'adv3-rv');
		const first = incompleteText('reviewer', [
			`${TASK}:test_engineer:2`,
			`${TASK}:test_engineer:3`,
		]);
		expect(refusalAdvisories()).toEqual([first]);

		// The same settlement replayed: the same stranded slot set, deduped.
		_test_exports.applyStageBStateCompletion(
			TASK,
			'reviewer',
			HEAD,
			false,
			directory,
			'adv3-rv',
			'child-adv3-rv',
			1,
		);
		expect(refusalAdvisories()).toEqual([first]);

		// A second TE slot settles: a different (smaller) unbound set surfaces.
		await settle4229(directory, 'test_engineer', 'adv3-te2');
		const secondTe = swarmState.agentSessions
			.get(HEAD)!
			.stageBRouteEvidence?.get(TASK)
			?.find((entry) => entry.callId === 'adv3-te2')?.identity;
		const remaining = [
			`${TASK}:test_engineer:2`,
			`${TASK}:test_engineer:3`,
		].filter((slot) => slot !== secondTe);
		expect(remaining).toHaveLength(1);
		expect(refusalAdvisories()).toEqual([
			first,
			incompleteText('test_engineer', remaining),
		]);
	});

	test('no advisory on a partial settlement with the reviewer gate missing', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 1);
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'test_engineer', 'adv-partial-te');

		expect(liveState4229()).not.toBe('tests_run');
		expect(refusalAdvisories()).toEqual([]);
	});

	test('no advisory when the settlement advances the task', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 1);
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'test_engineer', 'adv-ok-te');
		await settle4229(directory, 'reviewer', 'adv-ok-rv');

		expect(await durableState4229(directory)).toBe('tests_run');
		expect(liveState4229()).toBe('tests_run');
		expect(refusalAdvisories()).toEqual([]);
	});
});

describe('#4229 settlement advisories: blocked completion decision', () => {
	test('ROUTE_RECEIPT_MISSING keys on its reason code and names the next action', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		markStageBRouteRequired(swarmState.agentSessions.get(HEAD)!, TASK);

		_test_exports.applyStageBStateCompletion(
			TASK,
			'test_engineer',
			HEAD,
			false,
			directory,
			'adv-blocked-te',
			'child-adv-blocked-te',
			1,
		);

		const advisories = refusalAdvisories();
		expect(advisories).toHaveLength(1);
		const [message] = advisories;
		expect(
			message.startsWith(
				`[stageb-settlement-refused:ROUTE_RECEIPT_MISSING:${TASK}] Stage-B test_engineer settlement for task ${TASK} was refused (ROUTE_RECEIPT_MISSING): route receipt blocked: `,
			),
		).toBe(true);
		expect(
			message.endsWith(
				'Next action: re-dispatch Stage B or repair the route receipt.',
			),
		).toBe(true);
	});
});
