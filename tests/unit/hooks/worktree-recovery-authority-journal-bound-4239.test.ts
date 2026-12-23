import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	claimWorktreeRecoveryAuthority,
	publishWorktreeRecoveryAuthority,
	releaseWorktreeRecoveryClaim,
} from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const fixtures: Array<ReturnType<typeof createSafeTestDir>> = [];
afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

type Entry = { authorityDigest: string; state: string };

/** Publish one authority, then claim and release it (journal entries). */
async function claimAndRelease(directory: string, name: string) {
	const lanePath = path.join(directory, name);
	const published = publishWorktreeRecoveryAuthority(directory, {
		originalCallID: `call-${name}`,
		parentSessionId: 'parent',
		taskId: '1.1',
		reservationId: `reservation-${name}`,
		generation: 1,
		canonicalBranch: name,
		canonicalPath: lanePath,
		laneBranch: name,
		lanePath,
		expectedPrimaryHead: 'a'.repeat(40),
		sourceBaseOid: 'b'.repeat(40),
		sourceHeadOid: 'c'.repeat(40),
		targetHeadOid: 'd'.repeat(40),
		strategy: 'merge',
	});
	if (!published.ok) throw new Error(published.code);
	const { authorityDigest } = published.authority;
	const claim = await claimWorktreeRecoveryAuthority(directory, {
		authorityDigest,
		claimantCallID: `claim-${name}`,
		claimantSessionId: 'parent',
		leaseMs: 60_000,
		createChildSession: () => `child-${name}`,
	});
	if (!claim.ok || !claim.authority.claim) throw new Error('claim failed');
	const released = releaseWorktreeRecoveryClaim(directory, {
		authorityDigest,
		claimantCallID: `claim-${name}`,
		claimRevision: claim.authority.claim.claimRevision,
		rawToken: claim.rawToken,
	});
	if (!released.ok) throw new Error(released.code);
	return authorityDigest;
}

/** Append `count` copies of the journal's last entry, then record new ones. */
async function padThenRecord(
	digestFor: (index: number, digest: string) => string,
) {
	const fixture = createSafeTestDir('recovery-journal-bound-4239-');
	fixtures.push(fixture);
	const directory = fixture.dir;
	const first = await claimAndRelease(directory, 'first');
	const second = await claimAndRelease(directory, 'second');
	const file = _internals.getClaimJournalPath(directory);
	const journal = JSON.parse(fs.readFileSync(file, 'utf8')) as {
		entries: Entry[];
	};
	const last = journal.entries.at(-1) as Entry;
	for (let index = 0; index < 600; index++) {
		journal.entries.push({
			...last,
			authorityDigest: digestFor(index, last.authorityDigest),
		});
	}
	fs.writeFileSync(file, JSON.stringify(journal));
	await claimAndRelease(directory, 'third');
	const entries = (
		JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Entry[] }
	).entries;
	return { entries, first, second };
}

test('eviction keeps the latest entry of every authority before FIFO', async () => {
	const { entries, first, second } = await padThenRecord((_, digest) => digest);

	expect(entries).toHaveLength(512);
	expect(entries.filter((e) => e.authorityDigest === first)).toEqual([
		expect.objectContaining({ state: 'RELEASED' }),
	]);
	expect(entries.some((e) => e.authorityDigest === second)).toBe(true);
});

test('falls back to FIFO when the latest entries alone exceed the bound', async () => {
	const { entries, first } = await padThenRecord((index) =>
		index.toString(16).padStart(64, '0'),
	);

	expect(entries).toHaveLength(512);
	expect(entries.some((e) => e.authorityDigest === first)).toBe(false);
});
