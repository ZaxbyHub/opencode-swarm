import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	canonicalMkdtemp,
	cleanupFixtures,
	discloseReviewer,
	expectDispatchFailure,
	expectDispatchRejected,
	FALLBACK_TYPE,
	fs,
	makeLaterTrace,
	mappedReviewPassed45,
	mutateReviewer,
	path,
	phase,
	record,
	releaseReview,
	trackUnreadableArtifact,
	windowsAccount,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('phase 4.5 and phase 4.6 dispatch validation', () => {
	test('refuses an unreadable 08b artifact read by phase 4.6', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		const file = path.join(fixture.trace, '08b-implementation-review.md');
		if (process.platform === 'win32') {
			const acl = Bun.spawnSync({
				cmd: ['icacls', file, '/deny', `${windowsAccount(fixture.repo)}:(R)`],
				cwd: fixture.repo,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 50_000,
			});
			if (acl.exitCode !== 0) throw new Error(acl.stderr.toString());
		} else {
			fs.chmodSync(file, 0);
		}
		trackUnreadableArtifact(file);
		expect(() => fs.readFileSync(file)).toThrow();
		const result = phase(fixture, '4.6');

		expectDispatchFailure(result, 'implementation-review');
	}, 120_000);
});

describe('legacy protocol and ALREADY_FIXED release behavior', () => {
	test('refuses a junctioned 08b artifact outside the trace root', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		const outside = canonicalMkdtemp('dispatch-outside-');

		const junction = path.join(fixture.trace, '08b-implementation-review.md');
		fs.rmSync(junction);
		fs.symlinkSync(outside, junction, 'junction');
		const result = phase(fixture, '4.6');
		expect(result.code).toBe(2);
		expect(result.err).toContain('refusing symlinked trace component');
	}, 120_000);
	test('accepts fresh same-type disclosed fallbacks and warns', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, {
			reviewerType: FALLBACK_TYPE,
			reviewerId: 'fallback-reviewer',
			reviewerDisclosure: 'Reviewer role unavailable.',
			criticType: FALLBACK_TYPE,
			criticId: 'fallback-critic',
			criticDisclosure: 'Critic role unavailable.',
		});
		const result = phase(fixture, '4.6');
		accepted(result, 'OK dispatch-distinct');
		expect(result.out).toContain('WARN dispatch-same-type-fallback');
	}, 120_000);
});
