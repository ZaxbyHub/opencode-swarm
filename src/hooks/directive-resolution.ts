import type { ReceiptMembership } from './knowledge-receipt-ledger.js';

export const isViolation = (outcome: string): boolean =>
	outcome === 'violated' || outcome === 'contradicted';

function isSatisfied({ terminal }: ReceiptMembership): boolean {
	if (terminal?.authorized_transition) return true;
	if (terminal?.outcome === 'applied') return true;
	return (
		(terminal?.outcome === 'ignored' || terminal?.outcome === 'n_a') &&
		Boolean(terminal.reason?.trim())
	);
}

/**
 * Whether one directive of one session still needs an answer. `members` are all
 * its receipts in the phase. The phase gate and the advice for a full receipt
 * journal share this rule. It is resolved when at least one receipt has a
 * satisfying answer and a later `applied` follows every violation. An
 * authorized override is an accepted violation, not an open one. `unremediated`
 * are the receipts whose violation has no later `applied`.
 */
export function directiveResolution(members: readonly ReceiptMembership[]): {
	resolved: boolean;
	violated: boolean;
	unremediated: ReceiptMembership[];
} {
	const violations = members.filter(
		({ terminal }) =>
			terminal &&
			!terminal.authorized_transition &&
			isViolation(terminal.outcome),
	);
	let lastApplied = '';
	for (const { terminal } of members) {
		if (terminal?.outcome === 'applied' && terminal.committed_at > lastApplied)
			lastApplied = terminal.committed_at;
	}
	const unremediated = violations.filter(
		({ terminal }) => terminal && lastApplied <= terminal.committed_at,
	);
	return {
		resolved: unremediated.length === 0 && members.some(isSatisfied),
		violated: violations.length > 0,
		unremediated,
	};
}
