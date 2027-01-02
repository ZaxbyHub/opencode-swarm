import { findByCorrelationId } from '../background/pending-delegations.js';
import { warn } from '../utils/logger.js';
import { withTimeoutSignal } from '../utils/timeout.js';
import { readPrWorkflowGateState } from './pr-workflow-gate.js';

/** Bounded to a short, loggable message — never store the raw error object. */
const MAX_SESSION_GET_ERROR_LENGTH = 200;

/** Extracts a bounded, human-readable reason from a session.get() error channel. */
function describeSessionGetError(error: unknown): string {
	let raw: string;
	if (error instanceof Error) {
		raw = error.message;
	} else if (typeof error === 'string') {
		raw = error;
	} else if (error && typeof error === 'object') {
		const maybeMessage = (error as { message?: unknown }).message;
		raw =
			typeof maybeMessage === 'string' ? maybeMessage : JSON.stringify(error);
	} else {
		raw = String(error);
	}
	return raw.length > MAX_SESSION_GET_ERROR_LENGTH
		? `${raw.slice(0, MAX_SESSION_GET_ERROR_LENGTH)}...`
		: raw;
}

const MAX_PARENT_DEPTH = 16;
const MAX_TRACKED_SESSION_PARENTS = 512;
/** Longest wait for the host in `resolveParent`. */
const PARENT_LOOKUP_TIMEOUT_MS = 1_000;
/** `resolveParent` does not ask the host again about a session this soon. */
const PARENT_LOOKUP_RETRY_MS = 60_000;
/** `resolveParent` does not read the delegation store again this soon. */
const PARENT_RECHECK_MS = 5_000;

interface SessionGetResult {
	data?: { id?: unknown; parentID?: unknown };
	error?: unknown;
}

interface SessionClient {
	get?: (args: unknown) => Promise<SessionGetResult>;
}

interface ResolverClient {
	session?: unknown;
}

interface SessionEvent {
	type?: unknown;
	properties?: {
		info?: { id?: unknown; parentID?: unknown };
	};
}

function rememberBounded<T>(
	sessions: Map<string, T>,
	sessionID: string,
	value: T,
): void {
	sessions.delete(sessionID);
	sessions.set(sessionID, value);
	while (sessions.size > MAX_TRACKED_SESSION_PARENTS) {
		const oldest = sessions.keys().next().value;
		if (typeof oldest !== 'string') break;
		sessions.delete(oldest);
	}
}

/**
 * Shared single-hop parent resolution (issue #2511 workstream D): observed
 * parent map first, then the durable correlation record, then — only when
 * `allowHostFallback` — the host `session.get` API. Both the enforcement
 * resolver (`createPrWorkflowSessionResolver().resolve`) and the typed
 * observation walk (`resolvePrWorkflowControllerSession`) route through this
 * one helper, so status and enforcement can never disagree about HOW a
 * session's parent is resolved — only about how a failed walk is reported.
 */
async function lookupSessionParent(options: {
	directory: string;
	sessionID: string;
	parents?: Map<string, string>;
	session?: SessionClient;
	allowHostFallback: boolean;
}): Promise<string | null> {
	let parent = options.parents?.get(options.sessionID);
	if (!parent) {
		parent = recordedParent(options.directory, options.sessionID);
	}
	if (!parent && options.allowHostFallback) {
		parent = await askHostForParent(options);
	}
	return parent ?? null;
}

/** The parent in the delegation record of a session. Reads the whole store. */
function recordedParent(
	directory: string,
	sessionID: string,
): string | undefined {
	const recorded = findByCorrelationId(directory, sessionID)?.parentSessionId;
	return (typeof recorded === 'string' && recorded.trim()) || undefined;
}

