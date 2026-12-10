import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as path from 'node:path';
import { _internals } from '../../../src/background/pr-event-subscribers.js';
import type { PrSubscriptionRecord } from '../../../src/background/pr-subscriptions.js';
import { acquirePrFeedbackBackgroundLease } from '../../../tests/helpers/pr-feedback-background-lease';
import { canonicalTmpDir } from '../../helpers/tmpdir.js';

const directory = path.join(canonicalTmpDir(), 'pr-event-readiness-gate');
const packageRoot = path.join(canonicalTmpDir(), 'pr-event-readiness-pkg');
let savedInternals: typeof _internals;
let session: { sessionID: string; pendingAdvisoryMessages: string[] };
let readGate: ReturnType<typeof mock>;
let activate: ReturnType<typeof mock>;
let enqueue: ReturnType<typeof mock>;
let readCancellation: ReturnType<typeof mock>;
let ensure: ReturnType<typeof mock>;
let releaseBackground: (() => void) | null = null;

function subscription(): PrSubscriptionRecord {
	return {
		correlationId: 'sess1::owner/repo::42',
		sessionID: 'sess1',
		prNumber: 42,
		repoFullName: 'owner/repo',
		prUrl: 'https://github.com/owner/repo/pull/42',
		lastCheckedAt: 940_000,
		isWatching: true,
		hasUnaddressedEvents: false,
		status: 'active',
		createdAt: 880_000,
		updatedAt: 940_000,
		errorCount: 0,
	};
}

function config(overrides: Record<string, unknown> = {}) {
	return {
		notify_ci_failure: true,
		notify_new_comments: true,
		notify_merge_conflict: true,
		auto_pr_feedback: true,
		...overrides,
	};
}

function event(type = 'pr.ci.failed') {
	return {
		type,
		payload: {
			prNumber: 42,
			repoFullName: 'owner/repo',
			prUrl: 'https://github.com/owner/repo/pull/42',
			checkName: 'ci/build',
			checkState: 'failure',
		},
	};
}

beforeEach(async () => {
	releaseBackground = await acquirePrFeedbackBackgroundLease();
	savedInternals = { ..._internals };
	session = { sessionID: 'sess1', pendingAdvisoryMessages: [] };
	readGate = mock(async () => null);
	activate = mock(async () => ({ mode: 'PR_FEEDBACK' as const }));
	enqueue = mock(async () => undefined);
	readCancellation = mock(async () => ({
		cancelled: false,
		unavailable: false,
	}));
	_internals.listActive = mock(async () => [subscription()]);
	_internals.getAgentSession = mock(() => session as never);
	_internals.readPrWorkflowGateState =
		readGate as typeof _internals.readPrWorkflowGateState;
	_internals.readPrFeedbackLoopCancellation =
		readCancellation as typeof _internals.readPrFeedbackLoopCancellation;
	_internals.activatePrWorkflow =
		activate as typeof _internals.activatePrWorkflow;
	_internals.enqueuePrFeedbackMonitorEvent =
		enqueue as typeof _internals.enqueuePrFeedbackMonitorEvent;
	_internals.isPrEventDeliveryRegistered = () => false;
	_internals.scheduleClearUnaddressed = () => undefined;
	_internals.log = () => undefined;
	ensure = mock(async () => ({
		status: 'ready' as const,
		path: 'x',
	}));
	_internals.ensureBundledWorkflowReady =
		ensure as typeof _internals.ensureBundledWorkflowReady;
});

afterEach(() => {
	try {
		Object.assign(_internals, savedInternals);
	} finally {
		releaseBackground?.();
		releaseBackground = null;
	}
});

describe('background PR_FEEDBACK emission readiness gate', () => {
	test('ready workflow: the MODE signal is emitted and the gate asked for swarm-pr-feedback', async () => {
		await _internals.handlePrEvent(event(), directory, config(), packageRoot);

		expect(ensure).toHaveBeenCalledTimes(1);
		expect(ensure.mock.calls[0]?.slice(0, 3)).toEqual([
			directory,
			packageRoot,
			'swarm-pr-feedback',
		]);
		expect(enqueue.mock.calls[0]?.[2]).toMatchObject({ authorized: true });
		expect(
			session.pendingAdvisoryMessages.some((m) =>
				m.includes('[MODE: PR_FEEDBACK'),
			),
		).toBe(true);
	});

	test('non-ready workflow: refusal text is delivered instead of the MODE signal and nothing is authorized', async () => {
		ensure = mock(async () => ({
			status: 'source-missing' as const,
			path: 'x',
		}));
		_internals.ensureBundledWorkflowReady =
			ensure as typeof _internals.ensureBundledWorkflowReady;

		await _internals.handlePrEvent(event(), directory, config(), packageRoot);

		expect(enqueue).not.toHaveBeenCalled();
		expect(session.pendingAdvisoryMessages).toHaveLength(1);
		const delivered = session.pendingAdvisoryMessages[0] ?? '';
		expect(delivered).not.toContain('[MODE:');
		expect(delivered).toContain(
			"Bundled workflow 'swarm-pr-feedback' is unavailable",
		);
		// No command ran on the background path: the text must say the
		// automatic feedback was NOT started and give the manual recovery,
		// never the slash-command "retry the command" wording.
		expect(delivered).toContain(
			'Automatic PR feedback was not started for this event',
		);
		expect(delivered).toContain(
			'`/swarm pr-feedback https://github.com/owner/repo/pull/42`',
		);
		expect(delivered).not.toContain('retry the command');
		// The cause-specific repair step survives on the background surface.
		expect(delivered).toContain(
			'Recovery: reinstall the complete package (npm or bun, or upgrade the tap formula), then run',
		);
	});

	test('no packageRoot: the gate is skipped (direct-call fallback)', async () => {
		await _internals.handlePrEvent(event(), directory, config());

		expect(ensure).not.toHaveBeenCalled();
		expect(
			session.pendingAdvisoryMessages.some((m) =>
				m.includes('[MODE: PR_FEEDBACK'),
			),
		).toBe(true);
	});
});
