import { afterEach, describe, expect, test } from 'bun:test';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import {
	claimScopeBindingForChildDurably,
	clearScopeBindingFromDisk,
	readAuthoritativeScopeBindingSet,
	readDeclaredScopeFilesFromBindings,
	refreshScopeBindingLease,
	resolveAuthorizedPrFeedbackScopeBindingFromDisk,
	resolveAuthorizedScopeBindingDetailed,
	resolveScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import {
	activeChild,
	activePrFeedback,
	COMMITTED,
	claimBy,
	cleanupTornRead,
	commitInGap,
	DENY_RECORDED,
	declaration,
	denyOnly,
	expireRow,
	fixture,
	pendingBinding,
	persist,
	plan,
	replaceWith,
	retire,
	row,
	TIMEOUT_MS,
} from '../../helpers/scope-torn-read';

afterEach(cleanupTornRead);

describe('a scan overtaken by a claim or a replacement is repeated once', () => {
	test(
		'the losing claimer is told that the binding is already claimed',
		async () => {
			const directory = fixture();
			const pending = await persist(directory, pendingBinding(directory));
			const other = commitInGap({ 1: claimBy(directory, 'coder-winner') });

			const loser = await claimScopeBindingForChildDurably({
				directory,
				parentSessionId: 'architect-session',
				childSessionId: 'coder-loser',
				dispatchCallId: 'task-call',
			});

			expect(other.results).toMatchObject(COMMITTED);
			// Before: old rows met the new ledger and gave SCOPE_NOT_DECLARED.
			expect(loser).toMatchObject({
				ok: false,
				code: 'SCOPE_BINDING_ALREADY_CLAIMED',
			});
			expect(readAuthoritativeScopeBindingSet(directory)).toMatchObject([
				{
					ownerSessionId: 'coder-winner',
					predecessorGenerationId: pending.generationId,
				},
			]);
		},
		TIMEOUT_MS,
	);

	test(
		'a scheduling read still sees the declared files',
		async () => {
			const directory = fixture();
			await persist(directory, pendingBinding(directory));
			const other = commitInGap({ 1: claimBy(directory, 'coder-winner') });

			const files = readDeclaredScopeFilesFromBindings({
				directory,
				taskId: '1.1',
				plan,
			});

			expect(other.results).toMatchObject(COMMITTED);
			expect(files).toEqual(['src/a.ts']);
		},
		TIMEOUT_MS,
	);

	// Gap 1 is inside the shared reader, gap 2 is the resolver's own ledger read.
	for (const gap of [1, 2]) {
		test(
			`the resolver finds the replacement committed in gap ${gap}`,
			async () => {
				const directory = fixture();
				await persist(directory, declaration(directory, 'src/a.ts'));
				const next = declaration(directory, 'src/b.ts');
				const other = commitInGap({ [gap]: replaceWith(directory, next) });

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
					status: 'found',
					binding: { generationId: next.generationId, files: ['src/b.ts'] },
				});
			},
			TIMEOUT_MS,
		);
	}

	test(
		'the shared reader repeats once, then only drops the retired row',
		async () => {
			const directory = fixture();
			await persist(directory, declaration(directory, 'src/a.ts'));
			const second = declaration(directory, 'src/b.ts');
			const third = declaration(directory, 'src/c.ts');
			const other = commitInGap({
				1: replaceWith(directory, second),
				2: replaceWith(directory, third),
			});

			expect(readAuthoritativeScopeBindingSet(directory)).toEqual([]);

			expect(other.results).toMatchObject([{ ok: true }, { ok: true }]);
			expect(other.gaps).toBe(2);
		},
		TIMEOUT_MS,
	);

	test(
		'the resolver repeats once, then reports no declaration',
		async () => {
			const directory = fixture();
			await persist(directory, declaration(directory, 'src/a.ts'));
			const second = declaration(directory, 'src/b.ts');
			const third = declaration(directory, 'src/c.ts');
			const other = commitInGap({
				2: replaceWith(directory, second),
				4: replaceWith(directory, third),
			});

			const resolution = resolveScopeBindingFromDisk({
				directory,
				taskId: '1.1',
				plan,
				ownerSessionId: 'architect-session',
				requireDeclaration: true,
				includeExpired: true,
			});

			expect(other.results).toMatchObject([{ ok: true }, { ok: true }]);
			expect(resolution).toEqual({ status: 'not_declared' });
			expect(other.gaps).toBe(4);
		},
		TIMEOUT_MS,
	);
});

