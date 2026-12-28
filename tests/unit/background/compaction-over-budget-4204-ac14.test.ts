/**
 * #4204 AC14 — when the live, young and held records fit in one checkpoint, a
 * pass publishes a normal checkpoint with all of them, also when newer closed
 * records that are neither young nor held would fill the space first. A
 * step-held record keeps its bodies, young or old. The other closed records use
 * the space that is left, newest first.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	advisory,
	body,
	checkpointPath,
	closed,
	closeoutRec,
	DAY,
	fs,
	HOUR,
	ids,
	lostBodies,
	MIN,
	makeStore,
	manifestPath,
	mutate,
	NOW,
	pd,
	restoreNow,
	rows,
	running,
	seedStore,
	setNow,
	unshed,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac14-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

/** Delivered advisories of 4 KB each; a closed summary keeps them. */
const delivered = (id: string, count: number) =>
	Array.from({ length: count }, (_, n) =>
		advisory(`bgc1:${id}-d${n}`, NOW - 20 * DAY, 'delivered', 4_000),
	);

/**
 * Held records have summaries of about 20 KB, larger than one other record, so
 * they cannot slip into the gap the others leave.
 */
const heldAdvisories = (id: string) => ({
	closeoutAdvisories: delivered(id, 4),
	advisoryInbox: delivered(`${id}-inbox`, 1)[0]!,
});

/** Step-held: bodies of about 120 KB on top of the summary. */
const stepHeld = (id: string, updatedAt: number, recordedAt: number) => {
	const record = closeoutRec(id, {
		updatedAt,
		recordedAt,
		extra: heldAdvisories(id),
	});
	record.prompt = body(40_000, 'p');
	record.result = body(40_000, 'r');
	record.terminalResult!.result = body(40_000, 't');
	return record;
};

function fixture() {
	const live = Array.from({ length: 4 }, (_, i) =>
		running(`live-${i}`, 250_000),
	);
	const stepOld = stepHeld('step-old', NOW - 30 * DAY, NOW - 2 * DAY);
	const stepYoung = stepHeld('step-young', NOW - HOUR, NOW - 2 * HOUR);
	const advHeld = closed('adv-held', NOW - 30 * DAY, {
		closeoutAdvisories: [
			...delivered('adv-held', 3),
			advisory('bgc1:adv-held', NOW - 5 * DAY, 'pending', 4_000),
		],
		advisoryInbox: delivered('adv-held-inbox', 1)[0]!,
	});
	const youngPlain = closed('young-plain', NOW - HOUR);
	// Newest first; about 12 KB each, more than 2 MiB together.
	const others = Array.from({ length: 180 }, (_, i) =>
		closed(`other-${String(i).padStart(3, '0')}`, NOW - 4 * DAY - i * MIN, {
			closeoutAdvisories: delivered(`o-${i}`, 3),
		}),
	);
	const needed = [...live, stepOld, stepYoung, advHeld, youngPlain];
	return { live, stepOld, stepYoung, advHeld, youngPlain, others, needed };
}

const size = (records: unknown[]): number =>
	records.reduce<number>((sum, r) => sum + JSON.stringify(r).length, 0);

/** Every record of the published checkpoint, by id. */
function published(): Map<string, pd.BackgroundDelegationRecord> {
	if (!fs.existsSync(checkpointPath(store.dir))) return new Map();
	const checkpoint = JSON.parse(
		fs.readFileSync(checkpointPath(store.dir), 'utf-8'),
	) as {
		records: pd.BackgroundDelegationRecord[];
		closed: pd.BackgroundDelegationRecord[];
	};
	return new Map(
		[...checkpoint.records, ...checkpoint.closed].map((r) => [
			r.correlationId,
			r,
		]),
	);
}

async function pass() {
	const data = fixture();
	await seedStore(store.dir, { rows: [...data.needed, ...data.others] });
	await mutate(store.dir, 'mut-1');
	return data;
}

const isNormalCheckpoint = (): boolean =>
	fs.existsSync(manifestPath(store.dir)) &&
	fs.existsSync(checkpointPath(store.dir));

const hasSignal = (): boolean =>
	readDelegationHealthArtifact(store.dir)?.lastUncertainty?.source ===
	'compaction';

const notPublished = (wanted: string[]): string[] => {
	const found = published();
	return wanted.filter((id) => !found.has(id));
};

