/** Crash-injection machinery and fixtures for #4204 AC4. */

import { expect, spyOn } from 'bun:test';
import {
	checkpointPath,
	closeAllProjectDbs,
	closed,
	commonClosed,
	DAY,
	deleteDb,
	fs,
	getProjectDb,
	has,
	loadSwarm,
	makeStore,
	manifestPath,
	mutate,
	NOW,
	path,
	pd,
	pinned,
	putRows,
	type Rec,
	rows,
	running,
	SENTINEL,
	saveSwarm,
	seedStore,
	setNow,
	sha,
	storeFiles,
} from './_compaction-over-budget-4204-helpers';

export const store = makeStore('swarm-bg-4204-ac4-');
export const snaps = makeStore('swarm-bg-4204-ac4-snap-');
export const swarm = () => path.join(store.dir, '.swarm');

export const snapshot = (name: string): void =>
	saveSwarm(store.dir, path.join(snaps.dir, name));
export const restoreSnapshot = (name: string): void =>
	loadSwarm(store.dir, path.join(snaps.dir, name));

/** Records file mutations under .swarm (not locks) and database commits. */
function record(failAt: number | null): {
	events: string[];
	stop: () => void;
} {
	const events: string[] = [];
	const hit = (event: string): void => {
		events.push(event);
		if (failAt !== null && events.length >= failAt) {
			throw Object.assign(new Error(`injected crash at ${event}`), {
				code: 'EIO',
			});
		}
	};
	const root = path.resolve(swarm()).toLowerCase();
	const label = (target: unknown): string | null => {
		if (typeof target !== 'string') return null;
		const full = path.resolve(target).toLowerCase();
		if (!full.startsWith(root) || /[\\/]locks([\\/]|$)/.test(full)) return null;
		return path.basename(full).replace(/\.tmp-.*$/, '.tmp');
	};
	const fds = new Map<number, string>();
	const spies: Array<{ mockRestore: () => void }> = [];
	const wrap = (
		name: keyof typeof fs,
		describeCall: (args: unknown[]) => string | null,
		after?: (args: unknown[], result: unknown) => void,
	): void => {
		const real = (fs as never as Record<string, (...a: unknown[]) => unknown>)[
			name as string
		]!;
		const spy = spyOn(fs as never as Record<string, never>, name as never);
		(
			spy as never as { mockImplementation: (f: unknown) => void }
		).mockImplementation((...args: unknown[]) => {
			const event = describeCall(args);
			if (event) hit(event);
			const result = real(...args);
			after?.(args, result);
			return result;
		});
		spies.push(spy as never);
	};
	const onPath = (op: string, index: number) => (args: unknown[]) => {
		const name = label(args[index]);
		return name ? `${op} ${name}` : null;
	};
	const onTarget = (op: string) => (args: unknown[]) => {
		const name =
			typeof args[0] === 'number' ? fds.get(args[0]) : label(args[0]);
		return name ? `${op} ${name}` : null;
	};
	wrap(
		'openSync',
		(args) =>
			/[wa+]/.test(String(args[1] ?? 'r')) ? onPath('open', 0)(args) : null,
		(args, fd) => {
			const name = label(args[0]);
			if (name) fds.set(fd as number, name);
			else fds.delete(fd as number);
		},
	);
	wrap('writeSync', onTarget('write'));
	wrap('writeFileSync', onTarget('writeFile'));
	wrap('appendFileSync', onTarget('append'));
	wrap('renameSync', onPath('rename', 1));
	wrap('unlinkSync', onPath('unlink', 0));
	wrap('rmSync', onPath('rm', 0));
	wrap('truncateSync', onPath('truncate', 0));
	wrap('ftruncateSync', onTarget('ftruncate'));
	wrap('copyFileSync', onPath('copy', 1));

	const db = getProjectDb(store.dir) as never as {
		inTransaction: boolean;
		run: (sql: string, ...rest: unknown[]) => unknown;
		transaction: (fn: (...a: unknown[]) => unknown) => unknown;
	};
	const run = db.run.bind(db);
	const transaction = db.transaction.bind(db);
	db.run = (sql, ...rest) => {
		if (/^\s*COMMIT/i.test(sql)) hit('db commit');
		else if (
			!db.inTransaction &&
			/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)
		) {
			hit('db commit');
		}
		return run(sql, ...rest);
	};
	db.transaction = (fn) => {
		return ((...args: unknown[]) => {
			// A savepoint inside BEGIN IMMEDIATE is not a commit of its own.
			const outer = !db.inTransaction;
			const inner = transaction((...inside: unknown[]) => {
				const result = fn(...inside);
				if (outer) hit('db commit');
				return result;
			}) as (...a: unknown[]) => unknown;
			return inner(...args);
		}) as never;
	};
	return {
		events,
		stop: () => {
			for (const spy of spies) spy.mockRestore();
			delete (db as { run?: unknown }).run;
			delete (db as { transaction?: unknown }).transaction;
		},
	};
}