describe('a deny that commits during the scan is enforced', () => {
	for (const [label, commit, committed] of [
		['request-deny', denyOnly, DENY_RECORDED],
		['full retirement', retire, COMMITTED],
	] as const) {
		test(
			`lease refresh refuses: ${label}`,
			async () => {
				const directory = fixture();
				const child = await activeChild(directory);
				const other = commitInGap({ 1: commit(directory, child) });

				const refreshed = await refreshScopeBindingLease({
					directory,
					bindingId: child.bindingId,
					generationId: child.generationId,
					expectedRevision: child.revision,
					activeSessionId: 'coder-session',
					taskId: '1.1',
				});

				expect(other.results).toMatchObject(committed);
				// The scan refuses it, not only the later revision check.
				expect(refreshed).toMatchObject({
					ok: false,
					code: 'SCOPE_BINDING_STALE',
					message: expect.stringContaining('Refresh identity is not the exact'),
				});
				expect(row(directory, child)?.revision).toBe(
					label === 'request-deny' ? child.revision : undefined,
				);
			},
			TIMEOUT_MS,
		);

		test(
			`idle revival refuses: ${label}`,
			async () => {
				const directory = fixture();
				const child = await activeChild(directory);
				expireRow(directory, child);
				// Gaps 1 and 2 belong to the resolver, gap 3 to the revival scan.
				const other = commitInGap({ 3: commit(directory, child) });

				const resolution = resolveAuthorizedScopeBindingDetailed({
					directory,
					taskId: '1.1',
					activeSessionId: 'coder-session',
				});

				expect(other.results).toMatchObject(committed);
				expect(resolution.status).toBe('expired');
				// The revival scan itself refuses; a full retirement repeats it once.
				expect(other.gaps).toBe(label === 'request-deny' ? 3 : 4);
				expect(row(directory, child)?.revision).toBe(
					label === 'request-deny' ? child.revision : undefined,
				);
			},
			TIMEOUT_MS,
		);

		test(
			`the PR-feedback resolver refuses: ${label}`,
			async () => {
				const directory = fixture();
				const child = await activePrFeedback(directory);
				clearScopeBindings();
				const other = commitInGap({ 1: commit(directory, child) });

				const resolved = resolveAuthorizedPrFeedbackScopeBindingFromDisk({
					directory,
					activeSessionId: 'coder-session',
					taskId: '1.1',
				});

				expect(other.results).toMatchObject(committed);
				expect(resolved).toBeNull();
			},
			TIMEOUT_MS,
		);
	}

	// Positive controls: without the commit, both fixtures above do resolve.
	test(
		'the idle-revival and PR-feedback fixtures resolve when nothing is denied',
		async () => {
			const lapsed = fixture();
			expireRow(lapsed, await activeChild(lapsed));
			expect(
				resolveAuthorizedScopeBindingDetailed({
					directory: lapsed,
					taskId: '1.1',
					activeSessionId: 'coder-session',
				}).status,
			).toBe('found');

			const directory = fixture();
			const child = await activePrFeedback(directory);
			clearScopeBindings();
			expect(
				resolveAuthorizedPrFeedbackScopeBindingFromDisk({
					directory,
					activeSessionId: 'coder-session',
					taskId: '1.1',
				})?.generationId,
			).toBe(child.generationId);
		},
		TIMEOUT_MS,
	);

	test(
		'session teardown succeeds when another process retired the row first',
		async () => {
			const directory = fixture();
			const child = await activeChild(directory);
			const other = commitInGap({ 1: retire(directory, child) });

			const cleared = clearScopeBindingFromDisk({ directory, binding: child });

			expect(other.results).toMatchObject(COMMITTED);
			expect(cleared).toMatchObject({ ok: true });
		},
		TIMEOUT_MS,
	);

	test(
		'a denied row that still exists does not cause a second scan',
		async () => {
			const directory = fixture();
			const child = await activeChild(directory);
			const other = commitInGap({ 1: denyOnly(directory, child) });

			expect(readAuthoritativeScopeBindingSet(directory)).toEqual([]);
			expect(other.results).toMatchObject(DENY_RECORDED);
			expect(other.gaps).toBe(1);
		},
		TIMEOUT_MS,
	);
});
