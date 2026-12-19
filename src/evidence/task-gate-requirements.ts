import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type {
	TaskEvidence,
	TaskWorkflowTransitionEvent,
} from '../gate-evidence.js';
import { validateSwarmPath } from '../hooks/utils.js';
import type { ReviewRouteEvidence } from '../review/routing-enforcement.js';
import { assertProjectRoot } from '../utils/project-boundary.js';
import { atomicWriteFile } from './task-file.js';

const MAX_TASK_GATE_REQUIREMENTS_BYTES = 256 * 1024;

type DurableRouteBinding = ReviewRouteEvidence & {
	sessionId: string;
	taskId: string;
	slotId: string;
	callId: string;
	childSessionId: string;
	generation: number;
};

const TaskGateRequirementsReceiptSchema = z
	.object({
		schemaVersion: z.literal(1),
		taskId: z.string().min(1).max(120),
		generation: z.number().int().min(0),
		normalizedRole: z.string().min(1).max(120),
		testEngineerExempt: z.boolean().nullable(),
		requiredGates: z.array(z.string()).min(1).max(16),
		sourceEvent: z.string().min(1).max(120),
		sourceTransitionId: z.string().min(1).max(200).nullable(),
		recordedAt: z.string().min(1).max(128),
		routeBinding: z
			.object({
				role: z.enum(['reviewer', 'test_engineer']),
				identity: z.string().trim().min(1).max(256),
				sessionId: z.string().trim().min(1).max(256),
				taskId: z.string().trim().min(1).max(120),
				slotId: z.string().trim().min(1).max(256),
				callId: z.string().trim().min(1).max(256),
				childSessionId: z.string().trim().min(1).max(256),
				generation: z.number().int().nonnegative(),
			})
			.strict()
			.optional(),
		previousChainHash: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.nullable(),
		chainHash: z.string().regex(/^[a-f0-9]{64}$/),
	})
	.strict();

export type TaskGateRequirementsReceipt = z.infer<
	typeof TaskGateRequirementsReceiptSchema
>;

export function taskGateRequirementsReceiptPath(
	directory: string,
	taskId: string,
): string {
	return validateSwarmPath(
		directory,
		path.join('evidence', 'task-gate-requirements', `${taskId}.jsonl`),
	);
}

function samePath(left: string, right: string): boolean {
	const normalize = (value: string) =>
		process.platform === 'win32'
			? path.resolve(value).toLowerCase()
			: path.resolve(value);
	return normalize(left) === normalize(right);
}

function assertSafeRequirementsParent(
	directory: string,
	create: boolean,
): string {
	assertProjectRoot(directory, undefined, 'task gate requirements');
	const rootStat = fs.lstatSync(directory);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		throw new Error(
			'TASK_GATE_REQUIREMENTS_UNREADABLE: project root is not a regular directory',
		);
	}
	const canonicalRoot = fs.realpathSync(directory);
	// A direct project-root symlink is rejected above.  An alias in an ancestor
	// (for example macOS's /var -> /private/var) is not a redirected project
	// root, so continue exclusively from the canonical root below.
	const segments = ['.swarm', 'evidence', 'task-gate-requirements'];
	let current = canonicalRoot;
	for (const segment of segments) {
		current = path.join(current, segment);
		let info: fs.Stats;
		try {
			info = fs.lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				if (!create) return current;
				try {
					fs.mkdirSync(current);
				} catch (mkdirError) {
					if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
						throw mkdirError;
					}
				}
				info = fs.lstatSync(current);
			} else {
				throw error;
			}
		}
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(
				'TASK_GATE_REQUIREMENTS_UNREADABLE: receipt parent is redirected or not a directory',
			);
		}
		const canonicalCurrent = fs.realpathSync(current);
		if (!samePath(canonicalCurrent, current)) {
			throw new Error(
				'TASK_GATE_REQUIREMENTS_UNREADABLE: receipt parent escaped the project root',
			);
		}
	}
	return current;
}

