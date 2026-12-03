/**
 * The consumption-aware fragment resolution (issue #3745's class).
 *
 * A test must not depend on a pending release fragment staying pending: once
 * a release consumes the fragment, the pull request that materializes that
 * release deletes it from `docs/releases/pending/`, and the release's
 * manifest claims it by path and names the archived body that carries the
 * same text. A pin that read the pending file directly therefore dies with
 * ENOENT on the day the release lands — which is what happened to the
 * writing-tests mock-restore pin when release 7.205.19 was materialized
 * (PR #4003).
 *
 * The resolver has FOUR arms, and each is proven here by an executed
 * fixture rather than by prose:
 *
 *   1. the PENDING file is the SOLE authority while it exists — a manifest
 *      that claims the same slug does not take precedence over it, so a
 *      re-added pending fragment cannot hide behind an archived release;
 *   2. once the pending file is gone, the fragment's MANIFEST CLAIM names
 *      the materialized release body, and the custom-release-notes block of
 *      that body carries the consumed fragments' text;
 *   3. when no manifest claims the fragment, the resolver THROWS — a pin
 *      must never pass on nothing;
 *   4. when a manifest claims it but the materialized body is missing, the
 *      resolver THROWS as well.
 *
 * When MORE THAN ONE release claims the fragment, the NEWEST tag wins: the
 * fragment was carried by the latest release, and a name-blind scan of the
 * release bodies would let unrelated history satisfy the pin.
 *
 * The resolver lives in `tests/helpers/mock-restore-kill-criterion.ts`
 * because the mutation batteries read the same fragment through it, and two
 * copies of a resolution rule can drift. Issue #3855 charters a shared
 * consumption-aware resolver for the whole repository; this one is the
 * narrow instance that the release flow needs today, and it is the seam
 * #3855's shared resolver should absorb.
 */
import { describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
	buildScratch,
	FRAGMENT_REL,
	FRAGMENT_TEST,
	fragmentTextOrArchive,
	readSurfaces,
	resultLineFor,
	runPin,
} from '../../helpers/mock-restore-kill-criterion';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const REL = 'docs/releases/pending/sample-fragment.md';

/** The custom-release-notes markers the release tool writes. */
const NOTES_START = '<!-- custom-release-notes:start -->';
const NOTES_END = '<!-- custom-release-notes:end -->';

function write(root: string, rel: string, body: string): void {
	const dest = join(root, rel);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, body, 'utf-8');
}

/** A release manifest that claims the fragment by path. */
function manifest(tag: string, rel: string): string {
	return JSON.stringify({
		schemaVersion: 1,
		tag,
		fragments: [
			{ prNumber: null, order: 0, path: rel, sha256: '0'.repeat(64) },
		],
	});
}

/** A materialized release body carrying the fragment's text in its block. */
function releaseBody(text: string): string {
	return `${NOTES_START}\n${text}\n${NOTES_END}\n\n## [1.0.0]\n\n### Bug Fixes\n\n* something\n`;
}

