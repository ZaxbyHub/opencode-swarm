/**
 * Release-body amendment records (issue #3966): the manifest validator and
 * the manifest builder.
 *
 * A published release body may be corrected only as a recorded amendment: the
 * manifest keeps the hash the release was published with, names who changed
 * the body and why, and carries the new body hash. The record is validated
 * as strictly when hand-edited as when built, so both are exercised here.
 */

import { afterEach, describe, expect, test } from 'bun:test';
// @ts-expect-error JavaScript CLI module intentionally has no declaration file.
import {
	buildAmendedReleaseManifest,
	MAX_AMENDMENT_ACTOR_CHARS,
	MAX_AMENDMENT_REASON_CHARS,
	MAX_RELEASE_AMENDMENTS,
	validateReleaseAmendments,
} from '../../../scripts/release-notes-fragments.mjs';
import {
	AMENDED_AT,
	amendment,
	CORRECTED_BODY,
	cleanupRoots,
	ORIGINAL_BODY,
	publishedManifest,
	sha256,
} from './_release-amendments-helpers';

afterEach(cleanupRoots);

describe('validateReleaseAmendments', () => {
	test('accepts every manifest written before amendments existed', () => {
		expect(validateReleaseAmendments(publishedManifest())).toEqual([]);
		// Shape-only manifests (the bounds suite writes these) carry none either.
		expect(
			validateReleaseAmendments({ schemaVersion: 1, fragments: [] }),
		).toEqual([]);
	});

	test('accepts a record and a chained second amendment', () => {
		const first = buildAmendedReleaseManifest(publishedManifest(), amendment());
		const [record] = validateReleaseAmendments(first, 'v1.2.3.json');
		expect(record).toEqual({
			reason: amendment().reason,
			actor: amendment().actor,
			amendedAt: AMENDED_AT,
			previousBodySha256: sha256(ORIGINAL_BODY),
			bodySha256: sha256(CORRECTED_BODY),
		});

		const twiceCorrected = CORRECTED_BODY.replace(
			'corrected',
			'corrected again',
		);
		const second = buildAmendedReleaseManifest(
			first,
			amendment(twiceCorrected),
		);
		expect(
			validateReleaseAmendments(second).map((entry) => entry.bodySha256),
		).toEqual([sha256(CORRECTED_BODY), sha256(twiceCorrected)]);
		expect(
			validateReleaseAmendments(second).map(
				(entry) => entry.previousBodySha256,
			),
		).toEqual([sha256(ORIGINAL_BODY), sha256(CORRECTED_BODY)]);
	});

	test('fails closed on a malformed record', () => {
		const valid = buildAmendedReleaseManifest(publishedManifest(), amendment());
		const [record] = valid.amendments;
		const overCap = buildAmendedReleaseManifest(
			publishedManifest(),
			amendment(),
		);
		overCap.amendments = Array.from(
			{ length: MAX_RELEASE_AMENDMENTS + 1 },
			() => record,
		);
		const wrong: Array<[string, unknown]> = [
			['not an array', { ...valid, amendments: record }],
			['empty array', { ...valid, amendments: [] }],
			['over the cap', overCap],
			['null record', { ...valid, amendments: [null] }],
			['missing key', { ...valid, amendments: [{ reason: 'r' }] }],
			['extra key', { ...valid, amendments: [{ ...record, note: 'x' }] }],
			['blank reason', { ...valid, amendments: [{ ...record, reason: '  ' }] }],
			[
				'long reason',
				{
					...valid,
					amendments: [
						{ ...record, reason: 'r'.repeat(MAX_AMENDMENT_REASON_CHARS + 1) },
					],
				},
			],
			['blank actor', { ...valid, amendments: [{ ...record, actor: '' }] }],
			[
				'long actor',
				{
					...valid,
					amendments: [
						{ ...record, actor: 'a'.repeat(MAX_AMENDMENT_ACTOR_CHARS + 1) },
					],
				},
			],
			[
				'date without time',
				{ ...valid, amendments: [{ ...record, amendedAt: '2026-12-01' }] },
			],
			[
				'impossible date',
				{
					...valid,
					amendments: [{ ...record, amendedAt: '2026-13-40T06:00:00Z' }],
				},
			],
			[
				// Date.parse rolls this into March; the calendar check must not.
				'30 February',
				{
					...valid,
					amendments: [{ ...record, amendedAt: '2026-02-30T06:00:00Z' }],
				},
			],
			[
				'hour 24',
				{
					...valid,
					amendments: [{ ...record, amendedAt: '2026-12-01T24:00:00Z' }],
				},
			],
			// Each of these coerces past a bare regular-expression test.
			['tag as an array', { ...valid, tag: ['v1.2.3'] }],
			[
				'previous hash as an array',
				{
					...valid,
					amendments: [
						{ ...record, previousBodySha256: [record.previousBodySha256] },
					],
				},
			],
			[
				'body hash as an array',
				{
					...valid,
					amendments: [{ ...record, bodySha256: [record.bodySha256] }],
				},
			],
			[
				'short hash',
				{ ...valid, amendments: [{ ...record, bodySha256: 'abc' }] },
			],
			[
				'uppercase hash',
				{
					...valid,
					amendments: [
						{ ...record, bodySha256: sha256(CORRECTED_BODY).toUpperCase() },
					],
				},
			],
			[
				'unchanged body',
				{
					...valid,
					amendments: [{ ...record, previousBodySha256: record.bodySha256 }],
				},
			],
			[
				'broken link',
				{
					...valid,
					amendments: [
						record,
						{ ...record, previousBodySha256: 'f'.repeat(64) },
					],
				},
			],
			[
				'manifest without a tag',
				(() => {
					const { tag: _tag, ...rest } = valid;
					return rest;
				})(),
			],
		];
		for (const [label, manifest] of wrong) {
			expect(() => validateReleaseAmendments(manifest)).toThrow(
				/malformed release amendment record/,
				label,
			);
		}
	});

	test('fails closed when the chain does not end at the recorded body hash', () => {
		const valid = buildAmendedReleaseManifest(publishedManifest(), amendment());
		expect(() =>
			validateReleaseAmendments({
				...valid,
				releaseBodySha256: '0'.repeat(64),
			}),
		).toThrow(
			/release amendment chain does not end at the recorded body hash: release manifest/,
		);
		expect(() => validateReleaseAmendments(valid, 'v9.9.9.json')).not.toThrow();
	});

	test('accepts a leap day and a prerelease tag', () => {
		const leap = buildAmendedReleaseManifest(publishedManifest(), {
			...amendment(),
			amendedAt: '2028-02-29T23:59:59Z',
		});
		expect(validateReleaseAmendments(leap)[0].amendedAt).toBe(
			'2028-02-29T23:59:59Z',
		);

		const prerelease = buildAmendedReleaseManifest(
			{ ...publishedManifest(), tag: 'v1.2.3-rc.1' },
			amendment(),
		);
		expect(validateReleaseAmendments(prerelease)).toHaveLength(1);
		expect(prerelease.amendments[0].previousBodySha256).toBe(
			sha256(ORIGINAL_BODY),
		);
	});
});