function safeTaskGateRequirementsReceiptPath(
	directory: string,
	taskId: string,
	createParent: boolean,
): string {
	const parent = assertSafeRequirementsParent(directory, createParent);
	return path.join(parent, `${taskId}.jsonl`);
}

function sha256(value: string): string {
	return createHash('sha256').update(value).digest('hex');
}

function canonicalReceiptPayload(
	receipt: Omit<TaskGateRequirementsReceipt, 'chainHash'>,
): string {
	const routeBinding = receipt.routeBinding
		? {
				role: receipt.routeBinding.role,
				identity: receipt.routeBinding.identity,
				sessionId: receipt.routeBinding.sessionId,
				taskId: receipt.routeBinding.taskId,
				slotId: receipt.routeBinding.slotId,
				callId: receipt.routeBinding.callId,
				childSessionId: receipt.routeBinding.childSessionId,
				generation: receipt.routeBinding.generation,
			}
		: undefined;
	return JSON.stringify({
		schemaVersion: receipt.schemaVersion,
		taskId: receipt.taskId,
		generation: receipt.generation,
		normalizedRole: receipt.normalizedRole,
		testEngineerExempt: receipt.testEngineerExempt,
		requiredGates: [...receipt.requiredGates],
		sourceEvent: receipt.sourceEvent,
		sourceTransitionId: receipt.sourceTransitionId,
		recordedAt: receipt.recordedAt,
		...(routeBinding ? { routeBinding } : {}),
		previousChainHash: receipt.previousChainHash,
	});
}

function computeChainHash(
	receipt: Omit<TaskGateRequirementsReceipt, 'chainHash'>,
): string {
	return sha256(canonicalReceiptPayload(receipt));
}

function routeBindingFromEvent(
	event: TaskWorkflowTransitionEvent,
): DurableRouteBinding | undefined {
	if (event.type !== 'stage_b_completed' || !event.routeBinding)
		return undefined;
	const binding = event.routeBinding;
	if (
		binding.role !== event.gate ||
		!binding.sessionId ||
		!binding.taskId ||
		!binding.slotId ||
		!binding.callId ||
		!binding.childSessionId ||
		typeof binding.generation !== 'number'
	) {
		return undefined;
	}
	return binding as DurableRouteBinding;
}

function readBoundedTextFile(filePath: string): string | null {
	let pathStat: fs.Stats;
	try {
		pathStat = fs.lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
		throw new Error(
			'TASK_GATE_REQUIREMENTS_UNREADABLE: receipt path is not a regular file',
		);
	}
	if (pathStat.size > MAX_TASK_GATE_REQUIREMENTS_BYTES) {
		throw new Error(
			`TASK_GATE_REQUIREMENTS_OVERSIZED: ${pathStat.size} bytes exceeds ${MAX_TASK_GATE_REQUIREMENTS_BYTES}`,
		);
	}
	const descriptor = fs.openSync(
		filePath,
		fs.constants.O_RDONLY |
			((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0),
	);
	try {
		const openedStat = fs.fstatSync(descriptor);
		if (
			!openedStat.isFile() ||
			openedStat.dev !== pathStat.dev ||
			openedStat.ino !== pathStat.ino
		) {
			throw new Error(
				'TASK_GATE_REQUIREMENTS_UNREADABLE: receipt changed while being opened',
			);
		}
		if (openedStat.size > MAX_TASK_GATE_REQUIREMENTS_BYTES) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_OVERSIZED: ${openedStat.size} bytes exceeds ${MAX_TASK_GATE_REQUIREMENTS_BYTES}`,
			);
		}
		return fs.readFileSync(descriptor, 'utf-8');
	} finally {
		fs.closeSync(descriptor);
	}
}

export async function readTaskGateRequirementsReceipts(
	directory: string,
	taskId: string,
): Promise<TaskGateRequirementsReceipt[]> {
	const filePath = safeTaskGateRequirementsReceiptPath(
		directory,
		taskId,
		false,
	);
	const text = readBoundedTextFile(filePath);
	if (text === null) return [];
	const receipts: TaskGateRequirementsReceipt[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		const parsed = TaskGateRequirementsReceiptSchema.parse(JSON.parse(line));
		if (
			parsed.taskId !== taskId ||
			(parsed.routeBinding !== undefined &&
				parsed.routeBinding.taskId !== taskId)
		) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_IDENTITY_MISMATCH: expected ${taskId}, found ${parsed.taskId}`,
			);
		}
		const { chainHash, ...withoutChainHash } = parsed;
		const expectedHash = computeChainHash(withoutChainHash);
		if (expectedHash !== chainHash) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_CHAIN_MISMATCH: receipt for ${taskId} failed hash validation`,
			);
		}
		const previousChainHash = receipts.at(-1)?.chainHash ?? null;
		if (parsed.previousChainHash !== previousChainHash) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_CHAIN_MISMATCH: receipt for ${taskId} failed linkage validation`,
			);
		}
		receipts.push(parsed);
	}
	return receipts;
}

