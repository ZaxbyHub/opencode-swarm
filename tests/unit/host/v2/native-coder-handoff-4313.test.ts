import { expect, test } from 'bun:test';
import { installCoderHarness, replayNativeCoder } from './_async-coder-harness';

installCoderHarness();
test.each([
	'native',
	'explicit',
])('4313 %s running coder with repeated edits', async (scenario) => {
	const result = await replayNativeCoder(scenario);
	expect(result).toMatchObject({
		background: true,
		status: 'consumed',
		generationStatus: 'ready',
		pending: 0,
		fingerprints: [result.expected],
	});
}, 60_000);

test('4313 isolated completion rejection gives lane recovery guidance', async () => {
	const result = await replayNativeCoder('isolated');
	expect(result.dispatchRefusal).toContain('REVIEWER_HANDOFF_REJECTED');
}, 60_000);

test('4313 drift after successful edits fails closed and names the mismatch', async () => {
	const result = await replayNativeCoder('drift');
	expect(result.refusal).toContain(
		'if ingestion cannot recover, commit or safely set aside uncommitted edits to establish a clean baseline for shared-root work, then re-dispatch the coder',
	);
	expect(result.dispatchRefusal).toContain('REVIEWER_HANDOFF_REJECTED');
	expect(result.dispatchRefusal).toContain(
		'ACTION[architect]: if ingestion cannot recover, commit or safely set aside uncommitted edits to establish a clean baseline for shared-root work, then re-dispatch the coder',
	);
	expect(result).toMatchObject({
		refusal: expect.stringMatching(
			/^REVIEWER_HANDOFF_REJECTED: .*handoff rejected \(background coder scope handoff could not be reconstructed exactly \(fingerprint content changed\)\)/,
		),
		reason:
			'background coder scope handoff could not be reconstructed exactly (fingerprint content changed)',
	});
}, 60_000);
