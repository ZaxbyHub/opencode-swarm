import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plan } from '../../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	getCoordinationState,
	getProjectDb,
} from '../../../src/db';
import {
	clearScopeBindings,
	createClaimedScopeBinding,
	createPrFeedbackScopeBinding,
	createScopeBinding,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	claimScopeBindingForChildDurably,
	clearScopeBindingFromDisk,
	flushScopeBindingMaintenance,
	persistAndRegisterScopeBinding,
	readAuthoritativeScopeBindingSet,
	readDeclaredScopeFilesFromBindings,
	refreshScopeBindingLease,
	resolveAuthorizedPrFeedbackScopeBindingFromDisk,
	resolveAuthorizedScopeBindingDetailed,
	resolveScopeBindingFromDisk,
} from '../../../src/scope/scope-persistence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..', '..');
const SCOPE_PERSISTENCE_URL = pathToFileURL(
	path.join(REPO_ROOT, 'src', 'scope', 'scope-persistence.ts'),
).href;
const TIMEOUT_MS = 60_000;

const plan: Plan = {
	schema_version: '1.0.0',
	title: 'Scope torn read',
	swarm: 'default',
	current_phase: 1,
	phases: [
		{
			id: 1,
			name: 'Fix',
			status: 'in_progress',
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'pending',
					size: 'small',
					description: 'read rows and ledger',
					depends: [],
					files_touched: ['src/a.ts'],
				},
			],
		},
	],
};

const originalHook = _scopePersistenceInternals.beforeDenyLedgerRead;
const cleanups: Array<() => void> = [];

afterEach(() => {
	_scopePersistenceInternals.beforeDenyLedgerRead = originalHook;
	clearScopeBindings();
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture(): string {
	const created = createSafeTestDir('scope-torn-read-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(created.dir, '.swarm', 'plan.json'),
		JSON.stringify(plan),
	);
	return created.dir;
}

async function persist(
	directory: string,
	binding: ScopeBinding | null,
): Promise<ScopeBinding> {
	if (!binding) throw new Error('binding fixture failed');
	const persisted = await persistAndRegisterScopeBinding(directory, binding);
	if (!persisted.ok) throw new Error(persisted.message);
	await flushScopeBindingMaintenance(directory);
	return persisted.value;
}

function pendingBinding(directory: string): ScopeBinding | null {
	return createScopeBinding({
		directory,
		plan,
		taskId: '1.1',
		files: ['src/a.ts'],
		ownerSessionId: 'architect-session',
		ownerMessageId: 'task-call',
		dispatchCallId: 'task-call',
		source: 'plan',
	});
}

function declaration(directory: string, file: string): ScopeBinding {
	const binding = createScopeBinding({
		directory,
		plan,
		taskId: '1.1',
		files: [file],
		ownerSessionId: 'architect-session',
		ownerMessageId: `declare-${file}`,
		source: 'declare_scope',
	});
	if (!binding) throw new Error('declaration fixture failed');
	return binding;
}

async function activeChild(directory: string): Promise<ScopeBinding> {
	const parent = pendingBinding(directory);
	if (!parent) throw new Error('pending binding fixture failed');
	return persist(
		directory,
		createClaimedScopeBinding(parent, {
			parentSessionId: 'architect-session',
			childSessionId: 'coder-session',
			dispatchCallId: 'task-call',
		}),
	);
}

async function activePrFeedback(directory: string): Promise<ScopeBinding> {
	const binding = createPrFeedbackScopeBinding({
		directory,
		taskId: '1.1',
		files: ['src/a.ts'],
		ownerSessionId: 'coder-session',
		ownerMessageId: 'task-call',
		workflowSessionId: 'architect-session',
		workflowRevisionDigest: 'digest',
		dispatchCallId: 'task-call',
		activation: 'active',
	});
	return persist(
		directory,
		binding && {
			...binding,
			parentOwnerSessionId: 'architect-session',
			parentCallId: 'task-call',
			childSessionId: 'coder-session',
		},
	);
}

/** Let the lease lapse as wall-clock drift would: in the row, inside the revival window. */
function expireRow(directory: string, binding: ScopeBinding): void {
	const lapsed = { ...binding, expiresAt: binding.declaredAt - 1_000 };
	getProjectDb(directory).run(
		'UPDATE coordination_state SET payload = ? WHERE namespace = ? AND entity_key = ?',
		[JSON.stringify(lapsed), 'scope-binding', binding.generationId],
	);
	clearScopeBindings();
}

type Commit = { fn: string; args: unknown[] };

const claimBy = (directory: string, childSessionId: string): Commit => ({
	fn: 'claimScopeBindingForChildDurably',
	args: [
		{
			directory,
			parentSessionId: 'architect-session',
			childSessionId,
			dispatchCallId: 'task-call',
		},
	],
});
const replaceWith = (directory: string, binding: ScopeBinding): Commit => ({
	fn: 'replaceExistingScopeDeclaration',
	args: [{ directory, binding, replaceExisting: true }],
});
const retire = (directory: string, binding: ScopeBinding): Commit => ({
	fn: 'tombstoneScopeBinding',
	args: [directory, binding, 'revoked'],
});
/** A stale revision makes the production path commit the deny and keep the row. */
const denyOnly = (directory: string, binding: ScopeBinding): Commit =>
	retire(directory, { ...binding, revision: binding.revision + 7 });

/**
 * Commit from a second process, between a binding scan and the deny-ledger
 * read that follows it. `commits` maps the ordinal of that gap (1 = first) to
 * the call. A second process, because its in-memory denials must not help here.
 */
function commitInGap(commits: Record<number, Commit>) {
	const seen: { gaps: number; results: unknown[] } = { gaps: 0, results: [] };
	_scopePersistenceInternals.beforeDenyLedgerRead = () => {
		seen.gaps += 1;
		const commit = commits[seen.gaps];
		if (!commit) return;
		const worker = spawnSync(
			process.execPath,
			[
				'-e',
				`const scope = await import(${JSON.stringify(SCOPE_PERSISTENCE_URL)});
const { fn, args } = JSON.parse(process.env.SCOPE_COMMIT);
process.stdout.write(JSON.stringify(await scope[fn](...args)));`,
			],
			{
				cwd: REPO_ROOT,
				encoding: 'utf8',
				env: { ...process.env, SCOPE_COMMIT: JSON.stringify(commit) },
				stdio: ['ignore', 'pipe', 'pipe'],
				timeout: 20_000,
			},
		);
		seen.results.push(
			worker.status === 0
				? JSON.parse(worker.stdout)
				: { status: worker.status, stderr: worker.stderr },
		);
	};
	return seen;
}

function row(directory: string, binding: ScopeBinding) {
	return getCoordinationState(directory, 'scope-binding', binding.generationId);
}

const DENY_RECORDED = [{ ok: false, code: 'SCOPE_BINDING_STALE' }];
const COMMITTED = [{ ok: true }];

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