/** Synchronous twin used by the synchronous Stage-B and status predicates. */
export function readTaskGateRequirementsReceiptsSync(
	directory: string,
	taskId: string,
): TaskGateRequirementsReceipt[] {
	const filePath = safeTaskGateRequirementsReceiptPath(
		directory,
		taskId,
		false,
	);
	const text = readBoundedTextFile(filePath);
	if (text === null) return [];
	const receipts: TaskGateRequirementsReceipt[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		const parsed = TaskGateRequirementsReceiptSchema.parse(JSON.parse(line));
		if (
			parsed.taskId !== taskId ||
			(parsed.routeBinding !== undefined &&
				parsed.routeBinding.taskId !== taskId)
		) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_IDENTITY_MISMATCH: expected ${taskId}, found ${parsed.taskId}`,
			);
		}
		const { chainHash, ...withoutChainHash } = parsed;
		if (computeChainHash(withoutChainHash) !== chainHash) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_CHAIN_MISMATCH: receipt for ${taskId} failed hash validation`,
			);
		}
		const previousChainHash = receipts.at(-1)?.chainHash ?? null;
		if (parsed.previousChainHash !== previousChainHash) {
			throw new Error(
				`TASK_GATE_REQUIREMENTS_CHAIN_MISMATCH: receipt for ${taskId} failed linkage validation`,
			);
		}
		receipts.push(parsed);
	}
	return receipts;
}

/** Durable accepted-mutation facts for one task, from the requirements chain. */
export interface AcceptedMutationReceiptJustification {
	/** Parsed `recordedAt` of the receipt, in epoch ms. */
	recordedAtMs: number;
	/** The transition that carried the accepted mutation (e.g. `background-coder:ses_…`). */
	sourceTransitionId: string | null;
	/** Workflow generation the receipt was recorded under. */
	generation: number;
}

/**
 * Latest chain-verified coder `accepted_mutation` receipt for a task from the
 * append-only requirements ledger.
 *
 * Background-dispatched coder rounds never write a coder-settlement WAL, so
 * for those tasks THIS receipt is the only durable proof that a coder mutation
 * was ever accepted — exactly the fact the settlement-WAL recovery paths
 * demand (issue-class: campaign-rebuild Stage-A wedge, where the delivery was
 * committed before the rebuild and re-dispatches settle as
 * `dispatch_no_mutation` forever).
 *
 * Returns null when the ledger exists but carries no coder accepted_mutation
 * receipt. A corrupt chain (hash/linkage/identity) propagates the
 * `TASK_GATE_REQUIREMENTS_*` error: corrupted durable state must never
 * justify a recovery.
 */
export async function latestAcceptedMutationReceipt(
	directory: string,
	taskId: string,
): Promise<AcceptedMutationReceiptJustification | null> {
	const receipts = await readTaskGateRequirementsReceipts(directory, taskId);
	let latest: AcceptedMutationReceiptJustification | null = null;
	for (const receipt of receipts) {
		if (receipt.normalizedRole !== 'coder') continue;
		if (receipt.sourceEvent !== 'accepted_mutation') continue;
		const parsed = Date.parse(receipt.recordedAt);
		if (!Number.isFinite(parsed)) continue;
		if (latest === null || parsed >= latest.recordedAtMs) {
			latest = {
				recordedAtMs: parsed,
				sourceTransitionId: receipt.sourceTransitionId,
				generation: receipt.generation,
			};
		}
	}
	return latest;
}

