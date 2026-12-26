/**
 * The limits of the repeated scan: the admission window of a replacement, the
 * arguments the repeat keeps, and no torn-read lookup under the write lock.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	getCoordinationState,
	getProjectDb,
	transitionCoordinationState,
} from '../../../src/db';
import {
	_scopePersistenceInternals,
	claimScopeBindingForChildDurably,
	pruneScopeBindingTombstones,
	readAuthoritativeScopeBindingSet,
	replaceExistingScopeDeclaration,
	resolveScopeBindingFromDisk,
	tombstoneScopeBinding,
} from '../../../src/scope/scope-persistence';
import {
	activeChild,
	COMMITTED,
	claimBy,
	cleanupTornRead,
	commitInGap,
	DENY_RECORDED,
	declaration,
	denyOnly,
	fixture,
	pendingBinding,
	persist,
	plan,
	replaceWith,
	TIMEOUT_MS,
} from '../../helpers/scope-torn-read';

const internals = _scopePersistenceInternals;
const originalLive = internals.liveBindingCapacity;
const originalScan = internals.bindingFileScanCapacity;

afterEach(() => {
	internals.liveBindingCapacity = originalLive;
	internals.bindingFileScanCapacity = originalScan;
	cleanupTornRead();
});

/** A live binding of another owner: no replacement or claim here touches it. */
function unrelated(directory: string) {
	return persist(directory, {
		...declaration(directory, 'src/other.ts'),
		ownerSessionId: 'other-session',
	});
}

/**
 * Put the successor's admission-pending entry back, so that the store is as it
 * was between the replacement commit and the release that follows it.
 */
function holdAdmissionPending(directory: string, generationId: string): void {
	const successor = getCoordinationState(
		directory,
		'scope-binding',
		generationId,
	);
	const ledger = getCoordinationState(
		directory,
		'scope-binding-deny',
		'deny-ledger',
	);
	if (!successor || !ledger) throw new Error('replacement not committed');
	const binding = JSON.parse(successor.payload);
	const { entries } = JSON.parse(ledger.payload);
	entries[generationId] = {
		bindingId: binding.bindingId,
		kind: 'admission-pending',
		revision: binding.revision,
		at: binding.updatedAt,
		rowExpiresAt: binding.expiresAt,
	};
	const written = transitionCoordinationState(directory, {
		namespace: 'scope-binding-deny',
		entityKey: 'deny-ledger',
		expectedRevision: ledger.revision,
		generation: ledger.generation + 1,
		status: 'ok',
		payload: JSON.stringify({ version: 1, entries }),
	});
	if (written.outcome !== 'applied') throw new Error(written.outcome);
}

/** Count the by-key reads of one binding row made inside a transaction. */
function countReadsInTransaction(directory: string, generationId: string) {
	const db = getProjectDb(directory);
	const original = db.query;
	const seen = { reads: 0 };
	db.query = ((sql: string) => {
		const statement = original.call(db, sql);
		return new Proxy(statement, {
			get(target, property) {
				const value = Reflect.get(target, property);
				if (typeof value !== 'function') return value;
				return (...args: unknown[]) => {
					if (db.inTransaction && args[1] === generationId) seen.reads += 1;
					return value.apply(target, args);
				};
			},
		});
	}) as typeof db.query;
	return {
		seen,
		restore: () => {
			db.query = original;
		},
	};
}

describe('a lookup inside the admission window of a replacement', () => {
	// Gap 1 is inside the shared reader, gap 2 is the resolver's own ledger read.
	for (const gap of [1, 2]) {
		test(
			`is refused as expired, not read as undeclared: gap ${gap}`,
			async () => {
				const directory = fixture();
				await persist(directory, declaration(directory, 'src/a.ts'));
				const next = declaration(directory, 'src/b.ts');
				const other = commitInGap({ [gap]: replaceWith(directory, next) });
				const commit = internals.beforeDenyLedgerRead;
				internals.beforeDenyLedgerRead = () => {
					commit();
					if (other.gaps === gap)
						holdAdmissionPending(directory, next.generationId);
				};

				const resolution = resolveScopeBindingFromDisk({
					directory,
					taskId: '1.1',
					plan,
					ownerSessionId: 'architect-session',
					requireDeclaration: true,
					includeExpired: true,
				});

				expect(other.results).toMatchObject(COMMITTED);
				expect(resolution).toMatchObject({
					status: 'expired',
					candidates: [{ generationId: next.generationId }],
				});
			},
			TIMEOUT_MS,
		);
	}
});

