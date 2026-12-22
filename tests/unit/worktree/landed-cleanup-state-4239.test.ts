import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	LANDED_STATE_SLOT_RETENTION,
	removeLandedWorktree,
} from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

const ORIGINAL = { ..._internals };
const DEAD_PID = 2_147_483_646;
afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	cleanupLaneFixtures4217();
});

function fixture(label: string): LaneFixture {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label,
		trustedBase: true,
	});
	fs.appendFileSync(
		path.join(lane.root, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	return lane;
}

function write(root: string, relative: string, body = 'state\n'): void {
	const file = path.join(root, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body);
}

const remove = (lane: LaneFixture) =>
	removeLandedWorktree(lane.worktreePath, lane.root, {
		branchName: lane.branchName,
		expectedTip: git(lane.worktreePath, 'rev-parse', 'HEAD'),
	});

const storage = (lane: LaneFixture) =>
	path.join(lane.root, '.swarm', 'landed-lane-state');

function onlySlot(lane: LaneFixture): string {
	const slots = fs.readdirSync(storage(lane));
	expect(slots).toHaveLength(1);
	return path.join(storage(lane), slots[0]);
}

/** Fail the first landed cleanup after state has been preserved. */
function failStagingOnce(): void {
	let failed = false;
	_internals.renameLandedWorktreePath = (source, destination) => {
		if (!failed && source.includes('swarm-landed-stage-')) {
			failed = true;
			throw new Error('injected cleanup failure');
		}
		ORIGINAL.renameLandedWorktreePath(source, destination);
	};
}

describe('landed lane state preservation (#4239)', () => {
	test('copies across devices, then removes the source', async () => {
		const lane = fixture('exdev');
		write(lane.worktreePath, '.swarm/a/b.txt');
		fs.symlinkSync(
			lane.root,
			path.join(lane.worktreePath, '.swarm', 'link'),
			'junction',
		);
		let injected = false;
		_internals.renameLaneState = () => {
			injected = true;
			throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
		};
		expect(await remove(lane)).toEqual({ success: true });
		expect(injected).toBe(true);
		const slot = onlySlot(lane);
		expect(fs.readdirSync(slot).sort()).toEqual(['manifest.json', 'state']);
		expect(
			fs.readFileSync(path.join(slot, 'state', 'a', 'b.txt'), 'utf8'),
		).toBe('state\n');
		expect(
			fs.lstatSync(path.join(slot, 'state', 'link')).isSymbolicLink(),
		).toBe(true);
		expect(fs.existsSync(path.join(lane.root, 'result.txt'))).toBe(true);
	});

	test('uses the next state directory when the source reappears', async () => {
		const lane = fixture('state-2');
		write(lane.worktreePath, '.swarm/ledger', 'first\n');
		failStagingOnce();
		expect('error' in (await remove(lane))).toBe(true);
		write(lane.worktreePath, '.swarm/ledger', 'second\n');
		expect(await remove(lane)).toEqual({ success: true });
		const slot = onlySlot(lane);
		expect(fs.readFileSync(path.join(slot, 'state', 'ledger'), 'utf8')).toBe(
			'first\n',
		);
		expect(fs.readFileSync(path.join(slot, 'state-2', 'ledger'), 'utf8')).toBe(
			'second\n',
		);
	});

	test.each([
		['missing', undefined],
		['truncated', '{"schema":1,'],
	])('repairs a crashed slot with a %s manifest', async (_name, body) => {
		const lane = fixture('partial');
		write(lane.worktreePath, '.swarm/ledger');
		_internals.renameLaneState = () => {
			throw new Error('crash before move');
		};
		expect('error' in (await remove(lane))).toBe(true);
		const manifest = path.join(onlySlot(lane), 'manifest.json');
		if (body === undefined) fs.rmSync(manifest);
		else fs.writeFileSync(manifest, body);
		_internals.renameLaneState = ORIGINAL.renameLaneState;
		expect(await remove(lane)).toEqual({ success: true });
		expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).schema).toBe(1);
	});

	test('keeps .swarm in a lane that is refused for tracked changes', async () => {
		const lane = fixture('tracked-change');
		write(lane.worktreePath, '.swarm/ledger');
		fs.writeFileSync(path.join(lane.worktreePath, 'result.txt'), 'dirty\n');
		expect('error' in (await remove(lane))).toBe(true);
		expect(
			fs.existsSync(path.join(lane.worktreePath, '.swarm', 'ledger')),
		).toBe(true);
		expect(fs.existsSync(storage(lane))).toBe(false);
	});

	test.each([
		['dead owner .lck', 'a.lck', { v: 1, ownerPid: DEAD_PID }, true],
		['live owner .lck', 'a.lck', { v: 1, ownerPid: process.pid }, false],
		['expired lane sidecar', 'a.meta', { expiresAt: 1 }, true],
		['unexpired live sidecar', 'a.meta', { ownerPid: process.pid }, false],
		['unknown entry', 'lock.json', { ownerPid: DEAD_PID }, false],
	])('%s', async (_name, file, payload, removable) => {
		const lane = fixture('locks');
		write(lane.worktreePath, `.swarm/locks/${file}`, JSON.stringify(payload));
		const result = await remove(lane);
		expect('success' in result).toBe(removable);
		expect(fs.existsSync(lane.worktreePath)).toBe(!removable);
	});

	test('closes the lane project db before moving .swarm', async () => {
		const lane = fixture('close-db');
		write(lane.worktreePath, '.swarm/ledger');
		const events: string[] = [];
		_internals.closeProjectDb = (directory) => {
			events.push(`close:${path.basename(directory)}`);
		};
		_internals.renameLaneState = (...args) => {
			events.push('rename');
			ORIGINAL.renameLaneState(...args);
		};
		expect(await remove(lane)).toEqual({ success: true });
		expect(events).toEqual(['close:merge', 'rename']);
	});

	test('keeps only the newest slots, including the one just written', async () => {
		const lane = fixture('retention');
		write(lane.worktreePath, '.swarm/ledger');
		const names = Array.from({ length: 25 }, (_, index) =>
			index.toString(16).padStart(64, '0'),
		);
		for (const [index, name] of names.entries()) {
			const slot = path.join(storage(lane), name);
			fs.mkdirSync(slot, { recursive: true });
			// All in the future, so the new slot is the oldest by mtime.
			const when = 4_102_444_800 + index * 60; // 2100-01-01, seconds
			fs.utimesSync(slot, when, when);
		}
		write(storage(lane), 'operator-note/keep.txt');
		expect(await remove(lane)).toEqual({ success: true });
		const left = fs.readdirSync(storage(lane));
		const slots = left.filter((name) => name !== 'operator-note');
		expect(left).toContain('operator-note');
		expect(slots).toHaveLength(LANDED_STATE_SLOT_RETENTION);
		expect(slots.filter((name) => !names.includes(name))).toHaveLength(1);
		expect(slots).toContain(names[24]);
		expect(slots).not.toContain(names[0]);
	});
});
