import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ensureAgentSession } from '../../../src/state';
import {
	emit,
	initTelemetry,
	noteTelemetrySessionProject,
	resetTelemetryForTesting,
	rotateTelemetryIfNeeded,
} from '../../../src/telemetry';

// =============================================================================
// Multi-project stream routing (telemetry misfiling regression suite)
// =============================================================================
//
// Field defect (2026-12-03): a single serve process hosting sessions for two
// project roots wrote EVERY emit into the LAST-initialized root's telemetry
// file — 4199 consumer-origin events (evidence locks, heartbeats, delegation
// telemetry) landed in the plugin repo's file while the consumer's own file
// went silent. Root cause: module-scoped single `_writeStream`; `initTelemetry`
// re-home captured the stream and ended the previous one.
//
// Fix under test: one bounded stream PER project root + emit-time routing
// (data.directory → session→root registry → default). The falsification proof
// (git-stash run on the pre-fix tree) fails AC1/AC2 exactly: every event lands
// in the last-initialized root's file regardless of directory/sessionId.
// =============================================================================

const drain = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

const telemetryPathOf = (root: string) =>
	path.join(root, '.swarm', 'telemetry.jsonl');

const linesOf = (root: string): string[] => {
	const p = telemetryPathOf(root);
	if (!fs.existsSync(p)) return [];
	return fs
		.readFileSync(p, 'utf-8')
		.split('\n')
		.filter((line) => line.trim().length > 0);
};

const mkProject = (prefix: string): string =>
	fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

describe('telemetry multi-project stream routing', () => {
	let projectA: string;
	let projectB: string;
	const cleanup: string[] = [];

	const makeProjects = () => {
		projectA = mkProject('tel-multi-a-');
		projectB = mkProject('tel-multi-b-');
		cleanup.push(projectA, projectB);
	};

	beforeEach(() => {
		resetTelemetryForTesting();
		makeProjects();
	});

	afterEach(() => {
		resetTelemetryForTesting();
		for (const dir of cleanup.splice(0)) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	});

	test('AC1: directory-bearing events route to their own project after re-home (field defect)', async () => {
		initTelemetry(projectA);
		initTelemetry(projectB); // re-home: B is now the default
		emit('evidence_lock_acquired', {
			directory: projectA,
			evidencePath: 'background-delegations.jsonl',
		});
		await drain();
		const aLines = linesOf(projectA);
		expect(aLines.length).toBe(1);
		expect(aLines[0]).toContain('evidence_lock_acquired');
		expect(linesOf(projectB).length).toBe(0);
	});

	test('AC2: session-bound events route via the session→root registry', async () => {
		initTelemetry(projectA);
		noteTelemetrySessionProject('ses_route_me', projectA);
		initTelemetry(projectB); // re-home away from A
		emit('heartbeat', { sessionId: 'ses_route_me' });
		await drain();
		expect(linesOf(projectA).length).toBe(1);
		expect(linesOf(projectA)[0]).toContain('"heartbeat"');
		expect(linesOf(projectB).length).toBe(0);
	});

	test('AC3: unresolvable events keep the default (last-initialized) semantics', async () => {
		initTelemetry(projectA);
		initTelemetry(projectB);
		emit('budget_updated', { sessionId: 'ses_unknown_root' });
		emit('session_started', { sessionId: 'ses_no_note' });
		await drain();
		expect(linesOf(projectB).length).toBe(2);
		expect(linesOf(projectA).length).toBe(0);
	});

	test('AC4: a parked stream stays live, and re-init revives it without ending the other', async () => {
		initTelemetry(projectA);
		initTelemetry(projectB);
		// A is parked but must keep receiving its own events.
		emit('evidence_lock_acquired', { directory: projectA });
		await drain();
		expect(linesOf(projectA).length).toBe(1);
		// B's parked stream must also stay live after A is revived as default.
		initTelemetry(projectA);
		emit('evidence_lock_acquired', { directory: projectB });
		await drain();
		expect(linesOf(projectB).length).toBe(1);
		// The revived default still receives unresolvable events.
		emit('budget_updated', {});
		await drain();
		expect(linesOf(projectA).length).toBe(2);
	});

	test('AC5: the stream map is bounded — oldest non-default entry is evicted', async () => {
		const roots: string[] = [];
		for (let i = 0; i < 9; i++) {
			const root = mkProject(`tel-multi-cap-${i}-`);
			roots.push(root);
			cleanup.push(root);
			initTelemetry(root);
		}
		// 9 inits → the first root was evicted (default is the 9th); root #2
		// stays parked and keeps routing.
		emit('evidence_lock_acquired', { directory: roots[1] });
		await drain();
		expect(linesOf(roots[1]).length).toBe(1);
		// The evicted root falls back to the default entry (fail-open).
		emit('evidence_lock_acquired', { directory: roots[0] });
		await drain();
		expect(linesOf(roots[0]).length).toBe(0);
		expect(linesOf(roots[8]).length).toBe(1);
	});

	test('AC6: ensureAgentSession seeds the routing registry (choke-point wiring)', async () => {
		initTelemetry(projectA);
		initTelemetry(projectB);
		ensureAgentSession('ses_choke_point', 'coder', projectA);
		emit('heartbeat', { sessionId: 'ses_choke_point' });
		await drain();
		expect(linesOf(projectA).length).toBeGreaterThanOrEqual(1);
		const heartbeats = linesOf(projectA).filter((l) =>
			l.includes('"heartbeat"'),
		);
		expect(heartbeats.length).toBe(1);
		expect(linesOf(projectB).length).toBe(0);
	});

	test('AC7: default-entry rotation swaps the entry stream, not just the module var', async () => {
		initTelemetry(projectA);
		emit('budget_updated', { sessionId: 'ses_rot' });
		await drain();
		expect(linesOf(projectA).length).toBe(1);
		rotateTelemetryIfNeeded(1); // tiny ceiling → rename + fresh stream
		expect(fs.existsSync(`${telemetryPathOf(projectA)}.1`)).toBe(true);
		emit('budget_updated', { sessionId: 'ses_rot' });
		await drain();
		const fresh = linesOf(projectA);
		expect(fresh.length).toBe(1);
		expect(fresh[0]).toContain('"budget_updated"');
	});

	test('AC8: resetTelemetryForTesting clears every routed stream', async () => {
		initTelemetry(projectA);
		initTelemetry(projectB);
		emit('evidence_lock_acquired', { directory: projectA });
		await drain();
		expect(linesOf(projectA).length).toBe(1);
		resetTelemetryForTesting();
		emit('evidence_lock_acquired', { directory: projectA });
		await drain();
		expect(linesOf(projectA).length).toBe(1); // no new write
	});
});