interface Expected {
	live: Rec[];
	young: Rec[];
	held: Rec[];
	/** Records that are closed in the database and must never read as live. */
	closedIds: string[];
}

function problems(
	records: readonly Rec[],
	expected: Expected,
	completeness: boolean,
): string[] {
	const byId = new Map(records.map((r) => [r.correlationId, r]));
	const out: string[] = [];
	for (const id of expected.closedIds) {
		const found = byId.get(id);
		if (
			found &&
			(found.status === 'running' ||
				found.status === 'pending' ||
				found.advisoryInbox?.state === 'pending')
		) {
			out.push(`${id} came back as live`);
		}
	}
	if (!completeness) return out;
	const same = (a: unknown, b: unknown) => Bun.deepEquals(a, b, true);
	for (const want of expected.live) {
		const got = byId.get(want.correlationId);
		if (!got) out.push(`live ${want.correlationId} missing`);
		else if (!same(got, want))
			out.push(`live ${want.correlationId} not newest`);
	}
	for (const want of [...expected.young, ...expected.held]) {
		const got = byId.get(want.correlationId);
		if (!got) out.push(`closed ${want.correlationId} missing`);
		else if (
			got.status !== want.status ||
			got.updatedAt !== want.updatedAt ||
			!same(got.closeoutAdvisories, want.closeoutAdvisories) ||
			!same(got.closeout, want.closeout)
		) {
			out.push(`closed ${want.correlationId} not newest`);
		} else if (
			want.closeout &&
			(got.result?.text !== want.result?.text ||
				got.terminalResult?.result.text !== want.terminalResult?.result.text)
		) {
			out.push(`held ${want.correlationId} lost bodies`);
		}
	}
	return out;
}

type Case = 'db-kept' | 'db-deleted' | 'read-then-db-deleted';
const CASES: Case[] = ['db-kept', 'db-deleted', 'read-then-db-deleted'];

/** Each reader gets its own restore: a read can rewrite the projection. */
export function judge(snap: string, which: Case, expected: Expected): string[] {
	const prepare = (): void => {
		restoreSnapshot(snap);
		if (which === 'read-then-db-deleted') pd.readDelegations(store.dir);
		if (which !== 'db-kept') deleteDb(store.dir);
	};
	const out: string[] = [];
	prepare();
	const strict = pd.scanDelegationsForRecovery(store.dir);
	if (strict.status === 'ok') {
		out.push(
			...problems(strict.owners, expected, true).map((p) => `strict: ${p}`),
		);
	} else if (which === 'db-kept') {
		out.push('strict: refused although the database is present');
	}
	prepare();
	const lenient = pd.readDelegationsDetailed(store.dir);
	if (lenient.status === 'ok') {
		out.push(
			...problems(
				lenient.records,
				expected,
				which === 'db-kept' || strict.status === 'ok',
			).map((p) => `lenient: ${p}`),
		);
	} else if (which === 'db-kept') {
		out.push('lenient: refused although the database is present');
	}
	return out;
}

function state(): { rows: Map<string, string>; files: string } {
	const stored = new Map(
		[...rows(store.dir)].map(([id, row]) => [id, sha(row.payload)]),
	);
	const files = Object.entries(storeFiles(store.dir))
		.map(([name, v]) => `${name}=${v.split(':')[1]}`)
		.join(';');
	closeAllProjectDbs();
	return { rows: stored, files };
}

async function runPass(): Promise<void> {
	try {
		await pd.compactBackgroundDelegations(store.dir, { force: true });
	} catch {
		// an injected crash may propagate
	}
}

