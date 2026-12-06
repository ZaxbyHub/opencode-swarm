/**
 * Amendment records only grow (issue #3966).
 *
 * The retention audit judges one tree: with its record removed, an amended
 * manifest reads as an ordinary one. `auditAmendmentHistory` compares the
 * tree with its first parent commit instead. Real git repositories in a
 * temporary directory, one scenario per test; no mocks.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	buildAmendedReleaseManifest,
	validateReleaseAmendments,
} from '../../../scripts/release-notes-fragments.mjs';
import {
	AMENDED_AT,
	amendment,
	auditAmendmentHistory,
	CORRECTED_BODY,
	cleanupRoots,
	commitAll,
	gitIn,
	gitRepository,
	newRoot,
	ORIGINAL_BODY,
	publishedManifest,
	publishedThenAmended,
	sha256,
	writeRelease,
} from './_release-amendments-helpers';

const TWICE_CORRECTED = CORRECTED_BODY.replace('corrected', 'corrected again');

afterEach(cleanupRoots);

const git = gitIn;
const commit = commitAll;
const repository = gitRepository;

describe('auditAmendmentHistory', () => {
	test('a first amendment starts from what the parent recorded and committed', () => {
		const { root, base } = publishedThenAmended();
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: null,
			checked: 1,
			base,
		});
	});

	test('a later amendment appends to the chain and leaves the earlier records alone', () => {
		const { root } = publishedThenAmended();
		const first = buildAmendedReleaseManifest(publishedManifest(), amendment());
		writeRelease(
			root,
			buildAmendedReleaseManifest(first, amendment(TWICE_CORRECTED)),
			TWICE_CORRECTED,
		);
		commit(root, 'amended again');
		const result = auditAmendmentHistory(root);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBeNull();
	});

	test('refuses a removed record', () => {
		const { root, first } = publishedThenAmended();
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'record removed');
		// The comparison is with the parent commit, the one that carried the record.
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`release amendment history: v1\\.2\\.3\\.json: amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test('refuses a rewritten record', () => {
		const { root } = publishedThenAmended();
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		amended.amendments[0].reason = 'a different reason';
		writeRelease(root, amended, CORRECTED_BODY);
		const parent = commit(root, 'record rewritten');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/amendment records removed or rewritten relative to commit/,
		);
	});

	test('refuses an invented starting hash', () => {
		const root = repository();
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		const invented = 'a'.repeat(64);
		const forged = {
			...publishedManifest(),
			releaseBodySha256: sha256(CORRECTED_BODY),
			amendments: [
				{
					reason: 'claims a body that was never published',
					actor: 'fixture',
					amendedAt: AMENDED_AT,
					previousBodySha256: invented,
					bodySha256: sha256(CORRECTED_BODY),
				},
			],
		};
		// Well formed as a record; only the comparison with the parent refuses it.
		expect(() => validateReleaseAmendments(forged)).not.toThrow();
		writeRelease(root, forged, CORRECTED_BODY);
		commit(root, 'forged');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/first amendment record does not start from the body recorded and committed at/,
		);
	});

	test("refuses a first record when the parent's committed copy is not the recorded body", () => {
		// The parent's manifest says one hash and its history copy holds another:
		// there is no trustworthy base to start an amendment from.
		const root = repository();
		const driftedBody = ORIGINAL_BODY.replace('original', 'drifted');
		writeRelease(root, publishedManifest(), driftedBody);
		commit(root, 'published, copy drifted');
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		commit(root, 'amended');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/first amendment record does not start from the body recorded and committed at/,
		);

		// Starting from what the copy hashes to is not enough either: the
		// parent must have recorded that hash.
		const other = repository();
		writeRelease(other, publishedManifest(), driftedBody);
		commit(other, 'published, copy drifted');
		const fromCopy = {
			...publishedManifest(),
			releaseBodySha256: sha256(CORRECTED_BODY),
			amendments: [
				{
					reason: 'starts from the copy',
					actor: 'fixture',
					amendedAt: AMENDED_AT,
					previousBodySha256: sha256(driftedBody),
					bodySha256: sha256(CORRECTED_BODY),
				},
			],
		};
		writeRelease(other, fromCopy, CORRECTED_BODY);
		commit(other, 'amended');
		expect(() => auditAmendmentHistory(other)).toThrow(
			/first amendment record does not start from the body recorded and committed at/,
		);
	});

	test('refuses an amendment recorded in the change that creates the manifest', () => {
		const root = repository();
		git(root, ['commit', '-q', '--allow-empty', '-m', 'no manifest yet']);
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		commit(root, 'manifest and amendment together');
		expect(() => auditAmendmentHistory(root)).toThrow(
			/first amendment record does not start from the body recorded and committed at/,
		);
	});

	test('refuses a deleted manifest', () => {
		const { root, first } = publishedThenAmended();
		unlinkSync(path.join(root, 'docs/releases/manifests/v1.2.3.json'));
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), ORIGINAL_BODY);
		commit(root, 'manifest deleted, copy reverted');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amended release manifest deleted relative to commit ${first}`,
			),
		);
	});

	test('refuses a manifest renamed to an alias that carries no record', () => {
		const { root, first } = publishedThenAmended();
		unlinkSync(path.join(root, 'docs/releases/manifests/v1.2.3.json'));
		writeRelease(
			root,
			publishedManifest(CORRECTED_BODY),
			undefined,
			'v9.9.9.json',
		);
		writeFileSync(path.join(root, 'docs/releases/v1.2.3.md'), CORRECTED_BODY);
		commit(root, 'manifest renamed');
		// The base's amended manifest is gone from HEAD. The alias carries no
		// record, so this check sees only the deletion; the retention audit is
		// what refuses the alias for claiming the same tag.
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amended release manifest deleted relative to commit ${first}`,
			),
		);
	});

	test('compares a stacked change with main, not with the entry before it', () => {
		// A queue group can stack several pull requests: the first removes the
		// record, the second is innocent. The second's parent already lacks the
		// record, so only main shows what the whole group did.
		const { root, first } = publishedThenAmended();
		git(root, ['update-ref', 'refs/remotes/origin/main', first]);
		const amended = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		const { amendments: _removed, ...stripped } = amended;
		writeRelease(root, stripped, CORRECTED_BODY);
		commit(root, 'first entry: record removed');
		writeFileSync(path.join(root, 'unrelated.txt'), 'second entry\n');
		commit(root, 'second entry: an unrelated change');
		expect(() => auditAmendmentHistory(root)).toThrow(
			new RegExp(
				`amendment records removed or rewritten relative to commit ${first}`,
			),
		);
	});

	test('compares a topic branch that merged main with main', () => {
		// The topic branch's own parent predates the release's manifest; main,
		// which it merged, carries the amendment. Only main is the right base.
		const root = repository();
		git(root, ['commit', '-q', '--allow-empty', '-m', 'before the release']);
		const before = git(root, ['rev-parse', 'HEAD']);
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		const amended = commit(root, 'amended');
		git(root, ['update-ref', 'refs/remotes/origin/main', amended]);
		git(root, ['checkout', '-q', '-b', 'topic', before]);
		git(root, [
			'commit',
			'-q',
			'--allow-empty',
			'-m',
			'topic work before the release',
		]);
		git(root, [
			'merge',
			'-q',
			'--no-ff',
			amended,
			'-m',
			'merge main into topic',
		]);
		// Accepted, and nothing to count: the topic carries main's own manifest.
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: null,
			checked: 0,
			base: amended,
		});

		// Without main to compare with, the first parent would be that older
		// topic commit, which has no manifest to start from.
		git(root, ['update-ref', '-d', 'refs/remotes/origin/main']);
		expect(() => auditAmendmentHistory(root)).toThrow(
			/first amendment record does not start from the body recorded and committed at/,
		);
	});

	test('falls back to the first parent when HEAD is main itself', () => {
		// After a push to main, origin/main is HEAD; the merge commit's first
		// parent is the previous main, which is where the amendment starts.
		const { root, base } = publishedThenAmended();
		git(root, ['checkout', '-q', '-b', 'pr']);
		git(root, ['checkout', '-q', '-b', 'main', base]);
		git(root, ['merge', '-q', '--no-ff', 'pr', '-m', 'merge the amendment']);
		git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: null,
			checked: 1,
			base,
		});
	});

	test('reports a checkout with no parent commit and skips the comparison', () => {
		const root = repository();
		writeRelease(
			root,
			buildAmendedReleaseManifest(publishedManifest(), amendment()),
			CORRECTED_BODY,
		);
		commit(root, 'root commit');
		expect(auditAmendmentHistory(root)).toEqual({
			skipped: 'HEAD has no parent commit in this checkout',
			checked: 0,
		});
	});

	test('has nothing to compare while no manifest is amended', () => {
		const root = repository();
		writeRelease(root, publishedManifest(), ORIGINAL_BODY);
		commit(root, 'published');
		writeRelease(root, publishedManifest(CORRECTED_BODY), CORRECTED_BODY);
		commit(root, 'republished');
		expect(auditAmendmentHistory(root).checked).toBe(0);
	});
});