describe('the mock-restore fragment resolution (issue #3745 class)', () => {
	test('the pin resolves the fragment through the SHARED resolver', () => {
		// The pin calls the shared resolver, so the pin cannot drift away
		// from the rule the focused fixtures here exercise. A private copy
		// in the pin would pass every fixture in this file - these fixtures
		// test the HELPER - and the pin would quietly resolve the fragment
		// by its own rule.
		const source = readFileSync(
			join(
				process.cwd(),
				'tests/unit/skills/writing-tests-mock-restore-pin.test.ts',
			),
			'utf-8',
		);
		expect(source).toContain(
			"import { fragmentTextOrArchive } from '../../helpers/mock-restore-kill-criterion';",
		);
		expect(source).toContain('fragmentTextOrArchive(ROOT, FRAGMENT)');
		expect(source).not.toContain('function fragmentTextOrArchive');
	});

	test('the pin resolves the fragment through the NEWEST claiming release', () => {
		// The pin resolves the fragment through the shared rule, so a scratch
		// tree in which the NEWEST claiming release's body carries NONE of the
		// pinned claims, while an OLDER one carries all of them, must make the
		// pin FAIL: a consumer that resolved the fragment by its own rule
		// would read the older body and pass.
		const good = fragmentTextOrArchive(process.cwd(), FRAGMENT_REL);
		const scratch = buildScratch(readSurfaces(process.cwd()));
		try {
			// The pending file must be gone, or it would be the authority.
			rmSync(join(scratch, FRAGMENT_REL), { force: true });
			write(
				scratch,
				'docs/releases/manifests/v1.9.0.json',
				manifest('v1.9.0', FRAGMENT_REL),
			);
			write(scratch, 'docs/releases/v1.9.0.md', releaseBody(good));
			write(
				scratch,
				'docs/releases/manifests/v1.10.0.json',
				manifest('v1.10.0', FRAGMENT_REL),
			);
			write(
				scratch,
				'docs/releases/v1.10.0.md',
				releaseBody('the newer release text, which carries no pinned claim'),
			);
			const run = runPin(scratch);
			expect(run.status).not.toBe(0);
			expect(resultLineFor(run.output, '(fail)', FRAGMENT_TEST)).not.toBeNull();
		} finally {
			removeTreeWithRetry(scratch);
		}
	}, 180_000);

	test('the pin ACCEPTS the newest claiming release when it carries the claims', () => {
		// The INVERSE of the fixture above, and the one that makes it
		// discriminating: a scratch tree in which the NEWEST claiming
		// release carries every claim, while an OLDER one carries none,
		// must make the pin PASS. A resolver that refused every
		// multi-claim history - or that always read the oldest claim -
		// would fail this fixture, so the negative fixture cannot be
		// satisfied by rejecting everything.
		const good = fragmentTextOrArchive(process.cwd(), FRAGMENT_REL);
		const scratch = buildScratch(readSurfaces(process.cwd()));
		try {
			rmSync(join(scratch, FRAGMENT_REL), { force: true });
			write(
				scratch,
				'docs/releases/manifests/v1.9.0.json',
				manifest('v1.9.0', FRAGMENT_REL),
			);
			write(
				scratch,
				'docs/releases/v1.9.0.md',
				releaseBody('the older release text, which carries no pinned claim'),
			);
			write(
				scratch,
				'docs/releases/manifests/v1.10.0.json',
				manifest('v1.10.0', FRAGMENT_REL),
			);
			write(scratch, 'docs/releases/v1.10.0.md', releaseBody(good));
			const run = runPin(scratch);
			expect(run.status).toBe(0);
			expect(run.output).not.toContain('(fail)');
		} finally {
			removeTreeWithRetry(scratch);
		}
	}, 180_000);

	test('the pin reads the PENDING fragment, not an archived body', () => {
		// The PENDING file is the SOLE authority while it exists. A scratch
		// tree whose pending fragment lacks the no-live-reread clause, while
		// an archived release body carries it, must make the pin FAIL: a
		// resolver that preferred the archive would pass.
		const good = fragmentTextOrArchive(process.cwd(), FRAGMENT_REL);
		const scratch = buildScratch(readSurfaces(process.cwd()));
		try {
			write(
				scratch,
				FRAGMENT_REL,
				good.replace('never re-reading the live', 'always re-reading the live'),
			);
			write(
				scratch,
				'docs/releases/manifests/v1.0.0.json',
				manifest('v1.0.0', FRAGMENT_REL),
			);
			write(scratch, 'docs/releases/v1.0.0.md', releaseBody(good));
			const run = runPin(scratch);
			expect(run.status).not.toBe(0);
			expect(resultLineFor(run.output, '(fail)', FRAGMENT_TEST)).not.toBeNull();
		} finally {
			removeTreeWithRetry(scratch);
		}
	}, 180_000);

	test('the pin FAILS when nothing claims the fragment', () => {
		// No manifest claims the fragment and the pending file is gone: the
		// resolver must THROW, and the pin must fail rather than pass on
		// nothing. A release body that carries the fragment's TEXT sits
		// beside it - unclaimed - so a resolver that scanned the bodies for
		// the text would hand it back and the pin would pass: the two are
		// distinguished only by the claim.
		const good = fragmentTextOrArchive(process.cwd(), FRAGMENT_REL);
		const scratch = buildScratch(readSurfaces(process.cwd()));
		try {
			rmSync(join(scratch, FRAGMENT_REL), { force: true });
			write(scratch, 'docs/releases/v9.9.9.md', releaseBody(good));
			const run = runPin(scratch);
			expect(run.status).not.toBe(0);
			expect(resultLineFor(run.output, '(fail)', FRAGMENT_TEST)).not.toBeNull();
		} finally {
			removeTreeWithRetry(scratch);
		}
	}, 180_000);

	test('the PENDING file is the sole authority while it exists', () => {
		const root = canonicalMkdtemp('fragment-pending-');
		try {
			write(root, REL, 'the pending text');
			// A manifest claims the SAME slug: the pending file still wins.
			write(
				root,
				'docs/releases/manifests/v1.0.0.json',
				manifest('v1.0.0', REL),
			);
			write(root, 'docs/releases/v1.0.0.md', releaseBody('the archived text'));
			expect(fragmentTextOrArchive(root, REL)).toBe('the pending text');
		} finally {
			removeTreeWithRetry(root);
		}
	});

	test('a consumed fragment resolves through its manifest claim', () => {
		const root = canonicalMkdtemp('fragment-claimed-');
		try {
			expect(existsSync(join(root, REL))).toBe(false);
			write(
				root,
				'docs/releases/manifests/v1.2.3.json',
				manifest('v1.2.3', REL),
			);
			write(root, 'docs/releases/v1.2.3.md', releaseBody('the archived text'));
			const resolved = fragmentTextOrArchive(root, REL);
			expect(resolved).toContain('the archived text');
			// The release tool's own markers and changelog section are not part
			// of the fragment's text.
			expect(resolved).not.toContain(NOTES_START);
			expect(resolved).not.toContain(NOTES_END);
			expect(resolved).not.toContain('### Bug Fixes');
		} finally {
			removeTreeWithRetry(root);
		}
	});

	test('a fragment no manifest claims THROWS — the pin never passes on nothing', () => {
		const root = canonicalMkdtemp('fragment-unclaimed-');
		try {
			expect(existsSync(join(root, REL))).toBe(false);
			// A release body that carries the same words, but NO manifest
			// claims the fragment: a name-blind aggregate must not satisfy it.
			write(root, 'docs/releases/v9.9.9.md', releaseBody('the archived text'));
			// And a manifest whose claim carries the SAME BASENAME at a
			// DIFFERENT path: the exact-path check rejects it, and a
			// basename check would accept it and hand back the decoy body.
			write(
				root,
				'docs/releases/manifests/v9.9.9.json',
				manifest('v9.9.9', 'docs/releases/pending/nested/' + basename(REL)),
			);
			expect(() => fragmentTextOrArchive(root, REL)).toThrow();
		} finally {
			removeTreeWithRetry(root);
		}
	});

	test('a claim whose materialized body is missing THROWS', () => {
		const root = canonicalMkdtemp('fragment-missing-body-');
		try {
			write(
				root,
				'docs/releases/manifests/v1.2.3.json',
				manifest('v1.2.3', REL),
			);
			expect(existsSync(join(root, 'docs/releases/v1.2.3.md'))).toBe(false);
			// An OLDER claim, with its body, so the newest claim's missing body
			// is the only thing that can make the resolution fail closed: a
			// resolver that fell back to the older claim would return its text
			// instead of throwing.
			write(
				root,
				'docs/releases/manifests/v1.0.0.json',
				manifest('v1.0.0', REL),
			);
			write(root, 'docs/releases/v1.0.0.md', releaseBody('the older text'));
			expect(() => fragmentTextOrArchive(root, REL)).toThrow();
		} finally {
			removeTreeWithRetry(root);
		}
	});

	test('the NEWEST claiming release wins when several claim the fragment', () => {
		const root = canonicalMkdtemp('fragment-two-claims-');
		try {
			write(
				root,
				'docs/releases/manifests/v1.9.0.json',
				manifest('v1.9.0', REL),
			);
			write(
				root,
				'docs/releases/manifests/v1.10.0.json',
				manifest('v1.10.0', REL),
			);
			write(
				root,
				'docs/releases/v1.9.0.md',
				releaseBody('the older release text'),
			);
			write(
				root,
				'docs/releases/v1.10.0.md',
				releaseBody('the newer release text'),
			);
			const resolved = fragmentTextOrArchive(root, REL);
			expect(resolved).toContain('the newer release text');
			expect(resolved).not.toContain('the older release text');
		} finally {
			removeTreeWithRetry(root);
		}
	});

	test('a materialized body without the markers is used whole', () => {
		const root = canonicalMkdtemp('fragment-unmarked-');
		try {
			write(
				root,
				'docs/releases/manifests/v1.2.3.json',
				manifest('v1.2.3', REL),
			);
			write(root, 'docs/releases/v1.2.3.md', 'the archived text\n');
			expect(fragmentTextOrArchive(root, REL)).toContain('the archived text');
		} finally {
			removeTreeWithRetry(root);
		}
	});
});