describe('buildAmendedReleaseManifest', () => {
	test('records the correction and keeps everything else in place', () => {
		const published = publishedManifest();
		const amended = buildAmendedReleaseManifest(published, amendment());
		expect(Object.keys(amended)).toEqual([
			...Object.keys(published),
			'amendments',
		]);
		expect(amended).toMatchObject({
			...published,
			releaseBodySha256: sha256(CORRECTED_BODY),
		});
		expect(amended.amendments).toEqual([
			{
				reason: amendment().reason,
				actor: amendment().actor,
				amendedAt: AMENDED_AT,
				previousBodySha256: published.releaseBodySha256,
				bodySha256: sha256(CORRECTED_BODY),
			},
		]);
		// The builder does not mutate its input: the published manifest stays as read.
		expect(published).toEqual(publishedManifest());
		expect(published.amendments).toBeUndefined();
	});

	test('refuses a body that would break the twin copy or change nothing', () => {
		const published = publishedManifest();
		// Each refusal names its own reason: the builder's checks come first and
		// the record validator backs them up, so a message pins which one fired.
		expect(() =>
			buildAmendedReleaseManifest(published, amendment(ORIGINAL_BODY)),
		).toThrow(/amended release body does not change the recorded body/);
		expect(() =>
			buildAmendedReleaseManifest(
				{ ...published, releaseBodySha256: undefined },
				amendment(),
			),
		).toThrow(/amended release body does not change the recorded body/);
		expect(() =>
			buildAmendedReleaseManifest(published, amendment(`${CORRECTED_BODY}\r`)),
		).toThrow(/amended release body must use LF line endings/);
		expect(() =>
			buildAmendedReleaseManifest(published, {
				...amendment(),
				body: undefined,
			}),
		).toThrow(/amended release body is required/);
		expect(() =>
			buildAmendedReleaseManifest(
				{ ...published, tag: 'release' },
				amendment(),
			),
		).toThrow(/invalid release tag: release/);
	});

	test('a record the builder cannot validate is never returned', () => {
		const published = publishedManifest();
		// The validator caps the chain; a ninth amendment must not be produced.
		let manifest = published;
		for (let index = 0; index < MAX_RELEASE_AMENDMENTS; index += 1) {
			manifest = buildAmendedReleaseManifest(
				manifest,
				amendment(`${CORRECTED_BODY}#${index}\n`),
			);
		}
		expect(manifest.amendments).toHaveLength(MAX_RELEASE_AMENDMENTS);
		expect(() =>
			buildAmendedReleaseManifest(
				manifest,
				amendment(`${CORRECTED_BODY}#final\n`),
			),
		).toThrow(/malformed release amendment record/);
	});
});