/**
 * Reconstructs exact route evidence from the append-only durable requirement
 * chain. Rows collapse to one entry per (role, identity), latest row winning:
 * a retry for the same call/child/generation rewrites that dispatch's row, and
 * a Stage-B re-dispatch of the same gate cycle appends a NEW row for the SAME
 * route identity with a different call/child (the reclamation path in
 * resolveBackgroundStageBRoute). The chain keeps both rows for audit, but the
 * reconstructed evidence must never present one identity twice — duplicate
 * identities fail every downstream barrier with ROUTE_RECEIPT_DUPLICATE.
 * Latest-wins mirrors the in-memory "a retry replaces the same deterministic
 * slot binding" contract in reserveStageBRouteEvidence; distinct identities
 * (distinct route slots) always remain distinct entries.
 */
function collapseLatestRouteEvidence(
	bindings: Iterable<ReviewRouteEvidence>,
): ReviewRouteEvidence[] {
	const latestByIdentity = new Map<string, ReviewRouteEvidence>();
	for (const binding of bindings) {
		latestByIdentity.set(`${binding.role}\u0000${binding.identity}`, binding);
	}
	return [...latestByIdentity.values()];
}

/**
 * Task-scoped (ALL parent sessions) audit view of the chain's route bindings.
 * Never feed it to the session-bound route predicate: rows another parent
 * session appended fail it with ROUTE_RECEIPT_SESSION_MISMATCH. Session-bound
 * consumers use sessionRouteEvidenceFromTaskGateRequirements; this view is for
 * audit and for discovering which sessions bound route evidence.
 */
export function routeEvidenceFromTaskGateRequirements(
	receipts: readonly TaskGateRequirementsReceipt[],
): ReviewRouteEvidence[] {
	return collapseLatestRouteEvidence(
		receipts.flatMap((receipt) =>
			receipt.routeBinding ? [receipt.routeBinding] : [],
		),
	);
}

/**
 * Session-scoped durable route evidence for one parent session's Stage-B
 * admission.
 *
 * The requirements chain is task-scoped and append-only across EVERY parent
 * session that ever dispatched the task (session-continuation heads, recovery
 * re-dispatches). Rows bound to a different parent session are legitimate
 * audit history, but they are not evidence for THIS session's route: the
 * route receipt — and therefore the Stage-B admission it authorizes — is
 * session-bound, so a foreign row can neither authorize this session's
 * evidence publication nor satisfy its completeness barrier.
 *
 * The session filter runs BEFORE the latest-wins collapse. Collapsing first
 * would let a later foreign row for an identity mask an earlier row the same
 * identity settled under THIS session, silently dropping this session's own
 * durable proof. Filtering first keeps this session's rows authoritative for
 * its own route no matter what other sessions appended afterwards.
 *
 * Feeding the unfiltered task-scoped view into a session-scoped admission
 * instead collapses to foreign-session bindings and trips
 * ROUTE_RECEIPT_SESSION_MISMATCH fail-fast on the first foreign row —
 * poisoning every later generation of a multi-session task (four terminal
 * reviewer/test-engineer verdicts lost this way on one task).
 */
export function sessionRouteEvidenceFromTaskGateRequirements(
	receipts: readonly TaskGateRequirementsReceipt[],
	parentSessionId: string,
): ReviewRouteEvidence[] {
	return collapseLatestRouteEvidence(
		receipts.flatMap((receipt) =>
			receipt.routeBinding?.sessionId === parentSessionId
				? [receipt.routeBinding]
				: [],
		),
	);
}

/** Positive proof that an evidence chain predates v1 route-bound receipts. */
export function isLegacyTaskGateRequirementsChain(
	receipts: readonly TaskGateRequirementsReceipt[],
): boolean {
	return (
		receipts.length > 0 && receipts.every((receipt) => !receipt.routeBinding)
	);
}

