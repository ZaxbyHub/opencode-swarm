/**
 * Fixtures for the torn scan of the scope bindings: a second process commits
 * between a binding scan and the deny-ledger read that follows it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plan } from '../../src/config/plan-schema';
import {
	closeAllProjectDbs,
	getCoordinationState,
	getProjectDb,
} from '../../src/db';
import {
	clearScopeBindings,
	createClaimedScopeBinding,
	createPrFeedbackScopeBinding,
	createScopeBinding,
	type ScopeBinding,
} from '../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	flushScopeBindingMaintenance,
	persistAndRegisterScopeBinding,
} from '../../src/scope/scope-persistence';
import { createSafeTestDir } from './safe-test-dir';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const SCOPE_PERSISTENCE_URL = pathToFileURL(
	path.join(REPO_ROOT, 'src', 'scope', 'scope-persistence.ts'),
).href;
export const TIMEOUT_MS = 60_000;

export const plan: Plan = {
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

/** Call from afterEach: restores the seam and removes every fixture. */
export function cleanupTornRead(): void {
	_scopePersistenceInternals.beforeDenyLedgerRead = originalHook;
	clearScopeBindings();
	closeAllProjectDbs();
	while (cleanups.length > 0) cleanups.pop()?.();
}

export function fixture(): string {
	const created = createSafeTestDir('scope-torn-read-');
	cleanups.push(created.cleanup);
	fs.mkdirSync(path.join(created.dir, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(created.dir, '.swarm', 'plan.json'),
		JSON.stringify(plan),
	);
	return created.dir;
}

export async function persist(
	directory: string,
	binding: ScopeBinding | null,
): Promise<ScopeBinding> {
	if (!binding) throw new Error('binding fixture failed');
	const persisted = await persistAndRegisterScopeBinding(directory, binding);
	if (!persisted.ok) throw new Error(persisted.message);
	await flushScopeBindingMaintenance(directory);
	return persisted.value;
}

export function pendingBinding(directory: string): ScopeBinding | null {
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

export function declaration(directory: string, file: string): ScopeBinding {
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

export async function activeChild(directory: string): Promise<ScopeBinding> {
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

export async function activePrFeedback(
	directory: string,
): Promise<ScopeBinding> {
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
export function expireRow(directory: string, binding: ScopeBinding): void {
	const lapsed = { ...binding, expiresAt: binding.declaredAt - 1_000 };
	getProjectDb(directory).run(
		'UPDATE coordination_state SET payload = ? WHERE namespace = ? AND entity_key = ?',
		[JSON.stringify(lapsed), 'scope-binding', binding.generationId],
	);
	clearScopeBindings();
}

export type Commit = { fn: string; args: unknown[] };

export const claimBy = (directory: string, childSessionId: string): Commit => ({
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
export const replaceWith = (
	directory: string,
	binding: ScopeBinding,
): Commit => ({
	fn: 'replaceExistingScopeDeclaration',
	args: [{ directory, binding, replaceExisting: true }],
});
export const retire = (directory: string, binding: ScopeBinding): Commit => ({
	fn: 'tombstoneScopeBinding',
	args: [directory, binding, 'revoked'],
});
/** A stale revision makes the production path commit the deny and keep the row. */
export const denyOnly = (directory: string, binding: ScopeBinding): Commit =>
	retire(directory, { ...binding, revision: binding.revision + 7 });

/** A failure is recorded, not thrown: the reader would catch the throw. */
function workerResult(worker: ReturnType<typeof spawnSync>): unknown {
	const failure = {
		status: worker.status,
		signal: worker.signal,
		error: worker.error?.message,
		stdout: String(worker.stdout),
		stderr: String(worker.stderr),
	};
	if (worker.status !== 0) return failure;
	try {
		return JSON.parse(String(worker.stdout));
	} catch {
		return failure;
	}
}

/**
 * Commit from a second process, between a binding scan and the deny-ledger
 * read that follows it. `commits` maps the ordinal of that gap (1 = first) to
 * the call. A second process, because its in-memory denials must not help here.
 */
export function commitInGap(commits: Record<number, Commit>) {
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
		seen.results.push(workerResult(worker));
	};
	return seen;
}

export function row(directory: string, binding: ScopeBinding) {
	return getCoordinationState(directory, 'scope-binding', binding.generationId);
}

export const DENY_RECORDED = [{ ok: false, code: 'SCOPE_BINDING_STALE' }];
export const COMMITTED = [{ ok: true }];
