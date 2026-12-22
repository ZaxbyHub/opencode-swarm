import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	claimWorktreeRecoveryAuthority,
	publishWorktreeRecoveryAuthority,
	releaseWorktreeRecoveryClaim,
	retireWorktreeRecoveryAuthorityForCommittedSettlement,
	scanWorktreeRecoveryAuthoritiesForRecovery,
	type WorktreeRecoveryImmutableIdentityInput,
	type WorktreeRecoverySettlementRetirementIdentity,
} from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { withFrozenClock } from '../../helpers/test-clock';

type Fixture = ReturnType<typeof createSafeTestDir>;

const fixtures: Fixture[] = [];

function makeAuthority(
	directory: string,
	patch: Partial<WorktreeRecoveryImmutableIdentityInput> = {},
): WorktreeRecoveryImmutableIdentityInput {
	const lanePath = path.join(directory, '.swarm-worktrees', 'task-2-1');
	return {
		originalCallID: 'call-A',
		parentSessionId: 'parent-1',
		taskId: '2.1',
		reservationId: 'reservation-1',
		generation: 7,
		canonicalBranch: 'swarm/task-2-1',
		canonicalPath: lanePath,
		laneBranch: 'lane/task-2-1',
		lanePath,
		expectedPrimaryHead: 'a'.repeat(40),
		sourceBaseOid: 'b'.repeat(40),
		sourceHeadOid: 'c'.repeat(40),
		targetHeadOid: 'd'.repeat(40),
		strategy: 'merge',
		...patch,
	};
}

function retirementIdentity(
	authority: WorktreeRecoveryImmutableIdentityInput,
): WorktreeRecoverySettlementRetirementIdentity {
	return {
		reservationId: authority.reservationId,
		generation: authority.generation,
		canonicalBranch: authority.canonicalBranch,
		canonicalPath: authority.canonicalPath,
		laneBranch: authority.laneBranch,
		lanePath: authority.lanePath,
		expectedPrimaryHead: authority.expectedPrimaryHead,
		sourceBaseOid: authority.sourceBaseOid,
		sourceHeadOid: authority.sourceHeadOid,
		strategy: authority.strategy,
	};
}

function createDirectory(): string {
	const fixture = createSafeTestDir('worktree-recovery-retirement-4239-');
	fixtures.push(fixture);
	return fixture.dir;
}

function publish(
	directory: string,
	input: WorktreeRecoveryImmutableIdentityInput,
): void {
	const result = publishWorktreeRecoveryAuthority(directory, input);
	if (!result.ok) throw new Error(result.code);
}

function updateAuthorities(
	directory: string,
	update: (
		authorities: Array<Record<string, unknown>>,
	) => Array<Record<string, unknown>>,
): void {
	const storePath = _internals.getRecoveryStorePath(directory);
	const store = JSON.parse(fs.readFileSync(storePath, 'utf8')) as {
		authorities: Array<Record<string, unknown>>;
		[key: string]: unknown;
	};
	store.authorities = update(store.authorities);
	fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8');
}

function retire(
	directory: string,
	input: WorktreeRecoveryImmutableIdentityInput,
	resolveIdentity: () =>
		| WorktreeRecoverySettlementRetirementIdentity
		| undefined,
) {
	return retireWorktreeRecoveryAuthorityForCommittedSettlement(
		directory,
		{
			originalCallID: input.originalCallID,
			parentSessionId: input.parentSessionId,
			taskId: input.taskId,
		},
		resolveIdentity,
	);
}

