import { sanitizeDiagnosticText } from './path-identity.js';
import { isScopeBindingPastAgeCeiling } from './scope-binding.js';
import type { DurableScopeBindingResolution } from './scope-persistence.js';

function candidateSummary(
	resolution: Extract<
		DurableScopeBindingResolution,
		{ status: 'ambiguous' | 'expired' }
	>,
): string {
	const shown = resolution.candidates
		.slice(0, 4)
		.map(
			(candidate) =>
				`${candidate.bindingId.slice(0, 8)}/${candidate.generationId.slice(0, 8)}@r${candidate.revision}`,
		);
	const omitted = Math.max(0, resolution.totalCandidates - shown.length);
	return `[${shown.join(', ')}${omitted > 0 ? `, ... (+${omitted} more)` : ''}]`;
}

/** One bounded, single-line recovery contract for durable binding lookup failures. */
export function formatScopeResolutionDiagnostic(input: {
	resolution: DurableScopeBindingResolution;
	taskId: string | null;
	sessionId: string;
}): string | null {
	const task = sanitizeDiagnosticText(input.taskId ?? 'unknown', 128);
	const session = sanitizeDiagnosticText(input.sessionId, 128);
	if (input.resolution.status === 'ambiguous') {
		return `SCOPE_BINDING_AMBIGUOUS: ${input.resolution.totalCandidates} exact live generations match task ${task} and session ${session}; candidates ${candidateSummary(input.resolution)}. ACTION[architect]: call declare_scope with replace_existing=true for this task/workspace, then dispatch a new Task call.`;
	}
	if (input.resolution.status === 'expired') {
		const { candidates, totalCandidates } = input.resolution;
		const iso = (milliseconds: number): string =>
			Number.isFinite(milliseconds)
				? new Date(milliseconds).toISOString()
				: 'unknown';
		// F-014: prefer the resolver's age-cap facts computed over the FULL
		// expired set; the candidates array carries only the first 8 shown.
		// Fall back to the shown slice for resolutions built without them.
		const ageCaps = input.resolution.ageCaps ?? {
			count: candidates.filter((candidate) =>
				isScopeBindingPastAgeCeiling(candidate),
			).length,
			maxLeaseExpiresAt: Number.NaN,
		};
		const overAgeLease = Number.isFinite(ageCaps.maxLeaseExpiresAt)
			? ageCaps.maxLeaseExpiresAt
			: Math.max(
					...candidates
						.filter((candidate) => isScopeBindingPastAgeCeiling(candidate))
						.map((candidate) => candidate.expiresAt),
				);
		let cause: string;
		if (totalCandidates > 0 && ageCaps.count === totalCandidates) {
			// Every expired candidate is over-age. An over-age candidate can
			// carry a FUTURE lease (the age cap fires before expiresAt);
			// calling that "expired while idle" with a future timestamp
			// contradicts itself. Name the actual cause instead. Wording is
			// kept byte-stable for the F-021 test pin.
			cause = `exceeded the declaration age cap (MAX_SCOPE_BINDING_AGE_MS); leaseExpiresAt=${iso(overAgeLease)}`;
		} else if (ageCaps.count > 0) {
			// F-001/F-007: a MIXED set (some over-age, some idle-lapsed or
			// pending). Name the cap for the over-age subset only, with THAT
			// subset's lease — never one candidate's cause or deadline
			// attributed to the whole result.
			cause = `expired; ${ageCaps.count} of ${totalCandidates} candidates exceeded the declaration age cap (MAX_SCOPE_BINDING_AGE_MS); leaseExpiresAt=${iso(overAgeLease)}`;
		} else {
			// F-012/R1: active-lease facts also come from the FULL set — the
			// shown slice alone can miss a future lease past index 8, and a
			// shown mix of lapsed and active candidates must not be reported
			// as one whole-set cause.
			const active = input.resolution.activeLeases ?? {
				count: candidates.filter(
					(candidate) => candidate.expiresAt > Date.now(),
				).length,
				maxLeaseExpiresAt: Number.NaN,
			};
			const activeMax = Number.isFinite(active.maxLeaseExpiresAt)
				? active.maxLeaseExpiresAt
				: Math.max(
						...candidates
							.filter((candidate) => candidate.expiresAt > Date.now())
							.map((candidate) => candidate.expiresAt),
					);
			if (totalCandidates > 0 && active.count === totalCandidates) {
				// Every expired candidate still holds its lease: admission-
				// pending deny evidence or a deny overlay put it here.
				// "Expired while idle" with a future timestamp would
				// contradict itself.
				cause = `denied while its lease is still active; leaseExpiresAt=${iso(activeMax)}`;
			} else if (active.count > 0) {
				// Mixed set: some lapsed, some still active — name the subset.
				cause = `expired; ${active.count} of ${totalCandidates} candidates still hold an active lease (deny-ledger entry); leaseExpiresAt=${iso(activeMax)}`;
			} else {
				const lastExpiry = Math.max(
					...candidates.map((candidate) => candidate.expiresAt),
				);
				cause = `expired while idle; expiredAt=${iso(lastExpiry)}`;
			}
		}
		return `SCOPE_BINDING_EXPIRED: the exact generation for task ${task} and session ${session} ${cause}; candidates ${candidateSummary(input.resolution)}. ACTION[architect]: call declare_scope with replace_existing=true for this task/workspace, then dispatch a new Task call.`;
	}
	if (input.resolution.status === 'overloaded') {
		return 'SCOPE_BINDING_STORE_OVERLOADED: the complete live binding set exceeds the safe admission budget. ACTION[architect]: complete or expire terminal tasks, then retry declare_scope.';
	}
	if (input.resolution.status === 'store_unreadable') {
		// Issue #3889 RC1: non-capacity durable-read failures (a malformed or
		// workspace-mismatched row, an import or ledger read error) surface as
		// their own fail-closed class — never the capacity remedy. The
		// recovery text names the REAL store: the authoritative rows are
		// scope-binding rows in the project coordination DB (.swarm/swarm.db);
		// .swarm/scopes only holds the non-authorizing legacy v1 projection,
		// so cleaning it recovers nothing.
		return 'SCOPE_BINDING_STORE_UNREADABLE: the durable scope binding store could not be read (malformed or workspace-mismatched rows with namespace scope-binding in the coordination_state table of .swarm/swarm.db); resolution is fail-closed. ACTION[architect]: run /swarm reset-session for the session that owns the rows, or delete the offending scope-binding rows from .swarm/swarm.db manually, then retry.';
	}
	return null;
}
