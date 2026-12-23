/** Ownership, release and late-event routing of per-root telemetry streams. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	_internals,
	closeTelemetryForDirectory,
	emit,
	getLastHeartbeat,
	initTelemetry,
	noteTelemetrySessionProject,
	resetTelemetryForTesting,
	startHeartbeatTracking,
	stopHeartbeatTracking,
} from '../../../src/telemetry';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let dirs: string[] = [];

function freshDir(): string {
	const dir = canonicalMkdtemp('close-telemetry-');
	dirs.push(dir);
	return dir;
}

/** End the stream and wait for its bytes to land. */
async function drain(stream: NodeJS.WritableStream | null): Promise<void> {
	if (stream === null) return;
	await new Promise<void>((resolve) => stream.end(() => resolve()));
}

function lines(dir: string): string {
	const file = join(dir, '.swarm', 'telemetry.jsonl');
	return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

beforeEach(() => {
	resetTelemetryForTesting();
});

afterEach(() => {
	resetTelemetryForTesting();
	for (const dir of dirs) safeRmRecursive(dir);
	dirs = [];
});

describe('closeTelemetryForDirectory', () => {
	test('ends the stream only when the last owner releases it', () => {
		const dir = freshDir();
		initTelemetry(dir, 'a');
		initTelemetry(dir, 'b');
		const stream = _internals.streamForRoot(dir);

		closeTelemetryForDirectory(dir, 'a');
		expect(stream?.writableEnded).toBe(false);
		closeTelemetryForDirectory(dir, 'b');
		expect(stream?.writableEnded).toBe(true);
		expect(_internals.streamForRoot(dir)).toBeNull();
	});

	test('a token that owns nothing releases nothing', () => {
		const dir = freshDir();
		initTelemetry(dir, 'a');
		closeTelemetryForDirectory(dir, 'stranger');
		expect(_internals.streamForRoot(dir)?.writableEnded).toBe(false);
	});

	test('an owner added through parked-entry revival holds the stream', () => {
		const dirA = freshDir();
		const dirB = freshDir();
		initTelemetry(dirA, 'a1');
		initTelemetry(dirB, 'b1');
		initTelemetry(dirA, 'a2');
		closeTelemetryForDirectory(dirA, 'a1');
		expect(_internals.streamForRoot(dirA)?.writableEnded).toBe(false);
	});

	test('late events of a closed root are dropped, not misfiled', async () => {
		const closed = freshDir();
		const open = freshDir();
		initTelemetry(closed, 'c');
		noteTelemetrySessionProject('session-closed', closed);
		initTelemetry(open, 'o');
		closeTelemetryForDirectory(closed, 'c');

		emit('heartbeat', { sessionId: 'x', directory: closed, mark: 'by-dir' });
		emit('heartbeat', { sessionId: 'session-closed', mark: 'by-session' });
		emit('heartbeat', { sessionId: 'y', mark: 'default' });
		await drain(_internals.streamForRoot(open));

		expect(lines(open)).toContain('default');
		expect(lines(open)).not.toContain('by-dir');
		expect(lines(open)).not.toContain('by-session');
	});

	test('re-initializing a closed root routes its events again', async () => {
		const dir = freshDir();
		initTelemetry(dir, 'a');
		closeTelemetryForDirectory(dir, 'a');
		initTelemetry(dir, 'b');
		emit('heartbeat', { sessionId: 's', directory: dir, mark: 'reopened' });
		await drain(_internals.streamForRoot(dir));
		expect(lines(dir)).toContain('reopened');
	});

	test('closing the default root promotes a remaining one', async () => {
		const dirA = freshDir();
		const dirB = freshDir();
		initTelemetry(dirB, 'b');
		initTelemetry(dirA, 'a');
		closeTelemetryForDirectory(dirA, 'a');
		emit('heartbeat', { sessionId: 's', mark: 'promoted' });
		await drain(_internals.streamForRoot(dirB));
		expect(lines(dirB)).toContain('promoted');
	});

	test('the stream cap holds even when owners never release', () => {
		const roots = Array.from({ length: 10 }, () => freshDir());
		roots.forEach((root, i) => initTelemetry(root, `t${i}`));
		const open = roots.filter((r) => _internals.streamForRoot(r) !== null);
		expect(open).toHaveLength(8);
		expect(open).toContain(roots[9]);
	});

	test('overflow eviction takes an ownerless stream before an owned one', () => {
		const owned = freshDir();
		const ownerless = freshDir();
		initTelemetry(owned, 'owner');
		initTelemetry(ownerless);
		const stream = _internals.streamForRoot(owned);
		for (let i = 0; i < 7; i++) initTelemetry(freshDir(), `t${i}`);
		expect(stream?.writableEnded).toBe(false);
		expect(_internals.streamForRoot(ownerless)).toBeNull();
	});

	test('an evicted owned root keeps listeners but writes no file', async () => {
		const evicted = freshDir();
		initTelemetry(evicted, 'e');
		for (let i = 0; i < 7; i++) initTelemetry(freshDir(), `t${i}`);
		const last = freshDir();
		initTelemetry(last, 'last');
		startHeartbeatTracking();
		noteTelemetrySessionProject('by-session', evicted);
		emit('heartbeat', { sessionId: 's', directory: evicted, mark: 'late' });
		emit('heartbeat', { sessionId: 'by-session', mark: 'late-session' });
		expect(getLastHeartbeat('s')).toBeDefined();
		expect(getLastHeartbeat('by-session')).toBeDefined();
		emit('heartbeat', { sessionId: 'y', mark: 'default' });
		await drain(_internals.streamForRoot(last));
		expect(lines(last)).toContain('default');
		expect(lines(last)).not.toContain('late');
	});

	test('the closed-root memory is bounded, oldest first', async () => {
		const open = freshDir();
		const roots = Array.from({ length: 65 }, () => freshDir());
		for (const root of roots) {
			initTelemetry(root, 'x');
			closeTelemetryForDirectory(root, 'x');
		}
		initTelemetry(open, 'o');
		emit('heartbeat', { sessionId: 's', directory: roots[0], mark: 'aged' });
		emit('heartbeat', { sessionId: 's', directory: roots[1], mark: 'kept' });
		await drain(_internals.streamForRoot(open));
		expect(lines(open)).toContain('aged');
		expect(lines(open)).not.toContain('kept');
	});
});

describe('eviction and closed-mark edge cases', () => {
	const many = () => Array.from({ length: 8 }, () => freshDir());

	test('a stranger token cannot close an ownerless stream', () => {
		const dir = freshDir();
		initTelemetry(dir);
		closeTelemetryForDirectory(dir, 'stranger');
		expect(_internals.streamForRoot(dir)?.writableEnded).toBe(false);
	});

	test('re-initializing clears the closed mark', async () => {
		const dir = freshDir();
		initTelemetry(dir, 'a');
		closeTelemetryForDirectory(dir, 'a');
		initTelemetry(dir);
		const roots = many();
		roots.forEach((r, i) => initTelemetry(r, `t${i}`));
		expect(_internals.streamForRoot(dir)).toBeNull();
		emit('heartbeat', { sessionId: 's', directory: dir, mark: 'fallback' });
		await drain(_internals.streamForRoot(roots[7]));
		expect(lines(roots[7])).toContain('fallback');
	});

	test('the oldest owned stream is the one evicted and ended', () => {
		const roots = many();
		roots.forEach((r, i) => initTelemetry(r, `t${i}`));
		const oldest = _internals.streamForRoot(roots[0]);
		initTelemetry(freshDir(), 'ninth');
		expect(oldest?.writableEnded).toBe(true);
		expect(_internals.streamForRoot(roots[0])).toBeNull();
		expect(_internals.streamForRoot(roots[7])).not.toBeNull();
	});

	test('a new ownerless default is never the eviction victim', () => {
		many().forEach((r, i) => initTelemetry(r, `t${i}`));
		const newest = freshDir();
		initTelemetry(newest);
		expect(_internals.streamForRoot(newest)).not.toBeNull();
	});
});

describe('owned roots evicted by the cap', () => {
	const fill = (tag: string) =>
		Array.from({ length: 8 }, (_, i) => {
			const dir = freshDir();
			initTelemetry(dir, `${tag}${i}`);
			return dir;
		});

	test('disposing the last owner silences listeners too', () => {
		const evicted = freshDir();
		initTelemetry(evicted, 'a');
		initTelemetry(evicted, 'b');
		fill('t');
		startHeartbeatTracking();
		closeTelemetryForDirectory(evicted, 'stranger');
		closeTelemetryForDirectory(evicted, 'a');
		emit('heartbeat', { sessionId: 'held', directory: evicted });
		expect(getLastHeartbeat('held')).toBeDefined();
		closeTelemetryForDirectory(evicted, 'b');
		emit('heartbeat', { sessionId: 'gone', directory: evicted });
		expect(getLastHeartbeat('gone')).toBeUndefined();
	});

	test('re-opening keeps the owners that never released it', () => {
		const evicted = freshDir();
		initTelemetry(evicted, 'a');
		fill('t');
		initTelemetry(evicted, 'b');
		closeTelemetryForDirectory(evicted, 'b');
		expect(_internals.streamForRoot(evicted)?.writableEnded).toBe(false);
		closeTelemetryForDirectory(evicted, 'a');
		expect(_internals.streamForRoot(evicted)).toBeNull();
	});

	test('events of an evicted root never rotate a file in the cwd', () => {
		const evicted = freshDir();
		initTelemetry(evicted, 'a');
		fill('t');
		const cwd = freshDir();
		mkdirSync(join(cwd, '.swarm'));
		const bystander = join(cwd, '.swarm', 'telemetry.jsonl');
		writeFileSync(bystander, 'x'.repeat(11 * 1024 * 1024));
		const previous = process.cwd();
		process.chdir(cwd);
		try {
			for (let i = 0; i < 200; i++) {
				emit('heartbeat', { sessionId: 's', directory: evicted });
			}
		} finally {
			process.chdir(previous);
		}
		expect(existsSync(`${bystander}.1`)).toBe(false);
	});
});

describe('heartbeat tracking ownership', () => {
	test('stays registered until the last owner stops it', () => {
		startHeartbeatTracking('a');
		startHeartbeatTracking('b');
		stopHeartbeatTracking('a');
		expect(_internals.heartbeatListenerCount()).toBe(1);
		stopHeartbeatTracking('b');
		expect(_internals.heartbeatListenerCount()).toBe(0);
	});
});