test(
	'a request-deny that commits after the scan still refuses the row',
	async () => {
		const directory = fixture();
		const child = await activeChild(directory);
		const other = commitInGap({ 2: denyOnly(directory, child) });

		const resolution = resolveScopeBindingFromDisk({
			directory,
			taskId: '1.1',
			plan,
			ownerSessionId: 'coder-session',
		});

		expect(other.results).toMatchObject(DENY_RECORDED);
		expect(resolution).toEqual({ status: 'not_declared' });
		expect(other.gaps).toBe(2);
	},
	TIMEOUT_MS,
);

describe('the repeated scan keeps the arguments of the first one', () => {
	test(
		'a claim is not refused for live capacity',
		async () => {
			const directory = fixture();
			await persist(directory, pendingBinding(directory));
			await unrelated(directory);
			internals.liveBindingCapacity = 1;
			const other = commitInGap({ 1: claimBy(directory, 'coder-winner') });

			const loser = await claimScopeBindingForChildDurably({
				directory,
				parentSessionId: 'architect-session',
				childSessionId: 'coder-loser',
				dispatchCallId: 'task-call',
			});

			expect(other.results).toMatchObject(COMMITTED);
			expect(loser).toMatchObject({
				ok: false,
				code: 'SCOPE_BINDING_ALREADY_CLAIMED',
			});
		},
		TIMEOUT_MS,
	);

	test(
		'a maintenance prune keeps the maintenance scan capacity',
		async () => {
			const directory = fixture();
			await persist(directory, declaration(directory, 'src/a.ts'));
			await unrelated(directory);
			internals.bindingFileScanCapacity = 1;
			const next = declaration(directory, 'src/b.ts');
			const other = commitInGap({ 1: replaceWith(directory, next) });

			const pruned = await pruneScopeBindingTombstones(directory);

			expect(other.results).toMatchObject(COMMITTED);
			expect(pruned).toMatchObject({ ok: true });
			expect(other.gaps).toBe(2);
		},
		TIMEOUT_MS,
	);
});

describe('a scan inside a transaction does not look for a torn read', () => {
	/** A row that stays in the store while the ledger denies it. */
	async function deniedRow(directory: string) {
		const denied = await unrelated(directory);
		await tombstoneScopeBinding(
			directory,
			{ ...denied, revision: denied.revision + 7 },
			'revoked',
		);
		expect(
			getCoordinationState(directory, 'scope-binding', denied.generationId),
		).not.toBeNull();
		return denied;
	}

	test(
		'claim',
		async () => {
			const directory = fixture();
			await persist(directory, pendingBinding(directory));
			const denied = await deniedRow(directory);
			const counter = countReadsInTransaction(directory, denied.generationId);
			try {
				const claimed = await claimScopeBindingForChildDurably({
					directory,
					parentSessionId: 'architect-session',
					childSessionId: 'coder-session',
					dispatchCallId: 'task-call',
				});
				expect(claimed).toMatchObject({ ok: true });
				expect(counter.seen.reads).toBe(0);
			} finally {
				counter.restore();
			}
		},
		TIMEOUT_MS,
	);

	test(
		'replacement',
		async () => {
			const directory = fixture();
			await persist(directory, declaration(directory, 'src/a.ts'));
			const denied = await deniedRow(directory);
			const counter = countReadsInTransaction(directory, denied.generationId);
			try {
				const replaced = await replaceExistingScopeDeclaration({
					directory,
					binding: declaration(directory, 'src/b.ts'),
					replaceExisting: true,
				});
				expect(replaced).toMatchObject({ ok: true });
				expect(counter.seen.reads).toBe(0);
				expect(readAuthoritativeScopeBindingSet(directory)).toMatchObject([
					{ files: ['src/b.ts'] },
				]);
			} finally {
				counter.restore();
			}
		},
		TIMEOUT_MS,
	);
});
