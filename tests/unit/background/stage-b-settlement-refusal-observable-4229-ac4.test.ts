/**
 * Issue #4229 AC4 (frozen acceptance check C4, observability of refusals).
 *
 * WHEN the background settlement-advance loop refuses an advance, the system
 * must record an observable beyond a log line, naming the task, the agent and
 * the refusal reason. Fix-agnostic: either observable satisfies a leg —
 *  1. a NEW session advisory (the `pushAdvisory` queue,
 *     `session.pendingAdvisoryMessages`, the mechanism the foreground's
 *     warnStageBSettlementDropped already uses) in any live session, or
 *  2. a NEW or CHANGED durable record under `.swarm/` (one line of a
 *     line-oriented file, or one whole `.json` file) that names all three.
 * Both surfaces are diffed against a snapshot taken immediately before the
 * refused settlement, so pre-existing evidence that already names the task
 * and agent cannot satisfy the check.
 *
 * Legs (the refusal each leg triggers is asserted as a precondition):
 *  - route receipt blocked: the session requires the versioned route contract
 *    for the task (markStageBRouteRequired) but no receipt is persisted, so
 *    the loop's TE completion decision is ROUTE_RECEIPT_MISSING and the
 *    completion is not admitted (the `route receipt blocked` logger.warn site
 *    of applyStageBStateCompletion). The leg enters the loop through the
 *    existing positional seam `_test_exports.applyStageBStateCompletion`
 *    (already used by stage-b-stale-rerecord-fence.test.ts and
 *    review-route-seams-3509.test.ts) with no prepared route, because the
 *    ingest path refuses the same shape at its own earlier site;
 *  - route incomplete: two TE slots, one settled; the reviewer settlement
 *    finds both verdicts durable but the route ROUTE_RECEIPT_INCOMPLETE.
 *
 * RED at base, GREEN after the fix: at base the blocked leg only calls
 * logger.warn and the incomplete leg records nothing at all (failure output:
 * the observable list Received is []).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _test_exports } from '../../../src/background/stage-b-gates';
import { markStageBRouteRequired, swarmState } from '../../../src/state';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
	completeRouteDecision4229,
	durableGates4229,
	type Fixture4229,
	HEAD,
	liveState4229,
	persistReceipt4229,
	settle4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-refusal-4229-ac4-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

interface ObservableSnapshot {
	advisories: Map<string, Set<string>>;
	files: Map<string, string>;
}

function hashFile(filePath: string): string {
	return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listSwarmFiles(directory: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) out.push(full);
		}
	};
	walk(path.join(directory, '.swarm'));
	return out.sort();
}

function snapshot(directory: string): ObservableSnapshot {
	const advisories = new Map<string, Set<string>>();
	for (const [id, session] of swarmState.agentSessions) {
		advisories.set(id, new Set(session.pendingAdvisoryMessages ?? []));
	}
	const files = new Map<string, string>();
	for (const file of listSwarmFiles(directory)) {
		files.set(file, hashFile(file));
	}
	return { advisories, files };
}

/** Records appearing after `before` that name the task, agent and reason. */
function newObservables(
	directory: string,
	before: ObservableSnapshot,
	agent: string,
	reason: RegExp,
): string[] {
	const names = (text: string): boolean =>
		text.includes(TASK) && text.includes(agent) && reason.test(text);
	const found: string[] = [];
	for (const [id, session] of swarmState.agentSessions) {
		const prior = before.advisories.get(id) ?? new Set<string>();
		for (const message of session.pendingAdvisoryMessages ?? []) {
			if (!prior.has(message) && names(message)) {
				found.push(`advisory:${id}:${message}`);
			}
		}
	}
	for (const file of listSwarmFiles(directory)) {
		if (before.files.get(file) === hashFile(file)) continue;
		const content = fs.readFileSync(file, 'utf8');
		const records = file.endsWith('.json') ? [content] : content.split('\n');
		for (const record of records) {
			if (names(record)) {
				found.push(`durable:${path.relative(directory, file)}:${record}`);
			}
		}
	}
	return found;
}

describe('#4229 AC4: a refused Stage-B advance is observable beyond a log line', () => {
	test('route receipt blocked (ROUTE_RECEIPT_MISSING) inside the settlement-advance loop records an advisory or durable event', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		// The session requires the versioned route contract for this task, so
		// the missing receipt is a blocked route, not the legacy-unrouted path.
		markStageBRouteRequired(swarmState.agentSessions.get(HEAD)!, TASK);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(false);
		expect(route.reason ?? '').toContain('ROUTE_RECEIPT_MISSING');

		const before = snapshot(directory);
		// The direct (recovery-caller) entry into the advance loop: no prepared
		// route, so the loop's own completion decision refuses (the
		// `route receipt blocked` logger.warn site of applyStageBStateCompletion).
		_test_exports.applyStageBStateCompletion(
			TASK,
			'test_engineer',
			HEAD,
			false,
			directory,
			'ac4-blocked-te',
			'child-ac4-blocked-te',
			1,
		);

		// The refusal happened: the completion was not admitted into the live
		// barrier.
		const session = swarmState.agentSessions.get(HEAD)!;
		expect(session.stageBCompletion?.get(TASK)?.has('test_engineer')).not.toBe(
			true,
		);

		const observed = newObservables(
			directory,
			before,
			'test_engineer',
			/ROUTE_RECEIPT_MISSING|route[ _-]?(receipt[ _-]?)?(blocked|missing)|receipt[ _-]?(blocked|missing)/i,
		);
		expect(observed).not.toEqual([]);
		expect(observed.length).toBeGreaterThan(0);
	});

	test('route incomplete (ROUTE_RECEIPT_INCOMPLETE) on the reviewer settlement records an advisory or durable event', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 2);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac4-inc-te');

		const before = snapshot(directory);
		await settle4229(directory, 'reviewer', 'ac4-inc-rv');

		// The refusal happened: both verdicts are durable, the route is
		// incomplete, and the task did not advance.
		expect(liveState4229()).not.toBe('tests_run');
		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(false);
		expect(route.reason ?? '').toContain('ROUTE_RECEIPT_INCOMPLETE');

		const observed = newObservables(
			directory,
			before,
			'reviewer',
			/ROUTE_RECEIPT_INCOMPLETE|route[ _-]?(receipt[ _-]?)?incomplete|incomplete[ _-]?route/i,
		);
		expect(observed).not.toEqual([]);
		expect(observed.length).toBeGreaterThan(0);
	});
});
