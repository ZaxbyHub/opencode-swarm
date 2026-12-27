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

test('4313 drift after successful edits fails closed and names the mismatch', async () => {
	const result = await replayNativeCoder('drift');
	expect(result).toMatchObject({
		refusal: expect.stringMatching(/^REVIEWER_HANDOFF_PENDING: .*handoff/),
		reason:
			'background coder scope handoff could not be reconstructed exactly (fingerprint content changed)',
	});
}, 60_000);