export async function sweep(expected: Expected) {
	restoreSnapshot('pre');
	const before = state();
	const baseline = new Map(
		CASES.map((c) => [c, new Set(judge('pre', c, expected))]),
	);

	restoreSnapshot('pre');
	const clean = record(null);
	await runPass();
	clean.stop();
	const after = state();
	const gaps: string[] = [];
	const beforeNames = new Map(
		before.files.split(';').map((e) => e.split('=') as [string, string]),
	);
	for (const entry of after.files.split(';')) {
		const [name, digest] = entry.split('=') as [string, string];
		if (beforeNames.get(name) === digest) continue;
		if (!clean.events.some((e) => e.includes(name.toLowerCase()))) {
			gaps.push(`changed ${name} with no recorded mutation`);
		}
	}
	const rowsChanged =
		before.rows.size !== after.rows.size ||
		[...before.rows].some(([id, v]) => after.rows.get(id) !== v);
	if (rowsChanged && !clean.events.includes('db commit')) {
		gaps.push('rows changed with no recorded commit');
	}

	const failures: string[] = [];
	const unreached: number[] = [];
	for (let n = 1; n <= clean.events.length; n++) {
		restoreSnapshot('pre');
		const crash = record(n);
		await runPass();
		crash.stop();
		if (crash.events.length < n) unreached.push(n);
		const crashed = state();
		const unchanged =
			crashed.files === before.files &&
			crashed.rows.size === before.rows.size &&
			[...before.rows].every(([id, v]) => crashed.rows.get(id) === v);
		snapshot('crash');
		for (const c of CASES) {
			const found = judge('crash', c, expected).filter(
				(p) => !(unchanged && baseline.get(c)!.has(p)),
			);
			if (found.length > 0) {
				failures.push(
					`#${n} ${crash.events[n - 1]} [${c}] ${found.length} problem(s), e.g. ${found.slice(0, 2).join(' | ')}`,
				);
			}
		}
	}
	return { events: clean.events, gaps, failures, unreached };
}

/**
 * Publish a checkpoint in which `x-record` and `y-live` are live, then move on:
 * X is closed and older than 72 h, Y has a newer version, more records arrive.
 * The first ordinary read after a publish moves the checkpoint to its imported
 * name only if that name is free, so publish, read, then publish again.
 */
export async function olderCheckpointStore(
	livePromptChars: number,
): Promise<Expected> {
	const { dir } = store;
	const then = NOW - 10 * DAY;
	setNow(then);
	await seedStore(dir, {
		rows: [pinned('x-record', then), pinned('y-live', then)],
		arm: false,
	});
	pd.readDelegations(dir);
	await pd.compactBackgroundDelegations(dir, { force: true });
	await mutate(dir, 'between-publishes');
	pd.readDelegations(dir);
	await pd.compactBackgroundDelegations(dir, { force: true });

	setNow(NOW);
	const x = closed('x-record', NOW - 5 * DAY);
	const live = [
		pinned('y-live', NOW - DAY),
		...Array.from({ length: 128 }, (_, i) =>
			pinned(`live-${String(i).padStart(3, '0')}`, NOW - DAY, livePromptChars),
		),
	];
	const { old, young, held } = commonClosed();
	putRows(dir, [x, ...live, ...old, ...young, ...held]);
	pd.readDelegations(dir);

	expect(fs.existsSync(manifestPath(dir))).toBe(true);
	const checkpoint = JSON.parse(
		fs.readFileSync(checkpointPath(dir), 'utf-8'),
	) as { records: Rec[] };
	expect(
		checkpoint.records.find((r) => r.correlationId === 'x-record')
			?.advisoryInbox?.state,
	).toBe('pending');
	return {
		live,
		young,
		held,
		closedIds: ['x-record', SENTINEL, ...old.map((r) => r.correlationId)],
	};
}

export async function largeLiveStore(
	count: number,
	promptChars: number,
): Promise<Expected> {
	const live = Array.from({ length: count }, (_, i) =>
		running(`live-${i}`, promptChars),
	);
	const { old, young, held } = commonClosed();
	await seedStore(store.dir, { rows: [...live, ...old, ...young, ...held] });
	return {
		live,
		young,
		held,
		closedIds: [SENTINEL, ...old.map((r) => r.correlationId)],
	};
}