afterEach(() => {
	for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe('issue #4239 committed settlement authority retirement', () => {
	test('proves absence from a strict empty store without deriving mutable identity', () => {
		const directory = createDirectory();
		let resolved = false;
		const result = retire(directory, makeAuthority(directory), () => {
			resolved = true;
			return undefined;
		});

		expect(result).toEqual({ ok: true, outcome: 'absent' });
		expect(resolved).toBe(false);
	});

	test('finalizes exactly one preserved matching authority by its stored digest', () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		publish(directory, authority);

		const result = retire(directory, authority, () =>
			retirementIdentity(authority),
		);

		expect(result).toEqual({ ok: true, outcome: 'retired' });
		expect(
			JSON.parse(
				fs.readFileSync(_internals.getRecoveryStorePath(directory), 'utf8'),
			).authorities[0].status,
		).toBe('finalized');
		expect(
			retire(directory, authority, () => retirementIdentity(authority)),
		).toEqual({ ok: true, outcome: 'already-finalized' });
	});

	test('returns idempotent success when every same-origin record is finalized', () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		publish(directory, authority);
		updateAuthorities(directory, (authorities) =>
			authorities.map((record) => ({
				...record,
				status: 'finalized',
				finalizedAt: 1,
			})),
		);

		const result = retire(directory, authority, () => undefined);

		expect(result).toEqual({ ok: true, outcome: 'already-finalized' });
	});

	test('refuses identity mismatch and ambiguous non-finalized authorities', () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		publish(directory, authority);
		expect(
			retire(directory, authority, () => ({
				...retirementIdentity(authority),
				generation: authority.generation + 1,
			})),
		).toEqual({ ok: false, code: 'identity_mismatch' });

		publish(
			directory,
			makeAuthority(directory, { targetHeadOid: 'e'.repeat(40) }),
		);
		expect(
			retire(directory, authority, () => retirementIdentity(authority)),
		).toEqual({ ok: false, code: 'ambiguous_authority' });
	});

	test('refuses an active claim and an unsupported released record', async () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		const published = publishWorktreeRecoveryAuthority(directory, authority);
		if (!published.ok) throw new Error(published.code);
		const claim = await claimWorktreeRecoveryAuthority(directory, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'claim-call',
			claimantSessionId: 'claim-session',
			now: 1_000,
			leaseMs: 500,
			createChildSession: () => 'claim-child',
		});
		if (!claim.ok) throw new Error(claim.code);
		expect(
			retire(directory, authority, () => retirementIdentity(authority)),
		).toEqual({ ok: false, code: 'active_claim' });

		updateAuthorities(directory, (authorities) =>
			authorities.map((record) => ({
				...record,
				status: 'released',
				claim: undefined,
			})),
		);
		expect(
			retire(directory, authority, () => retirementIdentity(authority)),
		).toEqual({ ok: false, code: 'uncertain_store' });
	});

	test('a committed recovery claimant retires the exact claimed authority on replay', async () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		const published = publishWorktreeRecoveryAuthority(directory, authority);
		if (!published.ok) throw new Error(published.code);
		const claim = await claimWorktreeRecoveryAuthority(directory, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'recovery-call',
			claimantSessionId: 'recovery-session',
			now: 1_000,
			leaseMs: 500,
			createChildSession: () => 'recovery-child',
		});
		if (!claim.ok) throw new Error(claim.code);
		const claimant = {
			...authority,
			originalCallID: 'recovery-call',
			parentSessionId: 'recovery-session',
		};
		const replayIdentity = {
			...retirementIdentity(authority),
			expectedPrimaryHead: 'f'.repeat(40),
			sourceBaseOid: 'f'.repeat(40),
		};

		expect(
			retire(directory, claimant, () => ({
				...retirementIdentity(authority),
				sourceHeadOid: 'e'.repeat(40),
			})),
		).toEqual({ ok: false, code: 'identity_mismatch' });
		const credential = fs.readFileSync(claim.credentialPath);
		fs.unlinkSync(claim.credentialPath);
		expect(retire(directory, claimant, () => replayIdentity)).toEqual({
			ok: false,
			code: 'active_claim',
		});
		fs.writeFileSync(claim.credentialPath, credential);
		expect(retire(directory, claimant, () => replayIdentity)).toEqual({
			ok: true,
			outcome: 'retired',
		});
		const scanned = scanWorktreeRecoveryAuthoritiesForRecovery(directory);
		if (scanned.status !== 'ok') throw new Error(scanned.status);
		expect(scanned.authorities[0].status).toBe('finalized');
		expect(scanned.authorities[0].claim).toBeUndefined();
	});

	test('a released cleanup-pending claimant retires only through its latest exact journal entry', async () => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		const published = publishWorktreeRecoveryAuthority(directory, authority);
		if (!published.ok) throw new Error(published.code);
		const claim = await claimWorktreeRecoveryAuthority(directory, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'released-call',
			claimantSessionId: 'released-session',
			leaseMs: 60_000,
			createChildSession: () => 'released-child',
		});
		if (!claim.ok || !claim.authority.claim) throw new Error('claim failed');
		const released = releaseWorktreeRecoveryClaim(directory, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'released-call',
			claimRevision: claim.authority.claim.claimRevision,
			rawToken: claim.rawToken,
		});
		if (!released.ok) throw new Error(released.code);
		const claimant = {
			...authority,
			originalCallID: 'released-call',
			parentSessionId: 'released-session',
		};
		const replayIdentity = {
			...retirementIdentity(authority),
			expectedPrimaryHead: 'f'.repeat(40),
		};
		expect(
			retire(
				directory,
				{ ...claimant, parentSessionId: 'wrong-session' },
				() => replayIdentity,
			),
		).toEqual({ ok: false, code: 'uncertain_store' });
		expect(retire(directory, claimant, () => replayIdentity)).toEqual({
			ok: true,
			outcome: 'retired',
		});
		const scanned = scanWorktreeRecoveryAuthoritiesForRecovery(directory);
		if (scanned.status !== 'ok') throw new Error(scanned.status);
		expect(scanned.authorities[0].status).toBe('finalized');
	});

	test.each([
		'canonicalBranch',
		'canonicalPath',
	] as const)('does not retire on a %s mismatch, for publisher or claimant', async (field) => {
		const directory = createDirectory();
		const authority = makeAuthority(directory);
		const published = publishWorktreeRecoveryAuthority(directory, authority);
		if (!published.ok) throw new Error(published.code);
		// A third path: neither the stored canonicalPath nor the directory.
		const mismatched = () => ({
			...retirementIdentity(authority),
			[field]: path.join(directory, 'elsewhere'),
		});
		expect(retire(directory, authority, mismatched)).toEqual({
			ok: false,
			code: 'identity_mismatch',
		});

		const claim = await claimWorktreeRecoveryAuthority(directory, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'recovery-call',
			claimantSessionId: 'recovery-session',
			leaseMs: 60_000,
			createChildSession: () => 'recovery-child',
		});
		if (!claim.ok) throw new Error(claim.code);
		const claimant = {
			...authority,
			originalCallID: 'recovery-call',
			parentSessionId: 'recovery-session',
		};
		expect(retire(directory, claimant, mismatched)).toEqual({
			ok: false,
			code: 'identity_mismatch',
		});
		const scanned = scanWorktreeRecoveryAuthoritiesForRecovery(directory);
		if (scanned.status !== 'ok') throw new Error(scanned.status);
		expect(scanned.authorities[0].status).toBe('claimed');
	});

	test('refuses a legacy store, an uncertain store, and a busy lock', () => {
		const legacyDirectory = createDirectory();
		const legacyPath = _internals.getRecoveryStorePath(legacyDirectory);
		fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
		fs.writeFileSync(
			legacyPath,
			JSON.stringify({ schemaVersion: 1, authorities: [] }),
			'utf8',
		);
		expect(
			retire(legacyDirectory, makeAuthority(legacyDirectory), () => undefined),
		).toEqual({ ok: false, code: 'unsupported_legacy' });

		const uncertainDirectory = createDirectory();
		const uncertainPath = _internals.getRecoveryStorePath(uncertainDirectory);
		fs.mkdirSync(path.dirname(uncertainPath), { recursive: true });
		fs.writeFileSync(uncertainPath, '{', 'utf8');
		expect(
			retire(
				uncertainDirectory,
				makeAuthority(uncertainDirectory),
				() => undefined,
			),
		).toEqual({ ok: false, code: 'uncertain_store' });

		withFrozenClock(() => {
			const busyDirectory = createDirectory();
			const lockPath = path.join(
				busyDirectory,
				'.swarm',
				'locks',
				'worktree-recovery-authority.lock',
			);
			fs.mkdirSync(path.dirname(lockPath), { recursive: true });
			fs.writeFileSync(
				lockPath,
				JSON.stringify({
					nonce: 'busy',
					acquiredAt: Date.now(),
					pid: process.pid,
				}),
				'utf8',
			);
			expect(
				retire(busyDirectory, makeAuthority(busyDirectory), () => undefined),
			).toEqual({ ok: false, code: 'busy' });
		});
	});
});
