import { expect, test } from 'bun:test';
import { directiveResolution } from '../../../src/hooks/directive-resolution.js';
import type { ReceiptMembership } from '../../../src/hooks/knowledge-receipt-ledger.js';

const at = (second: number): string =>
	new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const receipt = (outcome: string, second: number): ReceiptMembership =>
	({ terminal: { outcome, committed_at: at(second) } }) as ReceiptMembership;

test('a directive is resolved when an applied answer follows every violation', () => {
	const resolved = (...members: ReceiptMembership[]) =>
		directiveResolution(members).resolved;
	expect(resolved(receipt('violated', 1), receipt('applied', 2))).toBe(true);
	expect(
		resolved(
			receipt('applied', 3),
			receipt('contradicted', 2),
			receipt('applied', 1),
		),
	).toBe(true);
	expect(resolved(receipt('violated', 2), receipt('applied', 1))).toBe(false);
	expect(resolved(receipt('violated', 1), receipt('applied', 1))).toBe(false);
	expect(
		resolved(
			receipt('violated', 1),
			receipt('applied', 2),
			receipt('violated', 3),
		),
	).toBe(false);
});

test('the cost grows with the number of receipts, not with its square (#4364)', () => {
	const count = 400;
	let reads = 0;
	const members = Array.from({ length: count }, (_, index) => {
		const outcome = index < count - 1 ? 'violated' : 'applied';
		const { terminal } = receipt(outcome, index);
		return {
			get terminal() {
				reads++;
				return terminal;
			},
		} as ReceiptMembership;
	});
	expect(directiveResolution(members).resolved).toBe(true);
	expect(reads).toBeLessThanOrEqual(count * 10);
});