async function askHostForParent(options: {
	directory: string;
	sessionID: string;
	session?: SessionClient;
	/** Cancels the request on a v1 host. */
	signal?: AbortSignal;
}): Promise<string | undefined> {
	if (!options.session?.get) return undefined;
	const result = await options.session.get({
		path: { id: options.sessionID },
		query: { directory: options.directory },
		...(options.signal ? { signal: options.signal } : {}),
	});
	if (result?.error == null) {
		const candidate = result?.data?.parentID;
		return (typeof candidate === 'string' && candidate.trim()) || undefined;
	}
	// Forward WHY session.get() failed instead of discarding
	// result.error after reading it only as a boolean (issue #2349
	// follow-up) — debug-gated, so no unbounded log growth.
	warn(
		`pr-workflow-session-resolver: session.get(${options.sessionID}) failed while walking ancestor depth`,
		describeSessionGetError(result.error),
	);
	return undefined;
}

/**
 * Typed outcome of the bounded observation walk (issue #2511 workstream D).
 * `gate-owner` carries the caller's gate payload for the resolved owner;
 * `no-gate` means the queried session itself has no parent linkage at the
 * first hop (an ordinary gate-less session, NOT uncertainty); `uncertain`
 * means the delegation chain is missing, cyclic, or depth-exhausted and must
 * be reported as unknown — never as absence.
 */
export type PrWorkflowControllerResolution<T> =
	| { kind: 'gate-owner'; sessionID: string; gate: T }
	| { kind: 'no-gate'; sessionID: string }
	| { kind: 'uncertain'; sessionID: null };

/**
 * Bounded ancestry walk with typed uncertainty (issue #2511 workstream D).
 *
 * The same identity-resolution machinery the enforcement resolver uses
 * (parent map -> `findByCorrelationId` -> host `session.get`), exposed for
 * observation callers that must distinguish "no gate" from "cannot know".
 * The gate-existence predicate is caller-supplied so status can use its
 * recovery reader while enforcement keeps its strict reader — identity
 * resolution stays shared, gate reading stays role-appropriate.
 *
 * Null-preservation rule: the host `session.get` fallback may resolve ONLY
 * the first hop (the direct-controller case, where the queried session has no
 * durable correlation record). Every later hop must come from durable
 * records; a missing, cyclic, or depth-exhausted non-first hop resolves to
 * `uncertain` BEFORE any host fallback is consulted.
 */
export async function resolvePrWorkflowControllerSession<T>(options: {
	directory: string;
	sessionID: string;
	/** Gate reader; a truthy payload marks its session as the gate owner. */
	readGate: (sessionID: string) => Promise<T | null | undefined>;
	/** Host client whose `session.get` may resolve only the first hop. */
	client?: ResolverClient;
	/** Optional shared parent map (e.g. the enforcement resolver's own map). */
	parents?: Map<string, string>;
}): Promise<PrWorkflowControllerResolution<T>> {
	const original = options.sessionID.trim();
	if (!original) return { kind: 'no-gate', sessionID: options.sessionID };
	const session = options.client?.session as SessionClient | undefined;
	let current = original;
	const visited = new Set<string>();
	for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
		if (visited.has(current)) {
			return { kind: 'uncertain', sessionID: null };
		}
		visited.add(current);
		let gate: Awaited<ReturnType<typeof options.readGate>>;
		try {
			gate = await options.readGate(current);
		} catch {
			// A corrupt/unreadable gate record is store uncertainty, not a walk
			// abort: the typed contract holds even when the gate reader throws
			// (review P-005).
			return { kind: 'uncertain', sessionID: null };
		}
		if (gate !== null && gate !== undefined) {
			return { kind: 'gate-owner', sessionID: current, gate };
		}
		const parent = await lookupSessionParent({
			directory: options.directory,
			sessionID: current,
			parents: options.parents,
			session,
			allowHostFallback: depth === 0,
		});
		if (!parent) {
			// First hop with no linkage at all is an ordinary gate-less session
			// (the queried session is its own answer). A later hop with no
			// durable record is a broken chain — typed uncertainty.
			if (depth === 0) return { kind: 'no-gate', sessionID: original };
			return { kind: 'uncertain', sessionID: null };
		}
		if (options.parents) rememberBounded(options.parents, current, parent);
		current = parent;
	}
	return { kind: 'uncertain', sessionID: null };
}