/** Step-held bodies that the checkpoint does not hold. */
function lostInCheckpoint(records: pd.BackgroundDelegationRecord[]): string[] {
	const found = published();
	return records
		.filter((want) => {
			const got = found.get(want.correlationId);
			return (
				got?.prompt?.text !== want.prompt?.text ||
				got?.result?.text !== want.result?.text ||
				got?.terminalResult?.result.text !== want.terminalResult?.result.text
			);
		})
		.map((r) => r.correlationId);
}

/** Problems with how the other closed records use the space that is left. */
function othersProblems(data: ReturnType<typeof fixture>): string[] {
	const found = published();
	const kept = data.others.filter((r) => found.has(r.correlationId));
	const problems: string[] = [];
	if (kept.length === data.others.length) problems.push('none left out');
	const newest = ids(data.others.slice(0, kept.length));
	if (!Bun.deepEquals(ids(kept), newest)) problems.push('not the newest');
	const used = size(kept.map((r) => found.get(r.correlationId)));
	// Loose on purpose: at least half of what the needed records leave free.
	const free =
		pd.MAX_CHECKPOINT_BYTES -
		size(data.needed.map((r) => found.get(r.correlationId) ?? r));
	if (used < free / 2) {
		problems.push('less than half of the free space used');
	}
	return problems;
}

describe('#4204 AC14 — what a fitting store keeps', () => {
	it('target: a normal checkpoint keeps the needed records before newer ones', async () => {
		const data = await pass();
		const steps = [data.stepOld, data.stepYoung];

		expect(
			{
				normal: isNormalCheckpoint(),
				signal: hasSignal(),
				notPublished: notPublished(ids(data.needed)),
				lostInRows: lostBodies(store.dir, steps),
				lostInCheckpoint: lostInCheckpoint(steps),
				youngUnshed: unshed(store.dir, ['young-plain']),
				others: othersProblems(data),
			},
			'AC14-TARGET: the needed records did not get the space first',
		).toEqual({
			normal: true,
			signal: false,
			notPublished: [],
			lostInRows: [],
			lostInCheckpoint: [],
			youngUnshed: [],
			others: [],
		});
	}, 60_000);

	// Green on the present code.
	it('publishes a normal checkpoint with a manifest and no signal', async () => {
		const data = await pass();
		// The needed records fit; with the others they do not.
		expect(size(data.needed)).toBeLessThan(
			pd.MAX_CHECKPOINT_BYTES - 128 * 1024,
		);
		expect(size(data.others)).toBeGreaterThan(pd.MAX_CHECKPOINT_BYTES);
		expect(isNormalCheckpoint()).toBe(true);
		expect(hasSignal()).toBe(false);
	}, 60_000);

	it('holds every live, young and held record', async () => {
		const data = await pass();
		expect(
			notPublished(ids(data.needed)),
			'AC14-DEFECT: needed records are not in the checkpoint',
		).toEqual([]);
		expect(
			ids(data.needed).filter((id) => !rows(store.dir).has(id)),
			'AC14-DEFECT: needed records have no row',
		).toEqual([]);
	}, 60_000);

	it('an old step-held record keeps its bodies', async () => {
		const { stepOld } = await pass();
		expect(
			lostBodies(store.dir, [stepOld]),
			'AC14-DEFECT: the old step-held record lost bodies in its row',
		).toEqual([]);
		expect(
			lostInCheckpoint([stepOld]),
			'AC14-DEFECT: the old step-held record lost bodies in the checkpoint',
		).toEqual([]);
	}, 60_000);

	it('a young step-held record keeps its bodies', async () => {
		const { stepYoung } = await pass();
		expect(
			lostBodies(store.dir, [stepYoung]),
			'AC14-DEFECT: the young step-held record lost bodies in its row',
		).toEqual([]);
		expect(
			lostInCheckpoint([stepYoung]),
			'AC14-DEFECT: the young step-held record lost bodies in the checkpoint',
		).toEqual([]);
	}, 60_000);

	// Green on the present code.
	it('a young record without a pending step has no large bodies', async () => {
		await pass();
		expect(unshed(store.dir, ['young-plain'])).toEqual([]);
		const got = published().get('young-plain');
		expect(got?.correlationId).toBe('young-plain');
		expect(got?.prompt?.text).toBeUndefined();
		expect(got?.result?.text).toBeUndefined();
	}, 60_000);

	it('the other closed records use the space that is left, newest first', async () => {
		const data = await pass();
		expect(
			othersProblems(data),
			'AC14-DEFECT: the other closed records do not fill the rest by age',
		).toEqual([]);
	}, 60_000);
});
