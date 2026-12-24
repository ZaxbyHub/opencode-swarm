/**
 * Production applier for durably parked native-subagent completions (#4094 +
 * the 2026-12-08 field variant, task 3.10 Teil-2b). Wired by src/index.ts
 * into `maintainBackgroundDelegations({ onPendingCompletion })` at the
 * post-init and session-close maintenance points.
 *
 * The applier replays the parked envelope through the SAME observer pipeline
 * as a live event (claim + settlement landing + closeout + advisory). The
 * synthesized event re-runs the observer's identity checks against the
 * durable row, so application widens nothing — a fabricated or foreign
 * notice has no matching row and never applies. Success is decided ONLY by
 * the durable row state afterwards (the row carries a REAL terminal result —
 * not the synthetic `stale` liveness terminal), never by the observer call's
 * own outcome.
 */

import { markNativeCompletionProviderError } from './native-completion-provenance.js';
import type { PendingCompletionEntry } from './pending-completions.js';
import { findDelegationForCompletion } from './pending-delegations.js';
import { parseTaskEnvelope } from './task-envelope.js';

/** The slice of the completion observer the applier drives. */
export interface ParkedCompletionObserver {
	event: (input: { event: unknown }) => Promise<void>;
}

export interface CreateParkedCompletionApplierOptions {
	observer: ParkedCompletionObserver;
	/** Project root that owns the delegation store and the parked entries. */
	directory: string;
}

export function createParkedCompletionApplier(
	options: CreateParkedCompletionApplierOptions,
): (entry: PendingCompletionEntry) => Promise<boolean> {
	const { observer, directory } = options;
	return async (entry) => {
		try {
			const part = {
				type: 'text',
				synthetic: true,
				sessionID: entry.parentSessionId,
				text: entry.text,
			};
			// Pump entries are native v2 notices. Missing optional classification
			// in an old entry means unclassified; it must not be inferred from its
			// replayed display text. The observer-sourced v2 path records both
			// true and false when the native parser saw an error state.
			const providerTransient =
				entry.providerTransient ??
				(entry.source === 'pump' && entry.state === 'error'
					? false
					: undefined);
			const parsed =
				providerTransient !== undefined && entry.state === 'error'
					? parseTaskEnvelope(entry.text)
					: undefined;
			if (
				providerTransient !== undefined &&
				parsed?.state === 'error' &&
				parsed.sessionId === entry.childSessionId &&
				typeof parsed.errorText === 'string'
			) {
				markNativeCompletionProviderError(part, {
					errorText: parsed.errorText,
					transient: providerTransient,
				});
			}
			await observer.event({
				event: {
					type: 'message.part.updated',
					properties: {
						part,
					},
				},
			});
		} catch {
			// Fall through to the durable row-state check below.
		}
		try {
			const lookup = await findDelegationForCompletion(
				directory,
				entry.childSessionId,
			);
			if (!lookup || lookup.source === 'uncertain') return false;
			const terminal = lookup.record.terminalResult;
			// A synthetic liveness terminal (stale sweep / idle flip that won a
			// race with this replay) is NOT an application: report failure so
			// the reconcile retires the entry as `superseded`, never `applied`.
			return terminal !== undefined && terminal.status !== 'stale';
		} catch {
			return false;
		}
	};
}