/** Resolve a child tool call back to the nearest ancestor owning a durable PR gate. */
export function createPrWorkflowSessionResolver(options: {
	directory: string;
	client?: ResolverClient;
}) {
	const session = options.client?.session as SessionClient | undefined;
	const parents = new Map<string, string>();
	/** Sessions that the host had no parent for, and when to ask again. */
	const unresolved = new Map<string, number>();
	/** Parents that `resolveParent` checked, and when to check them again. */
	const checked = new Map<string, { parent: string; until: number }>();
	/** Open host lookups of `resolveParent`. Each ends at the time limit. */
	const lookups = new Map<string, Promise<string | undefined>>();

	const observeEvent = (input: { event: unknown }): void => {
		const event = input.event as SessionEvent | undefined;
		if (event?.type !== 'session.created' && event?.type !== 'session.updated')
			return;
		const child = event.properties?.info?.id;
		const parent = event.properties?.info?.parentID;
		if (
			typeof child === 'string' &&
			child.trim() &&
			typeof parent === 'string' &&
			parent.trim()
		) {
			rememberBounded(parents, child.trim(), parent.trim());
		}
	};

	const resolve = async (sessionID: string): Promise<string> => {
		const original = sessionID.trim();
		if (!original) return sessionID;
		let current = original;
		const visited = new Set<string>();
		for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
			if (visited.has(current)) break;
			visited.add(current);
			if (await readPrWorkflowGateState(options.directory, current))
				return current;

			const found = await lookupSessionParent({
				directory: options.directory,
				sessionID: current,
				parents,
				session,
				allowHostFallback: true,
			});
			// An event can name the parent during the lookup.
			const parent = parents.get(current) ?? found;
			if (!parent) return original;
			rememberBounded(parents, current, parent);
			current = parent;
		}
		return original;
	};

	/** Ask the host within the time limit. Calls at the same time share this. */
	const askHostInTime = (sessionID: string): Promise<string | undefined> => {
		let lookup = lookups.get(sessionID);
		if (!lookup) {
			lookup = withTimeoutSignal(
				(signal) =>
					askHostForParent({
						directory: options.directory,
						sessionID,
						session,
						signal,
					}),
				_internals.parentLookupTimeoutMs,
				new Error('session parent lookup timed out'),
			)
				.catch(() => undefined)
				.finally(() => lookups.delete(sessionID));
			rememberBounded(lookups, sessionID, lookup);
		}
		return lookup;
	};

	/**
	 * The direct parent of a session (issue #4364): undefined when it is unknown,
	 * null when two sources disagree. One hop only, never throws. The host has a
	 * time limit; the read of the delegation store is synchronous and has none, so
	 * a known parent is used again for a few seconds, and an unknown one until the
	 * host is asked again. An event that names another parent ends that at once. A
	 * new delegation record is seen at the next check.
	 */
	const resolveParent = async (
		sessionID: string,
	): Promise<string | null | undefined> => {
		const child = sessionID.trim();
		if (!child) return undefined;
		const observed = parents.get(child);
		const last = checked.get(child);
		if (last && last.parent === observed && last.until > _internals.now()) {
			return last.parent;
		}
		if (!observed && (unresolved.get(child) ?? 0) > _internals.now()) {
			return undefined;
		}
		try {
			const recorded = _internals.recordedParent(options.directory, child);
			if (observed && recorded && observed !== recorded) return null;
			let parent = recorded ?? observed;
			if (!parent) {
				parent = await askHostInTime(child);
				// An event can name a parent during the lookup.
				const seen = parents.get(child);
				if (seen && parent && seen !== parent) return null;
				parent ??= seen;
			}
			if (parent && parent !== child) {
				rememberBounded(parents, child, parent);
				rememberBounded(checked, child, {
					parent,
					until: _internals.now() + PARENT_RECHECK_MS,
				});
				return parent;
			}
		} catch {
			// Unknown, like a session without a parent.
		}
		rememberBounded(
			unresolved,
			child,
			_internals.now() + PARENT_LOOKUP_RETRY_MS,
		);
		return undefined;
	};

	return { observeEvent, resolve, resolveParent };
}

/** Test seam for the bounds of `resolveParent`. */
export const _internals = {
	now: (): number => Date.now(),
	parentLookupTimeoutMs: PARENT_LOOKUP_TIMEOUT_MS,
	recordedParent,
};