function deriveReceiptRole(
	event: TaskWorkflowTransitionEvent,
): { normalizedRole: string; testEngineerExempt: boolean | null } | null {
	switch (event.type) {
		case 'accepted_mutation':
		case 'dispatch_attempted':
		case 'dispatch_no_mutation':
			if (
				typeof event.agentType === 'string' &&
				event.agentType.trim().length > 0
			) {
				return {
					normalizedRole: event.agentType.trim(),
					testEngineerExempt:
						event.agentType === 'coder'
							? event.context?.testEngineerExempt === true
							: null,
				};
			}
			return null;
		case 'stage_b_completed':
		case 'gate_recorded':
			return {
				normalizedRole: event.gate,
				testEngineerExempt: null,
			};
		case 'stage_b_route_reconciled':
			// Issue #4229: a workflow-only transition (reviewer_run -> tests_run)
			// with no gate role and no route binding. It changes neither the
			// required gate set nor the generation, so it appends no
			// requirements receipt. Explicit so the choice is visible.
			return null;
		default:
			return null;
	}
}

function shouldAppendReceipt(
	current: TaskEvidence | null,
	next: TaskEvidence,
	role: { normalizedRole: string; testEngineerExempt: boolean | null },
): boolean {
	if (next.required_gates.length === 0) return false;
	const currentGeneration = current?.workflow?.generation ?? -1;
	const nextGeneration = next.workflow?.generation ?? -1;
	if (current === null) return true;
	if (
		JSON.stringify(current.required_gates) !==
		JSON.stringify(next.required_gates)
	) {
		return true;
	}
	if ((current.test_engineer_exempt ?? null) !== role.testEngineerExempt) {
		return true;
	}
	return currentGeneration !== nextGeneration;
}

export async function appendTaskGateRequirementsReceiptIfNeeded(
	directory: string,
	taskId: string,
	current: TaskEvidence | null,
	next: TaskEvidence,
	event: TaskWorkflowTransitionEvent,
): Promise<void> {
	const role = deriveReceiptRole(event);
	const routeBinding = routeBindingFromEvent(event);
	if (routeBinding && routeBinding.taskId !== taskId) {
		throw new Error(
			`TASK_GATE_REQUIREMENTS_ROUTE_IDENTITY_MISMATCH: expected ${taskId}, found ${routeBinding.taskId}`,
		);
	}
	if (!role || (!shouldAppendReceipt(current, next, role) && !routeBinding)) {
		return;
	}

	const filePath = safeTaskGateRequirementsReceiptPath(directory, taskId, true);
	const receipts = await readTaskGateRequirementsReceipts(directory, taskId);
	const latest = receipts.at(-1);
	const baseReceipt = {
		schemaVersion: 1 as const,
		taskId,
		generation: next.workflow?.generation ?? 0,
		normalizedRole: role.normalizedRole,
		testEngineerExempt: role.testEngineerExempt,
		requiredGates: [...next.required_gates],
		sourceEvent: event.type,
		sourceTransitionId: event.transitionId ?? null,
		recordedAt: new Date().toISOString(),
		previousChainHash: latest?.chainHash ?? null,
		...(routeBinding ? { routeBinding } : {}),
	};
	const receipt: TaskGateRequirementsReceipt = {
		...baseReceipt,
		chainHash: computeChainHash(baseReceipt),
	};

	if (
		latest &&
		latest.generation === receipt.generation &&
		latest.normalizedRole === receipt.normalizedRole &&
		latest.testEngineerExempt === receipt.testEngineerExempt &&
		JSON.stringify(latest.requiredGates) ===
			JSON.stringify(receipt.requiredGates) &&
		latest.sourceTransitionId === receipt.sourceTransitionId &&
		JSON.stringify(latest.routeBinding ?? null) ===
			JSON.stringify(receipt.routeBinding ?? null)
	) {
		return;
	}

	const lines = [...receipts, receipt].map((entry) => JSON.stringify(entry));
	assertSafeRequirementsParent(directory, false);
	await atomicWriteFile(filePath, `${lines.join('\n')}\n`);
}
