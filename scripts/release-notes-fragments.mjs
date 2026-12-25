#!/usr/bin/env node
/**
 * release-notes-fragments.mjs — aggregate per-PR release-note fragments
 * into the release-please PR body (and the GitHub Release body on tag).
 *
 * Background: every PR that ships a user-visible change drops a unique
 * file under `docs/releases/pending/<slug>.md`. release-please decides the
 * actual version. This script reads the release-please PR body (or the
 * GitHub Release body after a tag is cut), discovers which source PRs are
 * included, gathers their pending fragments, and injects the combined
 * content inside a stable marker block:
 *
 *     <!-- custom-release-notes:start -->
 *     ...combined notes...
 *     <!-- custom-release-notes:end -->
 *
 * Idempotent: re-running replaces the existing block in place.
 *
 * Modes:
 *   node scripts/release-notes-fragments.mjs update-pr
 *   node scripts/release-notes-fragments.mjs update-release
 *   node scripts/release-notes-fragments.mjs prepare-cleanup --tag <tag> --out .release-fragment-cleanup/plan.json --apply
 *   node scripts/release-notes-fragments.mjs prepare-historical-batch --tags-file .release-fragment-cleanup/tags.json [--cursor <cursor>] [--batch-size <count>]
 *   node scripts/release-notes-fragments.mjs apply-cleanup --plan .release-fragment-cleanup/plan.json [--apply]
 *   node scripts/release-notes-fragments.mjs verify-retention
 *
 * Dependencies: Node built-ins + the `gh` CLI already present on
 * GitHub-hosted runners. No npm dependencies.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// -----------------------------------------------------------------------------
// Stable marker block — never change these strings without considering that
// older release PR bodies in the wild rely on them for idempotent replace.
// -----------------------------------------------------------------------------
export const MARKER_START = '<!-- custom-release-notes:start -->';
export const MARKER_END = '<!-- custom-release-notes:end -->';
export const FRAGMENT_DIR = 'docs/releases/pending';
export const HISTORICAL_REPLAY_STATE =
	'docs/releases/manifests/historical-replay-state.json';
export const HISTORICAL_REPLAY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const FRAGMENT_SEPARATOR = '\n\n---\n\n';

// -----------------------------------------------------------------------------
// Pure helpers — exported for unit tests. No I/O, no gh CLI.
// -----------------------------------------------------------------------------

/**
 * Maximum PR-number magnitude accepted by the extractor. GitHub PR numbers
 * are sequential per-repo and 7 digits is comfortably above any realistic
 * monorepo. Anything larger is almost certainly garbage in the body text
 * (timestamps, IDs from other systems) or an attempt to coerce the
 * extractor into looking up unrelated PRs.
 */
const MAX_PR_DIGITS = 7;

/**
 * Strip any previously-injected custom-release-notes block from a body
 * before scanning it for PR references. Without this, every re-run would
 * re-extract PR numbers that appear *inside* our own injected fragment
 * prose (e.g. `(#885)` cited as context for another change) and treat
 * them as new source PRs, polluting the next aggregation with unrelated
 * fragments.
 *
 * Exported for testability. Uses the SAME `lastIndexOf` strategy as
 * `upsertReleaseNotesBlock` so any nested markers from prior buggy runs
 * are absorbed by the strip too.
 */
export function stripCustomReleaseNotesBlock(body) {
	if (typeof body !== 'string' || body.length === 0) return '';
	const startIdx = body.indexOf(MARKER_START);
	const endIdx = body.lastIndexOf(MARKER_END);
	if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return body;
	return body.slice(0, startIdx) + body.slice(endIdx + MARKER_END.length);
}

function hasNonEmptyCustomReleaseNotesBlock(body) {
	if (typeof body !== 'string' || body.length === 0) return false;
	const startIdx = body.indexOf(MARKER_START);
	const endIdx = body.lastIndexOf(MARKER_END);
	if (startIdx === -1 || endIdx <= startIdx) return false;
	return body
		.slice(startIdx + MARKER_START.length, endIdx)
		.trim().length > 0;
}

function customReleaseNotesPayload(body) {
	if (typeof body !== 'string') return null;
	const startIdx = body.indexOf(MARKER_START);
	const endIdx = body.lastIndexOf(MARKER_END);
	if (startIdx === -1 || endIdx <= startIdx) return null;
	return body.slice(startIdx + MARKER_START.length, endIdx).trim();
}

function normalizePublishedFragmentText(text) {
	return text.replace(/\x07/g, '^G');
}

/** The end trim that the writer and the provenance matcher share. */
function publishedFragmentPart(text) {
	return text.replace(/\s+$/, '');
}

/**
 * Every text that the publisher can write for one fragment (issue #4278):
 * raw (pre-#2899 bodies published frontmatter verbatim) or rendered
 * (post-#2899 bodies publish the frontmatter-stripped form), with literal
 * markers neutralized and a BEL byte kept or shown as `^G`. `first` is for the
 * start of the block, where the payload trim also removes leading whitespace;
 * `inner` is for all other positions.
 */
function publishedFragmentForms(content) {
	const inner = new Set();
	const first = new Set();
	const raw = publishedFragmentPart(content);
	const rendered = publishedFragmentPart(renderFragmentBody(content));
	// Only the raw join keeps an empty fragment; the rendered join skips it.
	if (raw === '') inner.add('');
	for (const part of [raw, rendered]) {
		if (part === '') continue;
		for (const [forms, text] of [
			[inner, part],
			[first, part.trimStart()],
		]) {
			const neutral = neutralizeMarkers(text);
			forms.add(neutral);
			forms.add(normalizePublishedFragmentText(neutral));
		}
	}
	return { inner, first };
}

export const MAX_PROVENANCE_PARTS = 256;
export const MAX_PROVENANCE_SEGMENTATIONS = 2;
export const MAX_PROVENANCE_WORK = 100_000;
const MAX_LOGGED_FRAGMENT_PATHS = 10;

/**
 * Segment the separator-split published parts back onto workspace entries
 * (issue #3500). The split does not show where a fragment ends: a fragment
 * can contain blank-line `---` horizontal rules, or end with one that overlaps
 * the next separator (issue #4278). So the parts are joined back to the payload,
 * and from each start offset the text up to EVERY later separator position is
 * matched against every unused content-bearing entry (see
 * `publishedFragmentForms`). EVERY match is enumerated as an alternative
 * branch. The search succeeds only when exactly one complete segmentation
 * exists — zero or multiple complete segmentations fail closed, as do the
 * explicit caps (parts, solutions, comparison work). Ambiguous segments are
 * branches, never prunes: pruning them would skip complete alternative
 * segmentations (issue #3519 feedback — a duplicate-content fragment let a
 * wrong unique attribution through). Archived (content-less) entries never
 * match a segment: a published block referencing an already-archived
 * fragment therefore fails closed rather than being silently omitted (the
 * duplicate-consumption hazard).
 */
export function matchPartsToEntries(parts, available) {
	if (!Array.isArray(parts) || parts.length === 0) return [];
	const solutions = searchSegmentations(parts, available);
	return solutions.length === 1
		? solutions[0].map((placement) => placement.entry)
		: null;
}

/**
 * The search behind `matchPartsToEntries`. It stops at the second complete
 * segmentation, so the result holds none, one or two of them. Each one lists
 * its entries in published order with the payload span that they explain.
 */
function searchSegmentations(parts, available) {
	if (parts.length > MAX_PROVENANCE_PARTS) {
		throw new Error('incomplete release provenance: parts cap exceeded');
	}
	const payload = parts.join(FRAGMENT_SEPARATOR);
	const ends = [];
	// Step by one character, not by the separator length: `\n\n---\n\n---\n\n`
	// holds two overlapping separators, and either one can be the real boundary.
	for (
		let at = payload.indexOf(FRAGMENT_SEPARATOR);
		at !== -1;
		at = payload.indexOf(FRAGMENT_SEPARATOR, at + 1)
	) {
		ends.push(at);
	}
	ends.push(payload.length);
	const done = payload.length + FRAGMENT_SEPARATOR.length;
	const solutions = [];
	let work = 0;
	const used = new Set();
	const chosen = [];
	// Memoized per call: each entry's published forms are computed once instead
	// of on every candidate attempt (renderFragmentBody re-split every content
	// per attempt; 19-part bodies measured ~285 s against the real corpus —
	// issue #3519 feedback).
	const formsCache = new Map();
	const formsFor = (entry) => {
		let forms = formsCache.get(entry);
		if (forms === undefined) {
			forms = publishedFragmentForms(entry.content);
			formsCache.set(entry, forms);
		}
		return forms;
	};
	// Dead ends are not memoized by offset: whether an offset can complete also
	// depends on which entries the path to it has used.
	const consider = (start) => {
		if (start === done) {
			solutions.push([...chosen]);
			return solutions.length < MAX_PROVENANCE_SEGMENTATIONS;
		}
		const position = start === 0 ? 'first' : 'inner';
		for (const end of ends) {
			if (end < start) continue;
			work += 1;
			if (work > MAX_PROVENANCE_WORK) {
				throw new Error('incomplete release provenance: search budget exceeded');
			}
			const span = payload.slice(start, end);
			const matches = available.filter(
				(entry) =>
					typeof entry?.filePath === 'string' &&
					typeof entry?.content === 'string' &&
					!used.has(entry.filePath) &&
					formsFor(entry)[position].has(span),
			);
			// Enumerate every match as an alternative branch (never prune);
			// the 2-solution cap stops the search at the first ambiguity that
			// completes, keeping every non-unique outcome fail-closed.
			for (const match of matches) {
				used.add(match.filePath);
				chosen.push({ entry: match, start, end });
				const exhaustive = consider(end + FRAGMENT_SEPARATOR.length);
				used.delete(match.filePath);
				chosen.pop();
				if (!exhaustive) return false;
			}
		}
		return true;
	};
	consider(0);
	return solutions;
}

/**
 * Paths of the entries that two segmentations place differently. The span is
 * part of the comparison, so two published files with equal text, which only
 * swap places, are named too.
 */
function competingFragmentPaths([left, right]) {
	const missingFrom = (solution, other) =>
		solution.filter(
			(a) =>
				!other.some(
					(b) =>
						b.entry === a.entry && b.start === a.start && b.end === a.end,
				),
		);
	const competing = [...missingFrom(left, right), ...missingFrom(right, left)];
	return [...new Set(competing.map(({ entry }) => entry.filePath))].sort();
}

function formatFragmentPaths(paths) {
	const shown = paths.slice(0, MAX_LOGGED_FRAGMENT_PATHS).join(', ');
	const hidden = paths.length - MAX_LOGGED_FRAGMENT_PATHS;
	return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

function publishedBlockMatchesEntries(releaseBody, entries) {
	const raw = combineFragments(entries);
	const rendered = combineRenderedFragments(entries);
	return (
		upsertReleaseNotesBlock(releaseBody, raw) === releaseBody ||
		upsertReleaseNotesBlock(releaseBody, normalizePublishedFragmentText(raw)) ===
			releaseBody ||
		upsertReleaseNotesBlock(releaseBody, rendered) === releaseBody ||
		upsertReleaseNotesBlock(
			releaseBody,
			normalizePublishedFragmentText(rendered),
		) === releaseBody
	);
}

export function selectEntriesForPublishedBlock(entries, releaseBody) {
	const payload = customReleaseNotesPayload(releaseBody);
	if (!payload) return [];
	const selected = matchPartsToEntries(
		payload.split(FRAGMENT_SEPARATOR),
		entries,
	);
	if (!selected) return null;
	return publishedBlockMatchesEntries(releaseBody, selected) ? selected : null;
}

export function reconstructPublishedBlockFromWorkspace(
	repoRoot,
	releaseBody,
	options = {},
) {
	const payload = customReleaseNotesPayload(releaseBody);
	if (!payload) return [];
	const {
		listFragments = listPendingFragmentState,
		readFragment = readFragmentFromWorkspace,
	} = options;
	const pending = listFragments(repoRoot).filter((item) => item.regular);
	if (pending.length > MAX_PENDING_FRAGMENT_SCAN) {
		throw new Error('pending fragment hard scan cap exceeded');
	}
	let totalBytes = 0;
	const available = pending.flatMap((item) => {
		const size = Number.isInteger(item.size)
			? item.size
			: lstatSync(item.absolute).size;
		totalBytes += size;
		if (totalBytes > MAX_FRAGMENT_SCAN_BYTES) {
			throw new Error('historical fragment scan byte cap exceeded');
		}
		try {
			const fragment = readFragment(repoRoot, item.relativePath);
			if (fragment === null) return [];
			return [{ filePath: item.relativePath, ...fragment }];
		} catch (error) {
			if (error instanceof Error && /not valid UTF-8/i.test(error.message)) {
				return [];
			}
			throw error;
		}
	});
	const solutions = searchSegmentations(
		payload.split(FRAGMENT_SEPARATOR),
		available,
	);
	if (solutions.length === 0) {
		throw new Error(
			'incomplete release provenance: published block has no exact segmentation of workspace fragments',
		);
	}
	if (solutions.length > 1) {
		throw new Error(
			'incomplete release provenance: published block has no unique exact segmentation of workspace fragments, because these pending files compete for the same text: ' +
				formatFragmentPaths(competingFragmentPaths(solutions)),
		);
	}
	const selected = solutions[0].map(({ entry }, order) => ({
		...entry,
		prNumber: null,
		order,
	}));
	if (!publishedBlockMatchesEntries(releaseBody, selected)) {
		throw new Error(
			'incomplete release provenance: workspace fragments do not reconstruct the published block',
		);
	}
	return selected;
}

/**
 * Extract full (40-character) commit SHAs from GitHub commit URLs in a body.
 *
 * release-please with `changelog-notes-type: "github"` frequently generates
 * changelog entries that link directly to the merge commit instead of the
 * source PR, e.g.:
 *
 *   * description ([ba948b4](https://github.com/owner/repo/commit/ba948b40...))
 *
 * These commit URLs contain a 40-hex SHA that can be used to look up the
 * associated PR(s) via the GitHub API. Short (7-char) SHA labels shown in
 * the link text are NOT extracted — only the full 40-char SHA embedded in
 * the URL is reliable.
 *
 * Returns deduplicated SHAs in first-seen order. Does not perform any I/O.
 * Exported for unit tests.
 */
export function extractCommitShasFromBody(body) {
	if (typeof body !== 'string' || body.length === 0) return [];
	const seen = new Set();
	const out = [];
	// Match /commit/<40-hex> anywhere in the body. The word boundary \b after
	// the SHA ensures we don't partially match a longer hex string.
	const re = /\/commit\/([0-9a-f]{40})\b/gi;
	for (const m of body.matchAll(re)) {
		const sha = m[1].toLowerCase();
		if (!seen.has(sha)) {
			seen.add(sha);
			out.push(sha);
		}
	}
	return out;
}

/**
 * Extract candidate PR numbers from a release-please body string.
 *
 * release-please writes changelog entries that reference source PRs as
 * `(#886)`, `[#886](url)`, or `https://github.com/owner/repo/pull/886`.
 * We capture every numeric reference and de-duplicate while preserving
 * first-seen order.
 *
 * Numbers returned are *candidates*. The caller must verify each one is
 * actually a PR via `gh pr view`. Issues live in the same numeric
 * namespace, and third-party URLs in the body (e.g. dependency-bump
 * citations pointing at upstream repos) would otherwise leak in.
 */
export function extractCandidatePrNumbers(body) {
	if (typeof body !== 'string' || body.length === 0) return [];
	const seen = new Set();
	const out = [];
	// Each pattern captures the numeric portion in group 1. The `\d{1,N}`
	// cap keeps `parseInt` from silently rounding very large values and
	// blocks the most obvious "shove a giant number into the extractor"
	// attack from a malicious release-please body.
	const digits = `\\d{1,${MAX_PR_DIGITS}}`;
	const patterns = [
		new RegExp(`\\(#(${digits})\\)`, 'g'),
		new RegExp(`\\[#(${digits})\\]`, 'g'),
		new RegExp(`\\/pull\\/(${digits})\\b`, 'g'),
		new RegExp(`(?<![\\w/])#(${digits})\\b`, 'g'),
	];
	for (const re of patterns) {
		for (const m of body.matchAll(re)) {
			const raw = m[1];
			// Defense in depth: reject if a longer digit run extends past
			// the capture (e.g. `#12345678` would match the first 7 but
			// the trailing `8` makes it not a clean reference).
			if (raw.length === MAX_PR_DIGITS) {
				const after = body[m.index + m[0].length];
				if (after && /\d/.test(after)) continue;
			}
			const n = Number.parseInt(raw, 10);
			if (Number.isFinite(n) && n > 0 && !seen.has(n)) {
				seen.add(n);
				out.push(n);
			}
		}
	}
	return out;
}

/**
 * Filter changed-files entries down to pending release-note fragments.
 *
 * Accepts entries shaped like `{ path: '...' }` (gh pr view --json files).
 * Returns the file paths that live under `docs/releases/pending/` and end
 * in `.md`. Versioned files (`docs/releases/v1.2.3.md`) and any other
 * paths are ignored.
 *
 * Path-traversal rejection: any path containing a `..` segment, NUL byte,
 * or absolute marker (leading `/` or drive letter) is dropped. These
 * cannot occur from a well-formed `gh pr view --json files` response
 * against a real PR, but the listing is attacker-controllable (the PR
 * author controls their own file paths) and the script later does
 * `path.resolve(repoRoot, filePath)` to read the file, which would
 * happily escape the repo.
 */
export function filterPendingFragmentPaths(files) {
	if (!Array.isArray(files)) return [];
	const out = [];
	for (const f of files) {
		// Issue #3519 feedback: a DELETED pending fragment in a candidate
		// PR's file list is historical record, not a live fragment — treating
		// it as collectable sent the next release into archived-claim
		// resolution (and its ambiguity throw) for paths this repo's own
		// history double-claims. Case-insensitive: the live
		// `gh pr view --json files` seam emits UPPERCASE changeType values
		// ("DELETED"), captured on this very PR.
		const changeType =
			typeof f === 'object' && f !== null ? f.changeType : undefined;
		const normalizedChangeType =
			typeof changeType === 'string' ? changeType.toLowerCase() : '';
		if (normalizedChangeType === 'removed' || normalizedChangeType === 'deleted') {
			continue;
		}
		const p = typeof f === 'string' ? f : f?.path;
		if (typeof p !== 'string') continue;
		if (p.length === 0) continue;
		// Reject NUL or any control char that could confuse downstream
		// path/CLI handling.
		if (/[\x00-\x1f]/.test(p)) continue;
		// Reject absolute paths (POSIX `/x` or Windows `C:` / `\\share`).
		if (/^[\/\\]/.test(p) || /^[A-Za-z]:[\\/]/.test(p)) continue;
		// Normalize Windows separators for cross-platform comparison.
		const norm = p.replace(/\\/g, '/');
		// Reject any `..` segment — covers `a/../b`, `../foo`, `./../x`.
		// Done on the normalized form so a stray `\..\\` is caught too.
		if (norm.split('/').some((seg) => seg === '..')) continue;
		if (
			norm.startsWith(`${FRAGMENT_DIR}/`) &&
			norm.toLowerCase().endsWith('.md')
		) {
			out.push(norm);
		}
	}
	return out;
}

/**
 * Concatenate fragment contents in deterministic order:
 *   primary  → PR number ascending
 *   secondary→ file path ascending (case-sensitive)
 *
 * `entries` is `[{ prNumber, filePath, content }, ...]`.
 * De-duplication by filePath happens here too — the same fragment cannot
 * appear twice in the output even if multiple PRs touched it.
 */
export function combineFragments(entries) {
	return combineOrderedFragments(entries, (content) => content);
}

/**
 * Same deterministic dedup/ordering/join as `combineFragments`, but each
 * fragment's content passes through `renderFragmentBody` first — the form the
 * update modes INJECT into PR/release bodies. Provenance comparisons keep
 * using the raw `combineFragments` output; the oracle tolerates BOTH forms
 * (see `publishedBlockMatchesEntries`). Fragments whose rendered body is
 * empty (e.g. frontmatter-only) are omitted so the join never emits a
 * dangling `\n\n---\n\n` separator before the closing marker.
 */
export function combineRenderedFragments(entries) {
	return combineOrderedFragments(entries, renderFragmentBody, true);
}

function combineOrderedFragments(entries, render, skipEmpty = false) {
	if (!Array.isArray(entries) || entries.length === 0) return '';
	const dedup = new Map();
	for (const e of entries) {
		if (!e || typeof e.content !== 'string') continue;
		const fp = e.filePath;
		if (typeof fp !== 'string') continue;
		if (!dedup.has(fp)) dedup.set(fp, e);
	}
	const sorted = [...dedup.values()].sort((a, b) => {
		if (Number.isInteger(a.order) || Number.isInteger(b.order)) {
			const oa = Number.isInteger(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
			const ob = Number.isInteger(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
			if (oa !== ob) return oa - ob;
		}
		const pa = Number.isFinite(a.prNumber) ? a.prNumber : Number.MAX_SAFE_INTEGER;
		const pb = Number.isFinite(b.prNumber) ? b.prNumber : Number.MAX_SAFE_INTEGER;
		if (pa !== pb) return pa - pb;
		return a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0;
	});
	const parts = [];
	for (const entry of sorted) {
		const part = publishedFragmentPart(render(entry.content));
		if (skipEmpty && part === '') continue;
		parts.push(part);
	}
	return parts.join('\n\n---\n\n');
}

/**
 * Strip any literal marker strings out of fragment content before
 * insertion. A fragment that legitimately mentions the markers (e.g. the
 * release-notes design doc *describes* them) would otherwise nest the
 * markers inside the block, breaking the next idempotent run.
 *
 * We replace the literal strings with a visible marker-comment-escaped
 * form so the discussion remains legible in the rendered notes.
 */
function neutralizeMarkers(text) {
	return text
		.replace(/<!-- custom-release-notes:start -->/g, '<!-- custom-release-notes-start (literal) -->')
		.replace(/<!-- custom-release-notes:end -->/g, '<!-- custom-release-notes-end (literal) -->');
}

// -----------------------------------------------------------------------------
// Frontmatter rendering (issue #2899). Rendering is deliberately SPLIT from
// the provenance oracle: `combineFragments` keeps the raw join so already
// published bodies stay reconcilable, while the update modes inject the
// rendered form so YAML frontmatter never leaks into release notes.
// -----------------------------------------------------------------------------

/**
 * Maximum number of lines considered for a leading YAML frontmatter block.
 * Real fragments carry a handful of keys; the cap keeps a pathological
 * fragment from being treated as one giant frontmatter document.
 */
export const FRONTMATTER_MAX_LINES = 32;

// A quoted key, a plain key, or a conventional-commit key (`feat(diff)`, `fix!`).
// A scope holds no spaces, so prose such as `Breaking (read first): ...` is not a key.
const frontmatterKey = (plainKey) =>
	String.raw`(?:"[^"]*"|'[^']*'|${plainKey}|[a-z]+(?:\([^()\s]+\)!?|!))`;
const FRONTMATTER_KEY_LINE = new RegExp(
	`^${frontmatterKey('[A-Za-z_][A-Za-z0-9_. -]*')}\\s*:(?:\\s|$)`,
);
// Above a list, an unquoted key holds no spaces: `Breaking changes:` is prose.
const FRONTMATTER_LIST_KEY_LINE = new RegExp(
	`^${frontmatterKey('[A-Za-z_][A-Za-z0-9_.-]*')}\\s*:$`,
);

/**
 * A line is frontmatter-shaped if it is blank, a comment, or a YAML mapping
 * key (`key: value`, quoted keys included). Prose lines — including a bare
 * horizontal-rule context — make the block NOT frontmatter. List items depend
 * on the line above them, so `renderFragmentBody` checks those.
 */
function isYamlFrontmatterLine(line) {
	if (line.trim() === '' || line.trimStart().startsWith('#')) return true;
	return FRONTMATTER_KEY_LINE.test(line);
}

/**
 * Strip a leading YAML frontmatter block for RENDERING only.
 *
 * A block is stripped iff the first line is exactly `---` (CRLF-tolerant), a
 * subsequent line within FRONTMATTER_MAX_LINES is exactly `---`, and every
 * line between is frontmatter-shaped. This deliberately refuses a fragment
 * that legitimately starts with a horizontal rule followed by prose: those
 * lines are not mappings, so the content is returned unchanged.
 *
 * Two shapes from real fragments are also accepted (issue #4278): a BOM before
 * the opening `---`, and indented list items directly below a key without a
 * value, where the key is quoted or holds no spaces. Any other list, such as
 * one below `Breaking changes:`, can be prose between two rules, and lost text
 * is worse than a visible header, so it keeps the block. The BOM goes only with
 * a block.
 *
 * When a block IS stripped, the immediately-following blank line(s) are
 * consumed too, so the rendered form is position-independent: the publish
 * path trims the whole marker payload (position 1 loses leading whitespace)
 * while inner parts keep theirs, so the oracle's tolerance arm must compare
 * against a deterministic, whitespace-normalized rendered form.
 */
export function renderFragmentBody(content) {
	if (typeof content !== 'string' || content.length === 0) return content ?? '';
	const lines = content.replace(/^\uFEFF/, '').split('\n');
	if (lines[0].trimEnd() !== '---') return content;
	let close = -1;
	let inList = false;
	for (let i = 1; i < lines.length && i <= FRONTMATTER_MAX_LINES + 1; i += 1) {
		const line = lines[i].trimEnd();
		if (line === '---') {
			close = i;
			break;
		}
		if (inList && /^ +-(?: |$)/.test(line)) continue;
		if (!isYamlFrontmatterLine(line)) return content;
		inList = FRONTMATTER_LIST_KEY_LINE.test(line);
	}
	if (close === -1) return content;
	const rest = lines.slice(close + 1);
	while (rest.length > 0 && rest[0].trim() === '') rest.shift();
	return rest.join('\n');
}

/**
 * Insert or replace the custom-release-notes marker block in a body.
 *
 * Behavior:
 *   - If both markers are present: replace from the FIRST `MARKER_START`
 *     through the LAST `MARKER_END`. Using `lastIndexOf` for the closer
 *     absorbs accidentally-nested markers that prior buggy runs may have
 *     left behind, and protects against fragment content that contains
 *     the literal marker strings (in addition to the `neutralizeMarkers`
 *     pass on `combined`).
 *   - If markers are absent: prepend a marker block above the existing
 *     body, separated by a blank line, preserving the original body
 *     (release-please content / markers) verbatim below.
 *   - If `combined` is empty: return the original body unchanged.
 *
 * Idempotent: running the function twice with the same `combined` yields
 * the same result as running it once, even if a fragment's content
 * contains the literal marker strings.
 */
export function upsertReleaseNotesBlock(body, combined) {
	const original = typeof body === 'string' ? body : '';
	const rawNotes = typeof combined === 'string' ? combined.trim() : '';
	if (rawNotes.length === 0) return original;
	const notes = neutralizeMarkers(rawNotes);
	const block = `${MARKER_START}\n${notes}\n${MARKER_END}`;
	const startIdx = original.indexOf(MARKER_START);
	const endIdx = original.lastIndexOf(MARKER_END);
	if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
		// Replace from the first start marker through the LAST closing
		// marker (inclusive). This absorbs any nested markers a buggy
		// prior run might have introduced into the block content.
		const before = original.slice(0, startIdx);
		const after = original.slice(endIdx + MARKER_END.length);
		return `${before}${block}${after}`;
	}
	// No markers — prepend, separated by a blank line.
	if (original.length === 0) return block;
	return `${block}\n\n${original}`;
}

const RELEASE_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
export const MAX_PENDING_FRAGMENT_SCAN = 5_000;
export const MAX_PENDING_FRAGMENT_RETENTION = 750;
export const MAX_RELEASE_MANIFEST_SCAN = 1_000;
const MAX_RELEASE_MANIFEST_BYTES = 1024 * 1024;
export const MAX_RELEASE_MANIFEST_AUDIT_BYTES = 8 * 1024 * 1024;
export const MAX_RELEASE_MANIFEST_AUDIT_ENTRIES = 1_000_000;
export const MAX_RELEASE_HISTORY_BYTES = 1024 * 1024;
export const MAX_RELEASE_CANDIDATES = 1_000;
export const MAX_FRAGMENT_ENTRIES = 5_000;
export const MAX_FRAGMENT_BYTES = 256 * 1024;
export const MAX_FRAGMENT_SCAN_BYTES = 64 * 1024 * 1024;
export const MAX_RELEASE_AMENDMENTS = 8;
export const MAX_AMENDMENT_REASON_CHARS = 512;
export const MAX_AMENDMENT_ACTOR_CHARS = 128;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
function isUtf8(bytes) {
	try {
		UTF8_DECODER.decode(bytes);
		return true;
	} catch {
		return false;
	}
}

function sha256(value) {
	const hash = createHash('sha256');
	if (typeof value === 'string') hash.update(value, 'utf8');
	else hash.update(value);
	return hash.digest('hex');
}

/**
 * The on-disk text of a release manifest. One definition, so a manifest
 * written at reconciliation and one rebuilt by an amendment serialize alike.
 */
export function serializeReleaseManifest(manifest) {
	return JSON.stringify(manifest, null, 2) + '\n';
}

function releaseHistoryPath(tagName) {
	const match = RELEASE_TAG_RE.exec(tagName ?? '');
	if (!match) throw new Error('invalid release tag: ' + (tagName ?? ''));
	return 'docs/releases/v' + match[1] + '.md';
}

const AMENDMENT_KEYS = [
	'reason',
	'actor',
	'amendedAt',
	'previousBodySha256',
	'bodySha256',
];
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UTC_TIMESTAMP_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;

/**
 * A UTC ISO-8601 timestamp naming a calendar second that exists. `Date.parse`
 * alone would accept 2026-02-30 by rolling it into March.
 */
function isUtcCalendarTimestamp(value) {
	const match =
		typeof value === 'string' ? UTC_TIMESTAMP_RE.exec(value) : null;
	if (!match) return false;
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
	const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day &&
		date.getUTCHours() === hour &&
		date.getUTCMinutes() === minute &&
		date.getUTCSeconds() === second
	);
}

/**
 * Validate the optional `amendments` array of a release manifest (issue
 * #3966). A record is one reviewed correction of a published release body:
 * why, by whom, when, and the body hash before and after. Records chain (each
 * `previousBodySha256` is the prior record's `bodySha256`) and the chain ends
 * at the manifest's `releaseBodySha256`, so the hash the release was
 * published with stays readable after the correction. Returns the validated
 * array — empty for a manifest that carries none, which is every manifest
 * written before amendments existed.
 */
export function validateReleaseAmendments(
	manifest,
	name = 'release manifest',
) {
	const raw = manifest?.amendments;
	if (raw === undefined) return [];
	const malformed = () => new Error('malformed release amendment record: ' + name);
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_RELEASE_AMENDMENTS) {
		throw malformed();
	}
	if (typeof manifest.tag !== 'string' || !RELEASE_TAG_RE.test(manifest.tag)) {
		throw malformed();
	}
	let previousBodySha256 = null;
	for (const record of raw) {
		if (!record || typeof record !== 'object' || Array.isArray(record)) {
			throw malformed();
		}
		// Exactly the five known keys: an extra key is refused here, a missing
		// or renamed one by the type checks below.
		if (Object.keys(record).length !== AMENDMENT_KEYS.length) {
			throw malformed();
		}
		const { reason, actor, amendedAt, previousBodySha256: before, bodySha256 } = record;
		if (
			typeof reason !== 'string' ||
			reason.trim().length === 0 ||
			reason.length > MAX_AMENDMENT_REASON_CHARS
		) {
			throw malformed();
		}
		if (
			typeof actor !== 'string' ||
			actor.trim().length === 0 ||
			actor.length > MAX_AMENDMENT_ACTOR_CHARS
		) {
			throw malformed();
		}
		if (!isUtcCalendarTimestamp(amendedAt)) throw malformed();
		// The hashes must be strings: a one-element array would coerce past a
		// bare regular-expression test.
		if (
			typeof before !== 'string' ||
			typeof bodySha256 !== 'string' ||
			!SHA256_HEX.test(before) ||
			!SHA256_HEX.test(bodySha256)
		) {
			throw malformed();
		}
		if (before === bodySha256) throw malformed();
		if (previousBodySha256 !== null && before !== previousBodySha256) {
			throw malformed();
		}
		previousBodySha256 = bodySha256;
	}
	if (previousBodySha256 !== manifest.releaseBodySha256) {
		throw new Error(
			'release amendment chain does not end at the recorded body hash: ' + name,
		);
	}
	return raw.map((record) => ({ ...record }));
}

/**
 * Build the manifest for one reviewed amendment of a published release body.
 * `body` is the corrected text exactly as it will be committed and published;
 * it must differ from the recorded body and use LF line endings, because the
 * published body and `docs/releases/v<version>.md` have to stay byte-identical.
 * Pure: writes nothing, never edits the Release.
 */
export function buildAmendedReleaseManifest(manifest, amendment) {
	const { reason, actor, amendedAt, body } = amendment ?? {};
	if (typeof body !== 'string') throw new Error('amended release body is required');
	if (body.includes('\r')) {
		throw new Error('amended release body must use LF line endings');
	}
	if (!RELEASE_TAG_RE.test(manifest?.tag ?? '')) {
		throw new Error('invalid release tag: ' + (manifest?.tag ?? ''));
	}
	const amendments = validateReleaseAmendments(manifest);
	const previousBodySha256 = manifest.releaseBodySha256;
	const bodySha256 = sha256(body);
	if (typeof previousBodySha256 !== 'string' || previousBodySha256 === bodySha256) {
		throw new Error('amended release body does not change the recorded body');
	}
	const next = {
		...manifest,
		releaseBodySha256: bodySha256,
		amendments: [
			...amendments,
			{ reason, actor, amendedAt, previousBodySha256, bodySha256 },
		],
	};
	validateReleaseAmendments(next);
	return next;
}

export function decodeFragmentBytes(bytes, filePath = 'fragment') {
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error('release fragment is not valid UTF-8: ' + filePath);
	}
}

function countLiteral(text, literal) {
	let count = 0;
	let offset = 0;
	while ((offset = text.indexOf(literal, offset)) !== -1) {
		count += 1;
		offset += literal.length;
	}
	return count;
}

function containedPendingPath(repoRoot, relativePath) {
	const normalized = relativePath.replace(/\\/g, '/');
	if (!filterPendingFragmentPaths([{ path: normalized }]).includes(normalized)) {
		throw new Error('unsafe pending fragment path: ' + relativePath);
	}
	const pendingRoot = path.resolve(repoRoot, FRAGMENT_DIR);
	const absolute = path.resolve(repoRoot, normalized);
	if (!absolute.startsWith(pendingRoot + path.sep)) {
		throw new Error('pending fragment escaped repository containment: ' + relativePath);
	}
	return { normalized, absolute };
}

function assertSafeDirectoryChain(repoRoot, relativeDirectory) {
	const normalized = relativeDirectory.replace(/\\/g, '/');
	if (
		path.isAbsolute(relativeDirectory) ||
		normalized.split('/').some((segment) => segment === '..')
	) {
		throw new Error('unsafe release directory: ' + relativeDirectory);
	}
	let current = path.resolve(repoRoot);
	for (const segment of normalized.split('/').filter(Boolean)) {
		current = path.join(current, segment);
		if (!existsSync(current)) break;
		const stat = lstatSync(current);
		if (!stat.isDirectory() || stat.isSymbolicLink()) {
			throw new Error('unsafe release directory: ' + relativeDirectory);
		}
	}
}

function safeRepositoryFilePath(repoRoot, relativePath) {
	const absolute = path.resolve(repoRoot, relativePath);
	const root = path.resolve(repoRoot);
	if (!absolute.startsWith(root + path.sep)) {
		throw new Error('release artifact escaped repository containment: ' + relativePath);
	}
	assertSafeDirectoryChain(repoRoot, path.dirname(relativePath));
	if (existsSync(absolute)) {
		const stat = lstatSync(absolute);
		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error('unsafe release artifact: ' + relativePath);
		}
	}
	return absolute;
}

function defaultReconciliationIo(repoRoot) {
	return {
		async readText(relativePath) {
			const absolute = safeRepositoryFilePath(repoRoot, relativePath);
			const cap = relativePath.startsWith('docs/releases/manifests/')
				? MAX_RELEASE_MANIFEST_BYTES
				: MAX_RELEASE_HISTORY_BYTES;
			if (lstatSync(absolute).size > cap) {
				throw new Error('release artifact size cap exceeded: ' + relativePath);
			}
			return readFileSync(absolute, 'utf8');
		},
		async readBytes(relativePath) {
			return readBoundedFragmentBytes(repoRoot, relativePath);
		},
		async writeText(relativePath, content) {
			const absolute = safeRepositoryFilePath(repoRoot, relativePath);
			mkdirSync(path.dirname(absolute), { recursive: true });
			const temporary = absolute + '.tmp-' + process.pid;
			writeFileSync(temporary, content, 'utf8');
			renameSync(temporary, absolute);
		},
		async removePath(relativePath) {
			rmSync(safeRepositoryFilePath(repoRoot, relativePath), { force: true });
		},
	};
}

function readBoundedFragmentBytes(repoRoot, relativePath) {
	const absolute = safeRepositoryFilePath(repoRoot, relativePath);
	const stat = lstatSync(absolute);
	if (stat.size > MAX_FRAGMENT_BYTES) {
		throw new Error('release fragment size cap exceeded: ' + relativePath);
	}
	return readFileSync(absolute);
}

export function readDirectoryNamesBounded(directory, limit, label) {
	const names = [];
	const handle = opendirSync(directory);
	try {
		for (;;) {
			const entry = handle.readSync();
			if (entry === null) break;
			names.push(entry.name);
			if (names.length > limit) {
				throw new Error(
					label + ' hard scan cap exceeded: more than ' + limit,
				);
			}
		}
	} finally {
		handle.closeSync();
	}
	return names;
}

function listPendingFragmentState(repoRoot) {
	const pendingRoot = path.resolve(repoRoot, FRAGMENT_DIR);
	if (!existsSync(pendingRoot)) return [];
	assertSafeDirectoryChain(repoRoot, FRAGMENT_DIR);
	const pending = [];
	const directories = [{ absolute: pendingRoot, relativePath: FRAGMENT_DIR }];
	let scannedEntries = 0;
	while (directories.length > 0) {
		const directory = directories.pop();
		const handle = opendirSync(directory.absolute);
		try {
			for (;;) {
				const entry = handle.readSync();
				if (entry === null) break;
				scannedEntries += 1;
				if (scannedEntries > MAX_PENDING_FRAGMENT_SCAN) {
					throw new Error(
						'pending fragment hard scan cap exceeded: more than ' +
							MAX_PENDING_FRAGMENT_SCAN,
					);
				}
				const relativePath = directory.relativePath + '/' + entry.name;
				const absolute = path.join(directory.absolute, entry.name);
				const stat = lstatSync(absolute);
				if (stat.isDirectory() && !stat.isSymbolicLink()) {
					directories.push({ absolute, relativePath });
					continue;
				}
				if (!relativePath.toLowerCase().endsWith('.md')) {
					if (stat.isSymbolicLink()) {
						throw new Error('unsafe pending fragment directory: ' + relativePath);
					}
					continue;
				}
				const contained = containedPendingPath(repoRoot, relativePath);
				if (
					stat.isFile() &&
					!stat.isSymbolicLink() &&
					stat.size > MAX_FRAGMENT_BYTES
				) {
					throw new Error('release fragment size cap exceeded: ' + relativePath);
				}
				pending.push({
					relativePath,
					absolute: contained.absolute,
					regular: stat.isFile() && !stat.isSymbolicLink(),
				});
			}
		} finally {
			handle.closeSync();
		}
	}
	return pending.sort((left, right) =>
		left.relativePath.localeCompare(right.relativePath),
	);
}

export function auditFragmentRetention(
	repoRoot,
	maxPendingFragments = MAX_PENDING_FRAGMENT_RETENTION,
	nowMs = Date.now(),
) {
	if (!Number.isFinite(nowMs)) throw new Error('retention audit time must be finite');
	const pending = listPendingFragmentState(repoRoot);
	const manifestsRoot = path.resolve(repoRoot, 'docs/releases/manifests');
	const releasesRoot = path.dirname(manifestsRoot);
	if (
		!existsSync(manifestsRoot) &&
		existsSync(releasesRoot) &&
		readdirSync(releasesRoot).some(
			(entry) => entry.toLowerCase() === 'manifests' && entry !== 'manifests',
		)
	) {
		throw new Error(
			'release manifests directory is not spelled exactly docs/releases/manifests',
		);
	}
	const consumedHashesByPath = new Map();
	let scannedManifestBytes = 0;
	let scannedManifestEntries = 0;
	let scannedHistoryBytes = 0;
	let amendedReleases = 0;
	if (existsSync(manifestsRoot)) {
		assertSafeDirectoryChain(repoRoot, 'docs/releases/manifests');
		// The history comparison lists this directory by its literal name; a
		// checkout that spells it with other case (Windows, macOS) would show
		// the filesystem one manifest and git none.
		// Every segment must be spelled exactly as git lists it.
		for (const [parent, entry] of [
			[repoRoot, 'docs'],
			[path.join(repoRoot, 'docs'), 'releases'],
			[path.join(repoRoot, 'docs/releases'), 'manifests'],
		]) {
			if (!readdirSync(parent).includes(entry)) {
				throw new Error(
					'release manifests directory is not spelled exactly docs/releases/manifests',
				);
			}
		}
		const names = readDirectoryNamesBounded(
			manifestsRoot,
			MAX_RELEASE_MANIFEST_SCAN,
			'release manifest',
		)
			.filter(
				(name) =>
					name !== path.basename(HISTORICAL_REPLAY_STATE) &&
					name.toLowerCase().endsWith('.json'),
			)
			.sort();
		for (const name of names) {
			const absolute = path.resolve(manifestsRoot, name);
			const stat = lstatSync(absolute);
			if (
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.size > MAX_RELEASE_MANIFEST_BYTES
			) {
				throw new Error('unsafe or oversized release manifest: ' + name);
			}
			scannedManifestBytes += stat.size;
			if (scannedManifestBytes > MAX_RELEASE_MANIFEST_AUDIT_BYTES) {
				throw new Error('release manifest audit byte cap exceeded');
			}
			const manifest = JSON.parse(readFileSync(absolute, 'utf8'));
			if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.fragments)) {
				throw new Error('malformed release manifest: ' + name);
			}
			if (manifest.fragments.length > MAX_FRAGMENT_ENTRIES) {
				throw new Error('release manifest fragment entry cap exceeded: ' + name);
			}
			scannedManifestEntries += manifest.fragments.length;
			if (scannedManifestEntries > MAX_RELEASE_MANIFEST_AUDIT_ENTRIES) {
				throw new Error('release manifest audit entry cap exceeded');
			}
			for (const fragment of manifest.fragments) {
				const { normalized } = containedPendingPath(repoRoot, fragment?.path ?? '');
				if (!/^[0-9a-f]{64}$/.test(fragment?.sha256 ?? '')) {
					throw new Error('malformed fragment hash in release manifest: ' + name);
				}
				const hashes = consumedHashesByPath.get(normalized) ?? new Set();
				hashes.add(fragment.sha256);
				consumedHashesByPath.set(normalized, hashes);
			}
			// Every manifest that names a tag speaks for that tag from the file
			// named after it: a second file, or an alias, cannot stand beside an
			// amended release, whatever its own name. Manifests without a tag
			// (older shape-only records) are not covered.
			if (
				typeof manifest.tag === 'string' &&
				RELEASE_TAG_RE.test(manifest.tag) &&
				name !== `v${RELEASE_TAG_RE.exec(manifest.tag)[1]}.json`
			) {
				throw new Error(
					'release manifest is not named after its tag: ' +
						name +
						' (tag ' +
						manifest.tag +
						')',
				);
			}
			// An amended release (issue #3966) is accepted only while its
			// history copy still hashes to the amended body: the copy is the
			// committed twin of the published Release body, so a later
			// unrecorded edit to the copy must fail here. The live Release
			// body is not visible to this audit; the procedure in
			// contributing.md checks it by hand. Unamended manifests keep the
			// shape-only audit they have always had.
			if (validateReleaseAmendments(manifest, name).length > 0) {
				const historyPath = releaseHistoryPath(manifest.tag);
				const historyAbsolute = safeRepositoryFilePath(repoRoot, historyPath);
				// The committed path must resolve on a case-insensitive checkout too.
				const historyName = path.basename(historyPath);
				if (
					existsSync(historyAbsolute) &&
					!readdirSync(path.dirname(historyAbsolute)).includes(historyName)
				) {
					throw new Error(
						'amended release history is not spelled exactly ' + historyPath,
					);
				}
				if (!existsSync(historyAbsolute)) {
					throw new Error('amended release history is missing: ' + historyPath);
				}
				const historyStat = lstatSync(historyAbsolute);
				if (historyStat.size > MAX_RELEASE_HISTORY_BYTES) {
					throw new Error('release history size cap exceeded: ' + historyPath);
				}
				scannedHistoryBytes += historyStat.size;
				if (scannedHistoryBytes > MAX_RELEASE_MANIFEST_AUDIT_BYTES) {
					throw new Error('release history audit byte cap exceeded');
				}
				const historyBytes = readFileSync(historyAbsolute);
				// The Release body is read back as text; bytes that are not
				// UTF-8 could never round-trip through that check.
				if (!isUtf8(historyBytes)) {
					throw new Error('amended release history is not UTF-8 text: ' + historyPath);
				}
				if (sha256(historyBytes) !== manifest.releaseBodySha256) {
					throw new Error(
						'amended release history does not match its manifest: ' + historyPath,
					);
				}
				amendedReleases += 1;
			}
		}
	}
	const consumedPending = [];
	for (const item of pending) {
		if (!item.regular) continue;
		const hashes = consumedHashesByPath.get(item.relativePath);
		if (hashes && hashes.has(sha256(readBoundedFragmentBytes(repoRoot, item.relativePath)))) {
			consumedPending.push(item.relativePath);
		}
	}
	let activeHistoricalReplay = false;
	let staleHistoricalReplay = false;
	const replayStatePath = safeRepositoryFilePath(repoRoot, HISTORICAL_REPLAY_STATE);
	if (existsSync(replayStatePath)) {
		const stateStat = lstatSync(replayStatePath);
		if (stateStat.size > MAX_CLEANUP_PLAN_BYTES) {
			throw new Error('historical replay state size cap exceeded');
		}
		const state = JSON.parse(readFileSync(replayStatePath, 'utf8'));
		if (
			state?.schemaVersion !== 1 ||
			typeof state.tagName !== 'string' ||
			typeof state.startedAt !== 'string' ||
			typeof state.expiresAt !== 'string'
		) {
			throw new Error('historical replay state is malformed');
		}
		const authorization = validateHistoricalReplayProof(state.replay, state.tagName);
		if (!authorization?.hasMoreWork) {
			throw new Error('historical replay state does not authorize more work');
		}
		const startedAt = Date.parse(state.startedAt);
		const expiresAt = Date.parse(state.expiresAt);
		if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt)) {
			throw new Error('historical replay state expiry is malformed');
		}
		if (
			startedAt > nowMs ||
			expiresAt !== startedAt + HISTORICAL_REPLAY_TTL_MS ||
			expiresAt <= nowMs ||
			expiresAt > nowMs + HISTORICAL_REPLAY_TTL_MS
		) {
			staleHistoricalReplay = true;
		}
		else activeHistoricalReplay = true;
	}
	const countViolation =
		pending.length > maxPendingFragments && !activeHistoricalReplay;
	return {
		pending: pending.length,
		limit: maxPendingFragments,
		consumedPending,
		violation:
			countViolation || consumedPending.length > 0 || staleHistoricalReplay,
		diagnostics: [
			'retention: ' +
				pending.length +
				' pending fragment(s), limit ' +
				maxPendingFragments,
			...(consumedPending.length > 0
				? [
						'retention: ' +
							consumedPending.length +
							' byte-identical consumed fragment(s) remain pending',
					]
				: []),
			...(activeHistoricalReplay
				? ['retention: authorized historical replay remains in progress']
				: []),
			...(staleHistoricalReplay
				? ['retention: historical replay authorization expired before completion']
				: []),
			...(amendedReleases > 0
				? [
						'release amendment: ' +
							amendedReleases +
							' amended release manifest(s) match their history copy',
					]
				: []),
		],
	};
}

async function readOptional(io, relativePath) {
	try {
		return await io.readText(relativePath);
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw error;
	}
}

/** One committed blob as bytes, or null when the commit does not have it. */
function gitBlob(spec, cwd) {
	try {
		return execFileSync('git', ['show', spec], {
			cwd,
			encoding: null,
			maxBuffer: SUBPROCESS_MAX_BUFFER,
			timeout: GIT_TIMEOUT_MS,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
	} catch {
		return null;
	}
}

/**
 * Amendment records only grow (issue #3966). The retention audit judges one
 * tree: with its record removed, an amended manifest reads as an ordinary
 * one. This compares the tree with a base commit, so a record can be appended
 * to but never removed, rewritten, or hidden by deleting or renaming its
 * manifest. The base is the merge-base of HEAD and `refs/remotes/origin/main`
 * whenever that is not HEAD itself — a pull-request merge ref, a merge-group
 * build, or a topic branch — so the comparison covers the whole change being
 * admitted, a stacked queue group included; otherwise (a push to `main`) it is
 * the first parent.
 *
 * Manifests are discovered from the tree listing and compared by blob, so
 * nothing depends on how a key is spelled, and a failed git call is an error
 * rather than an empty result.
 *
 * A first record must start from the hash the base recorded and that its
 * history copy hashed to. That is agreement with the base, not proof of what
 * the tag was published with: the live Release is outside this repository,
 * and the procedure in contributing.md checks it by hand.
 *
 * A checkout with no parent commit (a shallow clone) is reported and skipped;
 * every pull-request and merge-group CI checkout has full history.
 */
export function auditAmendmentHistory(repoRoot, options = {}) {
	if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
		throw new Error('repoRoot is required');
	}
	const runGitText = options.gitText ?? gitText;
	const runGitBlob = options.gitBlob ?? gitBlob;
	const failed = (what, error) =>
		new Error(
			'release amendment history: ' +
				what +
				': ' +
				(error instanceof Error ? error.message : String(error)),
		);
	const gitOrThrow = (what, args) => {
		try {
			return runGitText(args, repoRoot).trim();
		} catch (error) {
			throw failed(what, error);
		}
	};
	const head = gitOrThrow(
		'could not read the parent commit',
		['rev-list', '--parents', '-n', '1', 'HEAD'],
	)
		.split(/\s+/)
		.filter(Boolean);
	if (head.length < 2) {
		return {
			skipped: 'HEAD has no parent commit in this checkout',
			checked: 0,
		};
	}
	// The base is the merge-base of HEAD and the protected branch when that
	// ref exists and the merge-base is not HEAD itself (a push to main);
	// otherwise the first parent. The exact ref is read with for-each-ref so
	// that no tag of the same spelling can answer for it, and an ambiguous
	// merge-base is refused rather than resolved one way.
	const mainRef = 'refs/remotes/origin/main';
	let base = head[1];
	// The ref is matched by its whole name and used by its object id, so
	// neither a longer ref the pattern also catches nor a tag can stand in.
	const mainLine = gitOrThrow('could not read ' + mainRef, [
		'for-each-ref',
		'--format=%(refname) %(objectname)',
		mainRef,
	])
		.split('\n')
		.map((line) => line.trim())
		.find((line) => line.startsWith(mainRef + ' '));
	const mainTip = mainLine === undefined ? '' : mainLine.slice(mainRef.length + 1);
	// CI checks out with every branch; there the protected branch must be found.
	const requireMain = options.requireMain ?? process.env.GITHUB_ACTIONS === 'true';
	if (mainTip === '' && requireMain) {
		throw new Error(
			'release amendment history: ' + mainRef + ' was not found in this checkout',
		);
	}
	if (mainTip !== '') {
		if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(mainTip)) {
			throw new Error('release amendment history: unreadable ' + mainRef);
		}
		const mergeBases = gitOrThrow('could not find the merge-base with ' + mainRef, [
			'merge-base',
			'--all',
			'HEAD',
			mainTip,		])
			.split(/\s+/)
			.filter(Boolean);
		if (mergeBases.length > 1) {
			throw new Error(
				'release amendment history: ambiguous merge-base with ' +
					mainRef +
					' (' +
					mergeBases.join(', ') +
					')',
			);
		}
		if (mergeBases.length === 1 && mergeBases[0] !== head[0]) base = mergeBases[0];
		// A protected branch that already contains HEAD gives no base for an
		// admission event (pull request, merge group): refuse rather than
		// compare with the first parent. A push lands on main itself.
		if (
			requireMain &&
			mergeBases.length === 1 &&
			mergeBases[0] === head[0] &&
			process.env.GITHUB_EVENT_NAME !== 'push'
		) {
			throw new Error(
				'release amendment history: ' +
					mainRef +
					' already contains HEAD, so the base of this change cannot be established',
			);
		}
	}
	/**
	 * Manifest file name → blob id for the entries directly inside
	 * docs/releases/manifests/ at one revision, the same entries the retention
	 * audit reads. Not recursive: a nested file of the same name is not a
	 * manifest. An unsupported listing line is refused, not skipped.
	 */
	const manifestBlobs = (revision) => {
		// -z: entries end at a NUL and names are printed raw, never quoted, so
		// nothing in a name can be mistaken for markup or trimmed away.
		const text = gitOrThrow(
			'could not list the manifests of ' + revision,
			['ls-tree', '-z', revision, 'docs/releases/manifests/'],
		);
		const blobs = new Map();
		for (const entry of text.split('\0')) {
			if (entry === '') continue;
			const tab = entry.indexOf('\t');
			if (tab === -1) throw new Error('unreadable manifest listing: ' + entry);
			const [mode, type, id] = entry.slice(0, tab).split(/\s+/);
			const listed = entry.slice(tab + 1);
			// A name is taken exactly as listed; padding or a quote is a refusal.
			if (listed.includes('"') || listed !== listed.trim()) {
				throw new Error('unreadable manifest listing: ' + entry);
			}
			// git prints the path with the host's separator (a backslash on
			// Windows). The entry must be the expected directory followed by a
			// plain name; anything else in the remainder is refused, so no
			// name can collapse onto another through a separator it contains.
			const remainder = /^(?:docs[\\/]releases[\\/]manifests[\\/])(.+)$/.exec(
				listed,
			)?.[1];
			// Only a plain ASCII name is read; git prints anything else as
			// raw bytes that this output decoding could blur into another.
			if (remainder === undefined || !/^[A-Za-z0-9._-]+$/.test(remainder)) {
				throw new Error('unreadable manifest listing: ' + entry);
			}
			const name = remainder;
			if (type === 'tree') continue;
			if (type !== 'blob' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(id ?? '')) {
				throw new Error('unreadable manifest listing: ' + entry);
			}
			if (
				name.toLowerCase().endsWith('.json') &&
				name !== path.basename(HISTORICAL_REPLAY_STATE)
			) {
				blobs.set(name, id);
			}
		}
		if (blobs.size > MAX_RELEASE_MANIFEST_SCAN) {
			throw new Error('release manifest hard scan cap exceeded');
		}
		return blobs;
	};
	const atHead = manifestBlobs('HEAD');
	const atBase = manifestBlobs(base);
	/** Every amended release path must be spelled exactly as git lists it. */
	const refuseCaseAliases = (revision) => {
		for (const [directory, expected] of [
			['', 'docs'],
			['docs', 'releases'],
			['docs/releases', 'manifests'],
		]) {
			const text = gitOrThrow(
				'could not list ' + (directory || 'the repository root') + ' at ' + revision,
				// A trailing slash lists a directory's entries; without it git
				// names the directory itself.
				directory === ''
					? ['ls-tree', '-z', revision]
					: ['ls-tree', '-z', revision, directory + '/'],
			);
			for (const entry of text.split('\0')) {
				if (entry === '') continue;
				const listed = entry.slice(entry.indexOf('\t') + 1);
				// Only the entry's own name, after the last separator.
				const name = listed.slice(
					Math.max(listed.lastIndexOf('/'), listed.lastIndexOf('\\')) + 1,
				);
				if (name !== expected && name.toLowerCase() === expected.toLowerCase()) {
					throw new Error(
						'release path is spelled with another case at ' +
							revision +
							': ' + listed,
					);
				}
			}
		}
	};
	refuseCaseAliases('HEAD');
	refuseCaseAliases(base);
	/** Many blobs of one revision in a single git process; null for a missing one. */
	const readBatch = (revision, relatives) => {
		const out = {};
		if (relatives.length === 0) return out;
		let raw;
		try {
			raw = execFileSync('git', ['cat-file', '--batch'], {
				cwd: repoRoot,
				encoding: null,
				input: relatives.map((r) => `${revision}:${r}`).join('\n') + '\n',
				maxBuffer: SUBPROCESS_MAX_BUFFER,
				timeout: GIT_TIMEOUT_MS,
				stdio: ['pipe', 'pipe', 'ignore'],
			});
		} catch (error) {
			throw failed('could not read blobs at ' + revision, error);
		}
		let offset = 0;
		for (const relative of relatives) {
			const eol = raw.indexOf(0x0a, offset);
			const header = raw.toString('latin1', offset, eol);
			if (header.endsWith(' missing')) {
				out[relative] = null;
				offset = eol + 1;
				continue;
			}
			const size = Number(header.split(' ')[2]);
			if (!header.includes(' blob ') || !Number.isInteger(size)) {
				throw new Error('unreadable blob listing: ' + header);
			}
			out[relative] = raw.subarray(eol + 1, eol + 1 + size);
			offset = eol + 1 + size + 1;
		}
		return out;
	};
	// A listed manifest exists at that revision, so a failed read is an error;
	// only an unlisted name means the manifest is absent there.
	const readListed = (revision, relative) => {
		try {
			return JSON.parse(runGitBlob(`${revision}:${relative}`, repoRoot).toString('utf8'));
		} catch (error) {
			throw failed('could not read ' + relative + ' at ' + revision, error);
		}
	};
	let checked = 0;
	const problems = [];
	const names = [...new Set([...atHead.keys(), ...atBase.keys()])].sort();
	// Every manifest at HEAD is read, so an amended release whose manifest
	// did not change is still held to its committed body.
	const headPaths = names.filter((name) => atHead.has(name));
	const headBlobs = readBatch(
		'HEAD',
		headPaths.map((name) => 'docs/releases/manifests/' + name),
	);
	const amendedAtHead = new Map();
	for (const name of headPaths) {
		const bytes = headBlobs['docs/releases/manifests/' + name];
		const manifest = bytes === null ? null : JSON.parse(bytes.toString('utf8'));
		if (manifest !== null && validateReleaseAmendments(manifest, name).length > 0) {
			// The committed file, not only the one on disk, is named after its tag.
			if (name !== `v${RELEASE_TAG_RE.exec(manifest.tag)[1]}.json`) {
				throw new Error(
					'release manifest is not named after its tag at HEAD: ' +
						name +
						' (tag ' +
						manifest.tag +
						')',
				);
			}
			amendedAtHead.set(name, manifest);
		}
	}
	const headBodies = readBatch(
		'HEAD',
		[...amendedAtHead.values()].map((manifest) => releaseHistoryPath(manifest.tag)),
	);
	for (const [name, manifest] of amendedAtHead) {
		const body = headBodies[releaseHistoryPath(manifest.tag)];
		// What will be published is the committed body, read back as text: it
		// must be valid UTF-8 and hash to the recorded amended body, whatever
		// the working tree holds.
		if (
			body === undefined ||
			body === null ||
			!isUtf8(body) ||
			sha256(body) !== manifest.releaseBodySha256
		) {
			problems.push(
				name + ': committed body is not the recorded amended body as UTF-8 text',
			);
		}
	}
	for (const name of names) {
		// The same blob on both sides carries the same records.
		if (atHead.get(name) === atBase.get(name)) continue;
		const relative = 'docs/releases/manifests/' + name;
		const headManifest = atHead.has(name) ? readListed('HEAD', relative) : null;
		const baseManifest = atBase.has(name) ? readListed(base, relative) : null;
		const headRecords =
			headManifest === null ? [] : validateReleaseAmendments(headManifest, name);
		const baseRecords =
			baseManifest === null ? [] : validateReleaseAmendments(baseManifest, name);
		if (headRecords.length === 0 && baseRecords.length === 0) continue;
		checked += 1;
		if (headManifest === null) {
			problems.push(name + ': amended release manifest deleted relative to commit ' + base);
			continue;
		}
		const kept =
			headRecords.length >= baseRecords.length &&
			JSON.stringify(headRecords.slice(0, baseRecords.length)) ===
				JSON.stringify(baseRecords);
		if (!kept) {
			problems.push(
				name + ': amendment records removed or rewritten relative to commit ' + base,
			);
			continue;
		}
		const historyPath = releaseHistoryPath(headManifest.tag);
		if (baseRecords.length > 0) continue;
		const first = headRecords[0];
		const baseHistory = runGitBlob(`${base}:${historyPath}`, repoRoot);
		if (
			baseManifest?.releaseBodySha256 !== first.previousBodySha256 ||
			baseHistory === null ||
			sha256(baseHistory) !== first.previousBodySha256
		) {
			problems.push(
				name +
					': first amendment record does not start from the body recorded and committed at ' +
					base,
			);
		}
	}
	if (problems.length > 0) {
		throw new Error('release amendment history: ' + problems.join('; '));
	}
	return { skipped: null, checked, base };
}

/**
 * Reconcile exact tagged-release provenance with a current repository checkout.
 * The caller proves remote/local/HEAD tag equality and passes the canonical
 * commit value. This boundary is dry-run unless dryRun is explicitly false.
 */
export async function reconcileTaggedRelease(options) {
	const {
		repoRoot,
		tagName,
		release,
		tagCommit,
		entries = [],
		dryRun = true,
		historicalReplay = null,
		maxPendingFragments = MAX_PENDING_FRAGMENT_RETENTION,
		nowMs = Date.now(),
		log = () => {},
	} = options ?? {};
	if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
		throw new Error('repoRoot is required');
	}
	const match = RELEASE_TAG_RE.exec(tagName ?? '');
	if (!match) throw new Error('invalid release tag: ' + (tagName ?? ''));
	if (!release || release.tagName !== tagName) {
		throw new Error(
			'release tag mismatch: requested ' +
				tagName +
				', received ' +
				(release?.tagName ?? 'missing'),
		);
	}
	if (typeof tagCommit !== 'string' || tagCommit.length === 0) {
		throw new Error('canonical tag commit is required');
	}
	if (typeof release.body !== 'string') throw new Error('release body is required');
	// Git commits CRLF in the history copy as LF, so the recorded hash of such a
	// body does not match the committed file. As for an amendment, any CR is
	// refused.
	if (release.body.includes('\r')) {
		throw new Error(
			'release body must use LF line endings, but the body of ' +
				tagName +
				' contains a CR character',
		);
	}
	if (!Array.isArray(entries)) throw new Error('entries must be an array');
	if (entries.length > MAX_FRAGMENT_ENTRIES) {
		throw new Error('consumed fragment entry cap exceeded');
	}
	if (!Number.isInteger(maxPendingFragments) || maxPendingFragments < 0) {
		throw new Error('maxPendingFragments must be a non-negative integer');
	}
	const replayAuthorization = validateHistoricalReplayProof(
		historicalReplay,
		tagName,
	);

	const io = { ...defaultReconciliationIo(repoRoot), ...(options.io ?? {}) };
	const pending = listPendingFragmentState(repoRoot);
	const entryByPath = new Map();
	for (const entry of entries) {
		if (
			!entry ||
			(!Number.isInteger(entry.prNumber) && !Number.isInteger(entry.order)) ||
			typeof entry.filePath !== 'string' ||
			(typeof entry.content !== 'string' && !entry.archivedClaim)
		) {
			throw new Error('malformed consumed fragment entry');
		}
		const { normalized } = containedPendingPath(repoRoot, entry.filePath);
		let content = entry.content;
		let contentSha256;
		if (entry.archivedClaim) {
			// Claim-only archived entry (issue #3500): validated by RE-RESOLVING
			// the merged-manifest claim, never by content bytes — the raw bytes
			// are gone by construction; only the earlier manifest's claim
			// remains as the authoritative record of what was published.
			const claim = resolveArchivedClaim(repoRoot, normalized);
			if (
				!claim ||
				claim.sha256 !== entry.archivedClaim.sha256
			) {
				throw new Error('malformed archived claim: ' + normalized);
			}
			content = null;
			contentSha256 = claim.sha256;
		} else {
			if (Buffer.byteLength(entry.content, 'utf8') > MAX_FRAGMENT_BYTES) {
				throw new Error(
					'consumed fragment content size cap exceeded: ' + entry.filePath,
				);
			}
			contentSha256 = entry.contentSha256 ?? sha256(entry.content);
			if (!/^[0-9a-f]{64}$/.test(contentSha256)) {
				throw new Error('malformed consumed fragment hash: ' + normalized);
			}
			if (contentSha256 !== sha256(entry.content)) {
				throw new Error(
					'consumed fragment hash does not match UTF-8 content: ' + normalized,
				);
			}
		}
		const previous = entryByPath.get(normalized);
		if (
			previous &&
			(previous.content !== content ||
				previous.contentSha256 !== contentSha256)
		) {
			throw new Error('ambiguous consumed fragment content: ' + normalized);
		}
		if (!previous) {
			entryByPath.set(normalized, {
				...entry,
				content,
				filePath: normalized,
				contentSha256,
			});
		}
	}
	if (release.body.trim() === '' && entryByPath.size > 0) {
		// Issue #3500: an empty published body consumed nothing (e.g. v7.199.2).
		// No fragment bytes were published in an empty body, so nothing is
		// consumed and no manifest claim is recorded (zero-fragment
		// materializations are contract-correct). Issue #3519 feedback: the
		// previous wording claimed present fragments "stay pending for the
		// releases that actually publish them" — that was FALSE: candidacy is
		// per candidate-PR file list, so a fragment referenced only by
		// candidates of the empty-body release is never re-collected by later
		// releases and stays pending until retention pruning (the three
		// orphaned v7.199.2 fragments).
		log(
			'release body is empty — recording no consumed fragments for ' + tagName,
		);
		entryByPath.clear();
	}

	const eligible = new Set();
	const retained = [];
	for (const item of pending) {
		const consumed = entryByPath.get(item.relativePath);
		if (!consumed || !item.regular) {
			retained.push(item.relativePath);
			continue;
		}
		const current = await io.readBytes(item.relativePath);
		if (sha256(current) === consumed.contentSha256) eligible.add(item.relativePath);
		else retained.push(item.relativePath);
	}
	const projectedPending = pending.length - eligible.size;
	const retention = {
		limit: maxPendingFragments,
		current: pending.length,
		projected: projectedPending,
		violation: projectedPending > maxPendingFragments,
		authorizedIntermediate:
			projectedPending > maxPendingFragments &&
			replayAuthorization?.hasMoreWork === true,
	};
	const diagnostics = [
		'retention: projected ' +
			projectedPending +
			' pending fragment(s), limit ' +
			maxPendingFragments,
	];
	const retentionFailureResult = () => {
		diagnostics.push(
			'retention policy violation: a non-final historical replay batch is required',
		);
		for (const message of diagnostics) log(message);
		return {
			tagName,
			version: match[1],
			consumedFragments: [...entryByPath.keys()],
			deleted: [],
			retained,
			diagnostics,
			retention,
		};
	};
	if (retention.violation && !retention.authorizedIntermediate && dryRun) {
		return retentionFailureResult();
	}

	const markerStarts = countLiteral(release.body, MARKER_START);
	const markerEnds = countLiteral(release.body, MARKER_END);
	const markerShapeValid =
		entryByPath.size === 0
			? markerStarts === markerEnds && markerStarts <= 1
			: markerStarts === 1 && markerEnds === 1;
	if (!markerShapeValid) {
		throw new Error('release body has an invalid custom release-notes block');
	}
	if (entryByPath.size === 0 && hasNonEmptyCustomReleaseNotesBlock(release.body)) {
		throw new Error(
			'published custom release-notes block is non-empty but consumed-fragment provenance is empty',
		);
	}
	if (entryByPath.size > 0 && !publishedBlockMatchesEntries(release.body, entries)) {
		throw new Error('published custom release-notes block does not match consumed fragments');
	}

	const version = match[1];
	const historyPath = 'docs/releases/v' + version + '.md';
	const manifestPath = 'docs/releases/manifests/v' + version + '.json';
	const manifest = {
		schemaVersion: 1,
		tag: tagName,
		tagCommit,
		targetCommitish: release.targetCommitish ?? null,
		releaseBodySha256: sha256(release.body),
		fragments: [...entryByPath.values()]
			.sort((a, b) => a.filePath.localeCompare(b.filePath))
			.map((entry) => ({
				prNumber: Number.isInteger(entry.prNumber) ? entry.prNumber : null,
				...(Number.isInteger(entry.order) ? { order: entry.order } : {}),
				path: entry.filePath,
				sha256: entry.contentSha256,
			})),
	};
	const manifestText = serializeReleaseManifest(manifest);
	if (Buffer.byteLength(release.body, 'utf8') > MAX_RELEASE_HISTORY_BYTES) {
		throw new Error('release history size cap exceeded: ' + historyPath);
	}
	if (Buffer.byteLength(manifestText, 'utf8') > MAX_RELEASE_MANIFEST_BYTES) {
		throw new Error('release manifest size cap exceeded: ' + manifestPath);
	}
	for (const [relativePath, expected] of [
		[historyPath, release.body],
		[manifestPath, manifestText],
	]) {
		const current = await readOptional(io, relativePath);
		if (current !== null && current !== expected) {
			throw new Error('refusing to overwrite conflicting release history: ' + relativePath);
		}
	}
	let replayStateText = null;
	if (historicalReplay !== null) {
		let startedAt = new Date(nowMs).toISOString();
		let expiresAt = new Date(nowMs + HISTORICAL_REPLAY_TTL_MS).toISOString();
		const existingStateText = await readOptional(io, HISTORICAL_REPLAY_STATE);
		const currentIndex = historicalReplay.orderedTags.indexOf(tagName);
		if (existingStateText !== null) {
			const existingState = JSON.parse(existingStateText);
			const existingStart = Date.parse(existingState?.startedAt ?? '');
			const existingExpiry = Date.parse(existingState?.expiresAt ?? '');
			const existingReplay = validateHistoricalReplayProof(
				existingState?.replay,
				existingState?.tagName,
			);
			const previousIndex = historicalReplay.orderedTags.indexOf(
				existingState?.tagName,
			);
			const sameTag = currentIndex === previousIndex;
			const exactSuccessor = currentIndex === previousIndex + 1;
			const previousBatchIndex = existingState?.replay?.tags?.indexOf(
				existingState?.tagName,
			);
			const proofProgresses = sameTag
				? JSON.stringify(existingState?.replay) ===
					JSON.stringify(historicalReplay)
				: exactSuccessor &&
					(previousBatchIndex < existingState?.replay?.tags?.length - 1
						? JSON.stringify(existingState?.replay) ===
							JSON.stringify(historicalReplay)
						: historicalReplay.cursor === existingState?.replay?.nextCursor);
			if (
				existingState?.schemaVersion !== 1 ||
				!existingReplay?.hasMoreWork ||
				existingState?.replay?.tagListDigest !== historicalReplay.tagListDigest ||
				previousIndex < 0 ||
				!proofProgresses ||
				!Number.isFinite(existingStart) ||
				!Number.isFinite(existingExpiry) ||
				existingExpiry !== existingStart + HISTORICAL_REPLAY_TTL_MS ||
				existingExpiry <= nowMs ||
				existingExpiry > nowMs + HISTORICAL_REPLAY_TTL_MS
			) {
				throw new Error(
					'historical replay state cannot renew or replace its authorization window',
				);
			}
			expiresAt = existingState.expiresAt;
			startedAt = existingState.startedAt;
		} else if (currentIndex !== 0) {
			throw new Error('historical replay must begin with the first ordered tag');
		}
		if (replayAuthorization?.hasMoreWork) {
			replayStateText =
				JSON.stringify(
					{
						schemaVersion: 1,
						tagName,
						startedAt,
						expiresAt,
						replay: historicalReplay,
					},
					null,
					2,
				) + '\n';
		}
	}
	if (retention.violation && !retention.authorizedIntermediate) {
		return retentionFailureResult();
	}

	const deleted = [];
	if (!dryRun) {
		if ((await readOptional(io, historyPath)) === null) {
			await io.writeText(historyPath, release.body);
		}
		if ((await readOptional(io, manifestPath)) === null) {
			await io.writeText(manifestPath, manifestText);
		}
		for (const relativePath of [...eligible].sort()) {
			const { absolute } = containedPendingPath(repoRoot, relativePath);
			let stat;
			try {
				stat = lstatSync(absolute);
			} catch (error) {
				if (error?.code === 'ENOENT') continue;
				throw error;
			}
			const consumed = entryByPath.get(relativePath);
			if (
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				sha256(await io.readBytes(relativePath)) !== consumed.contentSha256
			) {
				retained.push(relativePath);
				diagnostics.push(
					'retention: fragment changed during apply and was retained: ' +
						relativePath,
				);
				continue;
			}
			await io.removePath(relativePath);
			deleted.push(relativePath);
			log('deleted consumed fragment ' + relativePath);
		}
		if (replayAuthorization?.hasMoreWork) {
			await io.writeText(HISTORICAL_REPLAY_STATE, replayStateText);
		} else if (historicalReplay !== null) {
			await io.removePath(HISTORICAL_REPLAY_STATE);
		}
	}
	for (const message of diagnostics) log(message);
	return {
		tagName,
		version,
		historyPath,
		manifestPath,
		consumedFragments: [...entryByPath.keys()],
		deleted,
		retained,
		diagnostics,
		retention,
	};
}

/**
 * Merge two arrays of PR candidate numbers into a single deduplicated array,
 * preserving first-seen order across both sources.
 *
 * `direct` entries come first (they are more reliable — explicit PR-number
 * references in the release body). Entries from `shaResolved` are appended
 * only if they haven't already appeared in `direct`.
 *
 * Exported for unit tests. Pure — no I/O, no side effects.
 */
export function mergeCandidateLists(direct, shaResolved) {
	if (!Array.isArray(direct) && !Array.isArray(shaResolved)) return [];
	// Seed `seen` and `out` both from the Set so intra-list duplicates in
	// `direct` are collapsed before any `shaResolved` entries are appended.
	const seen = new Set(Array.isArray(direct) ? direct : []);
	const out = Array.isArray(direct) ? [...seen] : [];
	for (const n of (Array.isArray(shaResolved) ? shaResolved : [])) {
		if (!seen.has(n)) {
			seen.add(n);
			out.push(n);
		}
	}
	return out;
}

// -----------------------------------------------------------------------------
// gh CLI shim — wrapped so update modes can be exercised at integration time
// while pure helpers stay testable without network access.
// -----------------------------------------------------------------------------

// Bounded subprocess invariant: every external-binary subprocess has an
// explicit timeout, bounded stdio, and an array-form argv. `gh` calls
// against the GitHub API resolve in low-single-digit seconds normally;
// the 30-second cap is generous but prevents an indefinite hang from
// stalling the workflow run.
const GH_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const SUBPROCESS_MAX_BUFFER = 16 * 1024 * 1024;

function ghJson(args, cwd = resolveRepoRoot()) {
	const raw = execFileSync('gh', args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: SUBPROCESS_MAX_BUFFER,
		timeout: GH_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return JSON.parse(raw);
}

function ghText(args, cwd = resolveRepoRoot()) {
	return execFileSync('gh', args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: SUBPROCESS_MAX_BUFFER,
		timeout: GH_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function ghInput(args, input, cwd = resolveRepoRoot()) {
	return execFileSync('gh', args, {
		cwd,
		input,
		encoding: 'utf8',
		maxBuffer: SUBPROCESS_MAX_BUFFER,
		timeout: GH_TIMEOUT_MS,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
}

function gitText(args, cwd = resolveRepoRoot()) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: SUBPROCESS_MAX_BUFFER,
		timeout: GIT_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

function tryGhJson(args) {
	try {
		return { ok: true, value: ghJson(args) };
	} catch (err) {
		return { ok: false, err };
	}
}

/**
 * Verify a candidate number is a PR (not an issue). Returns the parsed
 * PR object or null if the candidate is not a PR or the lookup failed.
 */
function verifyPr(num) {
	const res = tryGhJson(['pr', 'view', String(num), '--json', 'number,files']);
	if (!res.ok) return null;
	return res.value;
}

/**
 * Validate a candidate PR number from an API response.
 *
 * Guards against garbage values (NaN, zero, negative, excessively large)
 * that could slip through from malformed API responses.
 *
 * Exported for unit tests. Pure — no I/O, no side effects.
 *
 * @param {*} n — candidate number (may be any type from JSON)
 * @returns {boolean} — true if n is a valid PR number
 */
export function isValidPrNumber(n) {
	return (
		Number.isInteger(n) &&
		n > 0 &&
		n < 10 ** MAX_PR_DIGITS
	);
}

/**
 * From a flat array of candidate PR objects (e.g. the .flat()-ed result of a
 * `gh api --slurp` response), return the valid PR numbers in first-seen order,
 * skipping null/non-object/invalid entries. Pure — no I/O. Exported for tests.
 *
 * Defense-in-depth: a malformed API response containing null or non-object
 * slots must never throw here (which would crash the release-notes job and
 * discard already-extracted direct candidates — see resolveAllCandidates).
 * @param {unknown[]} prs
 * @returns {number[]}
 */
export function selectValidPrNumbers(prs) {
	if (!Array.isArray(prs)) return [];
	const seen = new Set();
	const out = [];
	for (const pr of prs) {
		if (pr && typeof pr === 'object' && isValidPrNumber(pr.number) && !seen.has(pr.number)) {
			seen.add(pr.number);
			out.push(pr.number);
		}
	}
	return out;
}

/**
 * Resolve a list of commit SHAs to PR numbers via the GitHub REST API.
 *
 * release-please with `changelog-notes-type: "github"` often emits commit
 * SHA links rather than PR-number links. For each SHA we call
 * `GET /repos/{repo}/commits/{sha}/pulls` to discover which PR(s) introduced
 * that commit, then collect their numbers for fragment lookup.
 *
 * Edge cases handled:
 * - A commit that maps to multiple PRs (e.g. cherry-picks): all PR numbers
 *   are collected; each is logged. Fragment de-duplication in
 *   `collectFragmentsForPrs` ensures a file is never included twice.
 * - API failures for a given SHA are logged and skipped (non-fatal).
 * - The GITHUB_REPOSITORY env var provides the repo slug (owner/repo).
 *   Without it the lookup is skipped gracefully.
 * - `--paginate --slurp` is passed to `gh api` so that commits associated
 *   with more than 30 PRs (e.g. heavily cherry-picked base commits) are not
 *   silently truncated to the first page. `--slurp` wraps each page into an
 *   outer JSON array (`[[...page1],[...page2]]`), which `.flat()` unwraps into
 *   a single PR-object array; without `--slurp`, `JSON.parse()` would fail
 *   on the multiple-array output from `--paginate`.
 *
 * Returns a deduplicated array of PR numbers in first-seen order.
 */
function resolveCommitShasToPrNumbers(shas, log, requireComplete = false) {
	if (!Array.isArray(shas) || shas.length === 0) return [];
	const repoSlug = process.env.GITHUB_REPOSITORY;
	if (!repoSlug) {
		if (requireComplete) {
			throw new Error(
				'incomplete release provenance: GITHUB_REPOSITORY is required for commit SHA resolution',
			);
		}
		log('GITHUB_REPOSITORY not set — cannot resolve commit SHAs to PR numbers');
		return [];
	}
	const seen = new Set();
	const out = [];
	for (const sha of shas) {
		const res = tryGhJson(['api', '--paginate', '--slurp', `repos/${repoSlug}/commits/${sha}/pulls`]);
		if (!res.ok || !Array.isArray(res.value)) {
			if (requireComplete) {
				throw new Error(
					'incomplete release provenance: failed to resolve commit SHA ' + sha,
				);
			}
			log(`skip SHA ${sha.slice(0, 7)} — API lookup failed`);
			continue;
		}
		// With --slurp, gh api returns an array of pages: [[...page1], [...page2]].
		// Flatten into a single array of PR objects.
		const prs = res.value.flat();
		if (prs.length === 0) {
			log(`SHA ${sha.slice(0, 7)} — no associated PRs found`);
			continue;
		}
		const validNums = selectValidPrNumbers(prs);
		if (validNums.length > 1) {
			log(`SHA ${sha.slice(0, 7)} — resolves to ${validNums.length} PRs: ${validNums.map((n) => `#${n}`).join(', ')}`);
		}
		for (const n of validNums) {
			if (!seen.has(n)) {
				seen.add(n);
				out.push(n);
			}
		}
	}
	return out;
}

/**
 * Extract and resolve all PR candidates from a release body.
 *
 * Shared by modeUpdatePr and modeUpdateRelease. Runs the direct
 * PR-number extractor first, then falls back to commit-SHA resolution,
 * and merges both result sets (deduped, first-seen order).
 *
 * Exported for unit tests. The only I/O is in `resolveCommitShasToPrNumbers`
 * (when commit SHAs are present); the rest is pure.
 *
 * @param {string} strippedBody — body with custom-release-notes block stripped
 * @param {(msg: string) => void} log — logger function
 * @returns {number[]} — merged array of PR numbers
 */
const MAX_CHANGELOG_FALLBACK_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_CANDIDATES = 50;

export function resolveAllCandidates(strippedBody, log, options = {}) {
	const { requireComplete = false } = options;
	const directCandidates = extractCandidatePrNumbers(strippedBody);
	if (directCandidates.length > MAX_RELEASE_CANDIDATES) {
		throw new Error('release candidate PR cap exceeded');
	}
	log(`found ${directCandidates.length} direct PR ref(s) in body`);

	const commitShas = extractCommitShasFromBody(strippedBody);
	if (commitShas.length > MAX_RELEASE_CANDIDATES) {
		throw new Error('release commit SHA candidate cap exceeded');
	}
	log(`found ${commitShas.length} commit SHA(s) in body`);
	let shaResolved = [];
	if (commitShas.length > 0) {
		try {
			shaResolved = resolveCommitShasToPrNumbers(
				commitShas,
				log,
				requireComplete,
			);
		} catch (err) {
			if (requireComplete) throw err;
			log(`commit-SHA resolution failed unexpectedly — continuing with direct candidates only: ${err instanceof Error ? err.message : String(err)}`);
			shaResolved = [];
		}
	}
	log(`resolved ${shaResolved.length} PR number(s) from commit SHAs`);

	return mergeCandidateLists(directCandidates, shaResolved);
}

/**
 * Read a fragment from the workspace if it exists, otherwise null.
 * Paths are normalized to forward-slash form. The script always runs from
 * the repo root in CI; we resolve relative to the repo root computed from
 * this script's own location for local invocations.
 */
export function readFragmentFromWorkspace(repoRoot, filePath) {
	assertSafeDirectoryChain(repoRoot, FRAGMENT_DIR);
	const { absolute: abs } = containedPendingPath(repoRoot, filePath);
	if (!existsSync(abs)) return null;
	const stat = lstatSync(abs);
	if (!stat.isFile() || stat.isSymbolicLink()) {
		throw new Error('unsafe release fragment: ' + filePath);
	}
	if (stat.size > MAX_FRAGMENT_BYTES) {
		throw new Error('release fragment size cap exceeded: ' + filePath);
	}
	const bytes = readBoundedFragmentBytes(repoRoot, filePath);
	return {
		content: decodeFragmentBytes(bytes, filePath),
		contentSha256: sha256(bytes),
	};
}

/**
 * Repo root resolution: this script lives at `<repoRoot>/scripts/`.
 */
function resolveRepoRoot() {
	const here = path.dirname(fileURLToPath(import.meta.url));
	return path.resolve(here, '..');
}

/**
 * Extract the CHANGELOG.md section for a specific version.
 *
 * Section headings look like:
 *   ## [7.146.1](https://github.com/owner/repo/compare/v7.146.0...v7.146.1) (2026-08-24)
 *
 * The match is a prefix scan for `## [<version>]` with the closing bracket
 * immediately after the version, so 7.146.1 never matches a 7.146.10 heading.
 * Returns the heading line plus every line up to (excluding) the next
 * `## [` heading, or null when the version has no section (e.g. a degenerate
 * meta-only release that never added a changelog entry).
 *
 * Pure — no I/O. Exported for unit tests. Used by modeUpdateRelease as the
 * fallback candidate source when the release body itself has no PR/commit
 * references (observed on releases cut with an empty body, e.g. v7.146.1).
 */
export function extractChangelogSection(changelog, version) {
	if (typeof changelog !== 'string' || typeof version !== 'string' || version.length === 0) {
		return null;
	}
	const prefix = `## [${version}]`;
	const lines = changelog.split('\n');
	const startIdx = lines.findIndex((line) => line.startsWith(prefix));
	if (startIdx === -1) return null;
	const out = [lines[startIdx]];
	for (let i = startIdx + 1; i < lines.length; i++) {
		if (lines[i].startsWith('## [')) break;
		out.push(lines[i]);
	}
	return out.join('\n');
}

/**
 * Edit a PR body, then settle-verify that the custom-release-notes block
 * survived an external rewrite race.
 *
 * Third-party bots (observed: the cubic PR-description bot on release PR
 * #2331 — injected body wiped 7s after our edit) can rewrite the PR body
 * right after this script edits it. After EVERY attempt — including a
 * no-op attempt where the body already carried the block — we wait
 * `delayMs`, re-fetch the body, and if the marker block is gone, run a
 * FULL fresh attempt (re-reading the body and re-extracting candidates
 * from it, never reusing the prior attempt's stale combined notes).
 *
 * All I/O is injected (`fetchBody`, `applyEdit`, `sleep`) so unit tests
 * exercise the race without mocking the `gh` subprocess. `runAttempt`
 * performs one read-extract-upsert-edit pass and returns
 * `{ body, blockExpected }`. When an attempt legitimately produces no
 * block (zero candidates or zero pending fragments — nothing to inject),
 * `blockExpected` is false and the loop exits immediately without
 * settle-verifying: an absent block is the intended outcome, not an
 * external rewrite, so no false warning is emitted and no settle delay
 * is paid.
 *
 * Returns true when the final observed body contains the marker block (or
 * no block was expected).
 */
export async function verifyBlockSurvived(opts) {
	const {
		runAttempt,
		fetchBody,
		applyEdit,
		sleep,
		delayMs,
		maxAttempts = 2,
		log = () => {},
	} = opts;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const result = await runAttempt({ attempt, fetchBody, applyEdit, log });
		const blockExpected =
			typeof result === 'string' ? true : result?.blockExpected !== false;
		if (!blockExpected) {
			log('no fragments to inject — skipping settle-verify (absent block is expected)');
			return true;
		}
		if (delayMs > 0) await sleep(delayMs);
		const settled = await fetchBody();
		if (settled.includes(MARKER_START) && settled.includes(MARKER_END)) {
			if (attempt > 1) log(`marker block survived after attempt ${attempt}`);
			return true;
		}
		log(`marker block vanished after attempt ${attempt} (external rewrite suspected)`);
		if (attempt < maxAttempts) {
			log('re-running a full attempt against the freshly-fetched body');
		}
	}
	log(
		`::warning::custom-release-notes block did not survive ${maxAttempts} attempt(s) — external body rewriter may have clobbered it`,
	);
	return false;
}

/**
 * Resolve an archived-fragment claim for a pending path that is no longer on
 * disk (issue #3500): a merged release manifest in
 * docs/releases/manifests/*.json whose fragments[] carries the path proves the
 * bytes were published and deleted by an earlier materialization. A fragment
 * consumed, re-added with different bytes, and consumed again is normal
 * history: DISTINCT digests resolve to the LATEST consumption (greatest
 * manifest tag — semver descending, manifest-name descending tiebreak), not
 * a throw (issue #3519 feedback — the live corpus carries 32 such
 * double-claimed paths, and throw-on-distinct stranded any release whose
 * candidate list referenced one). A malformed digest is not a claim; a
 * malformed manifest is a throw (issue #3519 feedback — silent skips let a
 * claim resolve past a broken record; the retention audit already fails
 * closed on the same shapes). Returns null when no manifest claims the path.
 * Scan shape mirrors auditFragmentRetention's bounded manifest walk.
 */
export function resolveArchivedClaim(repoRoot, filePath) {
	if (typeof repoRoot !== 'string' || typeof filePath !== 'string') return null;
	const manifestsRoot = path.resolve(repoRoot, 'docs/releases/manifests');
	if (!existsSync(manifestsRoot)) return null;
	assertSafeDirectoryChain(repoRoot, 'docs/releases/manifests');
	const names = readDirectoryNamesBounded(
		manifestsRoot,
		MAX_RELEASE_MANIFEST_SCAN,
		'release manifest',
	)
		.filter(
			(name) =>
				name !== path.basename(HISTORICAL_REPLAY_STATE) &&
				name.toLowerCase().endsWith('.json'),
		)
		.sort();
	let scannedBytes = 0;
	let scannedEntries = 0;
	const candidates = [];
	for (const name of names) {
		const absolute = path.resolve(manifestsRoot, name);
		const stat = lstatSync(absolute);
		if (
			!stat.isFile() ||
			stat.isSymbolicLink() ||
			stat.size > MAX_RELEASE_MANIFEST_BYTES
		) {
			throw new Error('unsafe or oversized release manifest: ' + name);
		}
		scannedBytes += stat.size;
		if (scannedBytes > MAX_RELEASE_MANIFEST_AUDIT_BYTES) {
			throw new Error('release manifest audit byte cap exceeded');
		}
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(absolute, 'utf8'));
		} catch (error) {
			// Issue #3519 feedback: malformed manifests are repo content the
			// retention audit already fails closed on; silently skipping them
			// here would let a claim resolve past a broken record.
			throw new Error('malformed release manifest: ' + name);
		}
		if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.fragments)) {
			throw new Error('malformed release manifest: ' + name);
		}
		scannedEntries += manifest.fragments.length;
		if (scannedEntries > MAX_RELEASE_MANIFEST_AUDIT_ENTRIES) {
			throw new Error('release manifest audit entry cap exceeded');
		}
		for (const fragment of manifest.fragments) {
			if (
				!fragment ||
				fragment.path !== filePath ||
				typeof fragment.sha256 !== 'string' ||
				!/^[0-9a-f]{64}$/.test(fragment.sha256)
			) {
				continue;
			}
			// Issue #3519 feedback: a fragment consumed, re-added with different
			// bytes, and consumed again is normal history, not corruption — the
			// live corpus carries 32 such double-claimed paths, and the previous
			// throw-on-distinct-digests rule stranded any release whose candidate
			// list referenced one. Latest consumption wins: pick the claim from
			// the greatest manifest tag (semver descending; lexicographic name
			// descending as the tiebreak for non-semver tags).
			candidates.push({ name, tag: manifest.tag, sha256: fragment.sha256 });
		}
	}
	if (candidates.length === 0) return null;
	candidates.sort((a, b) => {
		const av = parseTagSemver(a.tag);
		const bv = parseTagSemver(b.tag);
		if (av && bv && (av.major !== bv.major || av.minor !== bv.minor || av.patch !== bv.patch)) {
			return (bv.major - av.major) || (bv.minor - av.minor) || (bv.patch - av.patch);
		}
		return b.name < a.name ? -1 : b.name > a.name ? 1 : 0;
	});
	return { manifest: candidates[0].name, sha256: candidates[0].sha256 };
}

function parseTagSemver(tag) {
	if (typeof tag !== 'string') return null;
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
	if (!m) return null;
	return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Live-path duplicate-consumption guard (issue #3519 feedback): claim-only
 * entries render as nothing, so re-running update-release against a body
 * that already carries a release-notes block would silently REWRITE that
 * block without the archived fragments' sections. Fail closed with the
 * named hazard on the live path — the same class the tagged-release path
 * already refuses — whenever archived entries exist and the current body
 * contains the block markers.
 */
export function assertNoLiveArchivedRewrite(entries, releaseBody) {
	const archived = (Array.isArray(entries) ? entries : [])
		.filter((entry) => entry?.archivedClaim)
		.map((entry) => entry.filePath);
	if (archived.length > 0 && String(releaseBody).includes(MARKER_START)) {
		throw new Error(
			'incomplete release provenance: published block references already-archived fragment: ' +
				archived.join(', ') +
				' — duplicate-consumption hazard',
		);
	}
}

/**
 * Collect fragments for the given candidate PR numbers.
 * Each PR is verified (skips issues / 404s), its file list is fetched,
 * pending fragments are filtered, and contents are read from the
 * workspace. Returns the `entries` array shape expected by
 * `combineFragments`.
 */
export function collectFragmentsForPrs(
	candidates,
	repoRoot,
	log,
	options = {},
) {
	if (!Array.isArray(candidates) || candidates.length > MAX_RELEASE_CANDIDATES) {
		throw new Error('release candidate PR cap exceeded');
	}
	const {
		requireComplete = false,
		verifyCandidate = verifyPr,
		readFragment = readFragmentFromWorkspace,
	} = options;
	const entries = [];
	const seenPaths = new Set();
	for (const num of candidates) {
		const pr = verifyCandidate(num);
		if (pr?.kind === 'non-pr') {
			log(`skip #${num} — reference is an issue, not a PR`);
			continue;
		}
		if (!pr || !Array.isArray(pr.files)) {
			if (requireComplete) {
				throw new Error(
					'incomplete release provenance: failed to resolve candidate PR #' + num,
				);
			}
			log(`skip #${num} — not a PR or no files`);
			continue;
		}
		const fragPaths = filterPendingFragmentPaths(pr.files);
		if (fragPaths.length > MAX_FRAGMENT_ENTRIES) {
			throw new Error('release fragment entry cap exceeded for #' + num);
		}
		if (fragPaths.length === 0) continue;
		for (const fp of fragPaths) {
			if (seenPaths.has(fp)) continue;
			seenPaths.add(fp);
			const fragment = readFragment(repoRoot, fp);
			if (fragment === null) {
				if (requireComplete) {
					// Issue #3500: a candidate PR's fragment may already be consumed
					// by an earlier materialization (deleted from pending, claim
					// recorded in a merged manifest). Resolve it as a claim-only
					// archived entry instead of failing the whole provenance run;
					// with no claim the availability failure still fails closed.
					const claim = resolveArchivedClaim(repoRoot, fp);
					if (claim) {
						log(
							'fragment ' +
								fp +
								' referenced by #' +
								num +
								' resolved via archived claim in ' +
								claim.manifest,
						);
						entries.push({
							prNumber: num,
							filePath: fp,
							archivedClaim: claim,
						});
						// The aggregate entry cap must bound claim-only entries
						// too (they are full collection members), not only the
						// content-bearing arm below (round-5 plan-critic finding).
						if (entries.length > MAX_FRAGMENT_ENTRIES) {
							throw new Error('release fragment entry cap exceeded');
						}
						continue;
					}
					throw new Error(
						'incomplete release provenance: fragment referenced by #' +
							num +
							' is unavailable: ' +
							fp,
					);
				}
				log(`fragment ${fp} referenced by #${num} not found in workspace`);
				continue;
			}
			entries.push({ prNumber: num, filePath: fp, ...fragment });
			if (entries.length > MAX_FRAGMENT_ENTRIES) {
				throw new Error('release fragment entry cap exceeded');
			}
		}
	}
	return entries;
}

export function verifyProvenanceCandidate(num) {
	const pr = tryGhJson(['pr', 'view', String(num), '--json', 'number,files']);
	if (pr.ok) return pr.value;
	const repoSlug = requireRepoSlug();
	const issue = tryGhJson(['api', `repos/${repoSlug}/issues/${num}`]);
	if (issue.ok && !issue.value?.pull_request) return { kind: 'non-pr' };
	throw new Error(
		'incomplete release provenance: failed to classify candidate #' + num,
	);
}

/**
 * Decide the CHANGELOG-fallback outcome for a release whose body yielded no
 * PR candidates. I/O is injected (readChangelog / statChangelog /
 * resolveCandidates) so unit tests cover every exit branch:
 *   - section missing or CHANGELOG unreadable/oversized -> exit 0 (degenerate
 *     release; warn), candidates []
 *   - section present but zero candidates               -> exit 1 (advisory
 *     loud failure; warn), candidates []
 *   - candidates found                                   -> exit 0, candidates
 *     clamped to MAX_FALLBACK_CANDIDATES
 */
export async function decideChangelogFallback(opts) {
	const {
		tagName,
		repoRoot,
		readChangelog,
		statChangelog,
		resolveCandidates,
		log,
	} = opts;
	log('Release body has no PR references — falling back to the CHANGELOG section for this version');
	const version = tagName.startsWith('v') ? tagName.slice(1) : tagName;
	const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
	let section = null;
	try {
		const stat = statChangelog(changelogPath);
		if (stat.size > MAX_CHANGELOG_FALLBACK_BYTES) {
			log(`CHANGELOG.md exceeds the ${MAX_CHANGELOG_FALLBACK_BYTES}-byte fallback cap (${stat.size} bytes) — refusing the unbounded read`);
		} else {
			section = extractChangelogSection(readChangelog(changelogPath), version);
		}
	} catch {
		log(`CHANGELOG.md not found in workspace (${changelogPath}) — no fallback available`);
	}
	if (section === null) {
		log(`::warning::no PR refs in release body and no CHANGELOG section for ${version} — release stays bare`);
		// Degenerate release (no changelog entry at all): legitimate.
		return { exitCode: 0, candidates: [] };
	}
	const resolved = resolveCandidates(section, log);
	if (resolved.length > MAX_FALLBACK_CANDIDATES) {
		log(`clamping CHANGELOG-fallback candidates from ${resolved.length} to ${MAX_FALLBACK_CANDIDATES}`);
	}
	const candidates = resolved.slice(0, MAX_FALLBACK_CANDIDATES);
	if (candidates.length === 0) {
		log(`::warning::CHANGELOG section for ${version} exists but yielded no PR candidates — refusing to fail silently`);
		// Advisory loud failure. Deliberately does NOT gate publish-npm
		// (that job needs only release-please); this reddens the workflow
		// run so a bare release is visible instead of silently green.
		return { exitCode: 1, candidates: [] };
	}
	return { exitCode: 0, candidates };
}

// -----------------------------------------------------------------------------
// Mode: update-pr — keep the open release-please PR body in sync.
// -----------------------------------------------------------------------------

async function modeUpdatePr(log) {
	const repoRoot = resolveRepoRoot();
	const prList = tryGhJson([
		'pr',
		'list',
		'--label',
		'autorelease: pending',
		'--json',
		'number',
		'--limit',
		'5',
	]);
	if (!prList.ok || !Array.isArray(prList.value) || prList.value.length === 0) {
		log('No autorelease PR found — exiting 0');
		return 0;
	}
	const releasePr = prList.value[0];
	const settleDelayMs = Number.parseInt(
		process.env.FRAGMENT_SETTLE_DELAY_MS ?? '45000',
		10,
	);

	// One read-extract-upsert-edit pass over the CURRENT body. Always
	// re-fetches so a retry after an external rewrite re-extracts candidates
	// from the fresh body instead of reusing stale combined notes.
	const runAttempt = async ({ fetchBody, applyEdit, log: attemptLog }) => {
		const body = (await fetchBody()) ?? '';
		const strippedBody = stripCustomReleaseNotesBlock(body);
		const allCandidates = resolveAllCandidates(strippedBody, attemptLog);
		if (allCandidates.length === 0) {
			attemptLog('Release PR body has no PR references (direct or via commit SHAs) — nothing to inject');
			return { body, blockExpected: false };
		}
		attemptLog(`collecting fragments for ${allCandidates.length} candidate PR(s): ${allCandidates.map((n) => `#${n}`).join(', ')}`);
		const entries = collectFragmentsForPrs(allCandidates, repoRoot, attemptLog);
		if (entries.length === 0) {
			attemptLog('No pending fragments found across referenced PRs');
			return { body, blockExpected: false };
		}
		// Rendered form (issue #2899): strip fragment frontmatter for display;
		// provenance comparisons keep the raw join and tolerate both forms.
		const combined = combineRenderedFragments(entries);
		const newBody = upsertReleaseNotesBlock(body, combined);
		if (newBody !== body) {
			await applyEdit(newBody);
			attemptLog(`Updated release PR #${releasePr.number} with ${entries.length} fragment(s)`);
			return { body: newBody, blockExpected: true };
		}
		attemptLog('Release PR body already up to date');
		return { body, blockExpected: true };
	};

	const fetchBody = async () => {
		const res = tryGhJson([
			'pr',
			'view',
			String(releasePr.number),
			'--json',
			'body',
		]);
		return res.ok ? (res.value?.body ?? '') : '';
	};
	const applyEdit = async (newBody) => {
		ghInput(['pr', 'edit', String(releasePr.number), '--body-file', '-'], newBody);
	};

	await verifyBlockSurvived({
		runAttempt,
		fetchBody,
		applyEdit,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		delayMs: Number.isFinite(settleDelayMs) && settleDelayMs >= 0 ? settleDelayMs : 45_000,
		log,
	});
	return 0;
}

// -----------------------------------------------------------------------------
// Mode: update-release — keep the GitHub Release body in sync after a tag.
// -----------------------------------------------------------------------------

async function modeUpdateRelease(log) {
	const tagName = process.env.TAG_NAME;
	if (!tagName) {
		log('TAG_NAME env var not set — exiting 0');
		return 0;
	}
	const repoRoot = resolveRepoRoot();
	const rel = tryGhJson(['release', 'view', tagName, '--json', 'body,tagName']);
	if (!rel.ok) {
		log(`Release ${tagName} not found — exiting 0`);
		return 0;
	}
	const releaseBody = rel.value.body || '';
	// Strip any previously-injected block before scanning — same defense as
	// modeUpdatePr: prevents re-scanning our own injected content on re-runs.
	const strippedBody = stripCustomReleaseNotesBlock(releaseBody);

	// Extract direct PR refs and resolve commit-SHA links, then merge.
	let allCandidates = resolveAllCandidates(strippedBody, log, {
		requireComplete: true,
	});

	// Fallback: release-please has been observed to create releases with an
	// EMPTY body (e.g. v7.146.1, v7.145.1). The tag workspace's CHANGELOG.md
	// always carries the version section with /commit/<40-hex> links, so it
	// is a reliable secondary candidate source. Unlike the release PR body,
	// the GitHub Release body has no regenerator — without this fallback the
	// release would stay bare forever.
	if (allCandidates.length === 0) {
		const decision = await decideChangelogFallback({
			tagName,
			repoRoot,
			readChangelog: (p) => readFileSync(p, 'utf8'),
			statChangelog: (p) => statSync(p),
			resolveCandidates: (section, log2) =>
				resolveAllCandidates(section, log2, { requireComplete: true }),
			log,
		});
		if (decision.exitCode !== 0) {
			return decision.exitCode;
		}
		allCandidates = decision.candidates;
		if (allCandidates.length > 0) {
			log(`resolved ${allCandidates.length} candidate PR(s) from the CHANGELOG fallback`);
		}
	}
	log(`collecting fragments for ${allCandidates.length} candidate PR(s): ${allCandidates.map((n) => `#${n}`).join(', ')}`);
	const entries = collectFragmentsForPrs(allCandidates, repoRoot, log, {
		requireComplete: true,
		verifyCandidate: verifyProvenanceCandidate,
	});
	if (entries.length === 0) {
		log('No pending fragments found across referenced PRs — exiting 0');
		return 0;
	}
	// Issue #3519 feedback: claim-only entries render as nothing, so a
	// re-run of update-release for a body that already carries a
	// release-notes block would silently REWRITE that block without the
	// archived fragments' sections. That is the duplicate-consumption class
	// the tagged-release path already fails closed on — the live path now
	// does too (the PR's "still fails closed" claim is true on both paths).
	assertNoLiveArchivedRewrite(entries, releaseBody);
	// Rendered form (issue #2899): strip fragment frontmatter for display;
	// provenance comparisons keep the raw join and tolerate both forms.
	const combined = combineRenderedFragments(entries);
	const newBody = upsertReleaseNotesBlock(releaseBody, combined);
	if (newBody === releaseBody) {
		log(`Release ${tagName} body already up to date — exiting 0`);
		return 0;
	}
	ghInput(['release', 'edit', tagName, '--notes-file', '-'], newBody);
	log(`Updated release ${tagName} with ${entries.length} fragment(s)`);
	return 0;
}

const MAX_TAG_PEEL_DEPTH = 5;
const MAX_CLEANUP_PLAN_BYTES = 16 * 1024 * 1024;
export const MAX_HISTORICAL_TAGS = 1_000;
export const MAX_HISTORICAL_BATCH_SIZE = 25;

function parseModeFlags(args) {
	const flags = {
		apply: false,
		tag: null,
		out: null,
		plan: null,
		tagsFile: null,
		cursor: null,
		batchSize: null,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--apply') {
			flags.apply = true;
			continue;
		}
		if (
			arg === '--tag' ||
			arg === '--out' ||
			arg === '--plan' ||
			arg === '--tags-file' ||
			arg === '--cursor' ||
			arg === '--historical-batch' ||
			arg === '--batch-size'
		) {
			const value = args[index + 1];
			if (!value || value.startsWith('--')) {
				throw new Error(arg + ' requires a value');
			}
			const key = arg
				.slice(2)
				.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
			flags[key] = value;
			index += 1;
			continue;
		}
		throw new Error('unknown option: ' + arg);
	}
	return flags;
}

/**
 * Select one bounded, resumable historical replay batch. The caller owns the
 * oldest-to-newest tag ordering; cursors bind an offset to that list's digest.
 * A non-null nextCursor is the explicit signal that retention may remain above
 * policy until another batch is processed.
 */
export function createHistoricalReplayBatch(
	tags,
	cursor = '0',
	batchSize = MAX_HISTORICAL_BATCH_SIZE,
) {
	if (!Array.isArray(tags) || tags.length === 0) {
		throw new Error('historical tags must be a non-empty array');
	}
	if (tags.length > MAX_HISTORICAL_TAGS) {
		throw new Error(
			'historical tag hard cap exceeded: ' +
				tags.length +
				' > ' +
				MAX_HISTORICAL_TAGS,
		);
	}
	if (
		!Number.isInteger(batchSize) ||
		batchSize < 1 ||
		batchSize > MAX_HISTORICAL_BATCH_SIZE
	) {
		throw new Error(
			'historical batch size must be between 1 and ' +
				MAX_HISTORICAL_BATCH_SIZE,
		);
	}
	const seen = new Set();
	for (const tag of tags) {
		if (typeof tag !== 'string' || !RELEASE_TAG_RE.test(tag)) {
			throw new Error('invalid historical release tag: ' + String(tag));
		}
		if (seen.has(tag)) throw new Error('duplicate historical release tag: ' + tag);
		seen.add(tag);
	}
	const tagListDigest = sha256(JSON.stringify(tags));
	let start = 0;
	if (cursor !== '0') {
		const match = /^([0-9a-f]{64}):(0|[1-9]\d*)$/.exec(cursor ?? '');
		if (!match) {
			throw new Error('historical cursor is malformed');
		}
		if (match[1] !== tagListDigest) {
			throw new Error('historical cursor does not match the ordered tag list');
		}
		start = Number(match[2]);
	}
	if (!Number.isSafeInteger(start) || start > tags.length) {
		throw new Error('historical cursor is outside the tag list');
	}
	if (cursor !== '0' && start === tags.length) {
		throw new Error('historical cursor points past the final batch');
	}
	const end = Math.min(start + batchSize, tags.length);
	const boundCursor = tagListDigest + ':' + start;
	return {
		schemaVersion: 1,
		cursor: boundCursor,
		tagListDigest,
		orderedTags: [...tags],
		tags: tags.slice(start, end),
		nextCursor: end < tags.length ? tagListDigest + ':' + end : null,
		complete: end === tags.length,
	};
}

/**
 * Validate that retention authorization is a coherent batch emitted by
 * createHistoricalReplayBatch, not a standalone cursor-shaped string.
 */
export function validateHistoricalReplayProof(replay, tagName) {
	if (replay === null || replay === undefined) return null;
	if (
		replay.schemaVersion !== 1 ||
		!Array.isArray(replay.tags) ||
		replay.tags.length === 0 ||
		replay.tags.length > MAX_HISTORICAL_BATCH_SIZE ||
		!replay.tags.includes(tagName) ||
		!Array.isArray(replay.orderedTags) ||
		replay.orderedTags.length === 0 ||
		replay.orderedTags.length > MAX_HISTORICAL_TAGS ||
		new Set(replay.orderedTags).size !== replay.orderedTags.length ||
		replay.orderedTags.some(
			(tag) => typeof tag !== 'string' || !RELEASE_TAG_RE.test(tag),
		) ||
		typeof replay.complete !== 'boolean' ||
		!/^[0-9a-f]{64}$/.test(replay.tagListDigest ?? '')
	) {
		throw new Error('historical replay proof is malformed');
	}
	const cursorMatch = /^([0-9a-f]{64}):(0|[1-9]\d*)$/.exec(
		replay.cursor ?? '',
	);
	const nextMatch =
		replay.nextCursor === null
			? null
			: /^([0-9a-f]{64}):(0|[1-9]\d*)$/.exec(replay.nextCursor ?? '');
	const start = Number(cursorMatch?.[2]);
	const end = start + replay.tags.length;
	if (
		!cursorMatch ||
		cursorMatch[1] !== replay.tagListDigest ||
		sha256(JSON.stringify(replay.orderedTags)) !== replay.tagListDigest ||
		(replay.complete
			? replay.nextCursor !== null || end !== replay.orderedTags.length
			: !nextMatch ||
				nextMatch[1] !== replay.tagListDigest ||
				Number(nextMatch[2]) !== end ||
				end >= replay.orderedTags.length) ||
		JSON.stringify(replay.tags) !==
			JSON.stringify(replay.orderedTags.slice(start, end))
	) {
		throw new Error('historical replay proof is not a contiguous batch');
	}
	const tagIndex = replay.tags.indexOf(tagName);
	return {
		nextCursor: replay.nextCursor,
		hasMoreWork: tagIndex < replay.tags.length - 1 || replay.nextCursor !== null,
	};
}

function requireRepoSlug() {
	const repoSlug = process.env.GITHUB_REPOSITORY;
	if (!repoSlug || !/^[^/\s]+\/[^/\s]+$/.test(repoSlug)) {
		throw new Error('GITHUB_REPOSITORY must be set to owner/repository');
	}
	return repoSlug;
}

export function peelRemoteTagObject(repoSlug, tagName, getJson = ghJson) {
	let object = getJson([
		'api',
		'repos/' + repoSlug + '/git/ref/tags/' + encodeURIComponent(tagName),
	]).object;
	for (let depth = 0; depth <= MAX_TAG_PEEL_DEPTH; depth += 1) {
		if (!object || typeof object.sha !== 'string') {
			throw new Error('remote tag object is malformed');
		}
		if (object.type === 'commit') return object.sha;
		if (object.type !== 'tag' || depth === MAX_TAG_PEEL_DEPTH) {
			throw new Error('remote tag did not peel to a commit within the depth cap');
		}
		object = getJson(['api', 'repos/' + repoSlug + '/git/tags/' + object.sha]).object;
	}
	throw new Error('remote tag peel failed');
}

export function validateExactTagProof(remoteCommit, localCommit, headCommit) {
	if (
		typeof remoteCommit !== 'string' ||
		remoteCommit.length === 0 ||
		remoteCommit !== localCommit ||
		localCommit !== headCommit
	) {
		throw new Error(
			'exact tag proof failed: remote=' +
				(remoteCommit ?? 'missing') +
				' local=' +
				(localCommit ?? 'missing') +
				' HEAD=' +
				(headCommit ?? 'missing'),
		);
	}
	return remoteCommit;
}

export async function resolveReleaseEntries(
	tagName,
	releaseBody,
	repoRoot,
	log,
	options = {},
) {
	const {
		readChangelog = (filePath) => readFileSync(filePath, 'utf8'),
		statChangelog = (filePath) => statSync(filePath),
		readFragment = readFragmentFromWorkspace,
		listFragments = listPendingFragmentState,
		verifyCandidate = verifyProvenanceCandidate,
	} = options;
	const payload = customReleaseNotesPayload(releaseBody);
	if (payload) {
		let markerSelection = null;
		try {
			const markerCandidates = resolveAllCandidates(payload, log);
			const markerEntries = collectFragmentsForPrs(
				markerCandidates,
				repoRoot,
				log,
				{ readFragment, verifyCandidate },
			);
			markerSelection = selectEntriesForPublishedBlock(
				markerEntries,
				releaseBody,
			);
		} catch (error) {
			log(
				'marker-derived provenance did not resolve exactly: ' +
					(error instanceof Error ? error.message : String(error)),
			);
		}
		// A marker match is unique only among the PRs that the prose cites. Another
		// pending file can explain the same block, so the workspace scan decides
		// (issue #4278). When both agree, the marker match also has PR numbers.
		try {
			const scanned = reconstructPublishedBlockFromWorkspace(
				repoRoot,
				releaseBody,
				{ listFragments, readFragment },
			);
			const confirmed =
				markerSelection?.length === scanned.length &&
				scanned.every(
					(entry, index) =>
						entry.filePath === markerSelection[index].filePath,
				);
			return confirmed ? markerSelection : scanned;
		} catch (error) {
			log(
				'bounded workspace provenance scan did not resolve exactly: ' +
					(error instanceof Error ? error.message : String(error)),
			);
			if (markerSelection) {
				log(
					'::warning::marker-derived match discarded, the changelog fallback decides: ' +
						formatFragmentPaths(
							markerSelection.map((entry) => entry.filePath),
						),
				);
			}
		}
	}
	const strippedBody = stripCustomReleaseNotesBlock(releaseBody);
	let candidates = resolveAllCandidates(strippedBody, log, {
		requireComplete: true,
	});
	if (candidates.length === 0) {
		const decision = await decideChangelogFallback({
			tagName,
			repoRoot,
			readChangelog,
			statChangelog,
			resolveCandidates: (section, nestedLog) =>
				resolveAllCandidates(section, nestedLog, { requireComplete: true }),
			log,
		});
		if (decision.exitCode !== 0) {
			throw new Error('release candidate fallback failed for ' + tagName);
		}
		candidates = decision.candidates;
	}
	const entries = collectFragmentsForPrs(candidates, repoRoot, log, {
		// Issue #3519 feedback: an empty published body consumed nothing, so
		// it must not strand on claim-resolution failures either — with an
		// empty body there is nothing to provenance-check, so missing
		// fragments are logged-and-skipped and the zero-consumption branch in
		// reconcileTaggedRelease clears whatever entries exist.
		requireComplete: releaseBody !== '',
		verifyCandidate,
		readFragment,
	});
	if (payload) {
		const selected = selectEntriesForPublishedBlock(entries, releaseBody);
		if (selected) {
			for (const entry of entries) {
				if (selected.includes(entry)) continue;
				const dropped =
					'candidate fragment not in the published block, not consumed: ' +
					entry.filePath;
				// A pending file can stay unpublished, so that case is a warning.
				log(
					entry.archivedClaim
						? dropped + ' (archived)'
						: '::warning::' + dropped,
				);
			}
			return selected;
		}
		const archived = entries
			.filter((entry) => entry?.archivedClaim)
			.map((entry) => entry.filePath);
		throw new Error(
			'incomplete release provenance: published block could not be reconstructed exactly' +
				(archived.length > 0
					? ' (published block references already-archived fragment: ' +
						archived.join(', ') +
						' — duplicate-consumption hazard)'
					: ''),
		);
	}
	return entries;
}

function writeAtomicJson(filePath, value) {
	const absolute = path.resolve(filePath);
	mkdirSync(path.dirname(absolute), { recursive: true });
	const temporary = absolute + '.tmp-' + process.pid;
	const content = JSON.stringify(value, null, 2) + '\n';
	if (Buffer.byteLength(content, 'utf8') > MAX_CLEANUP_PLAN_BYTES) {
		throw new Error('cleanup plan exceeds byte cap');
	}
	writeFileSync(temporary, content, 'utf8');
	renameSync(temporary, absolute);
}

export function resolveCleanupPlanPath(repoRoot, candidate) {
	if (typeof candidate !== 'string' || candidate.length === 0) {
		throw new Error('cleanup plan path is required');
	}
	const normalized = candidate.replace(/\\/g, '/');
	if (
		path.isAbsolute(candidate) ||
		normalized.split('/').some((segment) => segment === '..') ||
		!normalized.startsWith('.release-fragment-cleanup/') ||
		normalized.slice('.release-fragment-cleanup/'.length).includes('/') ||
		!normalized.toLowerCase().endsWith('.json')
	) {
		throw new Error(
			'cleanup plan path must be a JSON file under .release-fragment-cleanup/',
		);
	}
	const plansRoot = path.resolve(repoRoot, '.release-fragment-cleanup');
	if (existsSync(plansRoot) && lstatSync(plansRoot).isSymbolicLink()) {
		throw new Error('cleanup plan directory must not be a symlink');
	}
	const absolute = path.resolve(repoRoot, normalized);
	if (!absolute.startsWith(plansRoot + path.sep)) {
		throw new Error('cleanup plan path escaped repository containment');
	}
	if (existsSync(absolute)) {
		const stat = lstatSync(absolute);
		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error('cleanup plan path must be a regular non-symlink file');
		}
	}
	return absolute;
}

async function modePrepareCleanup(log, args) {
	const flags = parseModeFlags(args);
	const tagName = flags.tag ?? process.env.TAG_NAME;
	if (!tagName) throw new Error('prepare-cleanup requires --tag or TAG_NAME');
	const repoRoot = resolveRepoRoot();
	const repoSlug = requireRepoSlug();
	const release = ghJson([
		'release',
		'view',
		tagName,
		'--json',
		'body,tagName,targetCommitish',
	]);
	if (release.tagName !== tagName) {
		throw new Error('release tag mismatch for ' + tagName);
	}
	const remoteCommit = peelRemoteTagObject(repoSlug, tagName);
	const localCommit = gitText(['rev-parse', tagName + '^{commit}'], repoRoot);
	const headCommit = gitText(['rev-parse', 'HEAD'], repoRoot);
	validateExactTagProof(remoteCommit, localCommit, headCommit);
	const entries = await resolveReleaseEntries(
		tagName,
		release.body ?? '',
		repoRoot,
		log,
	);
	let historicalReplay = null;
	if (flags.historicalBatch) {
		const batchPath = resolveCleanupPlanPath(repoRoot, flags.historicalBatch);
		const stat = statSync(batchPath);
		if (!stat.isFile() || stat.size > MAX_CLEANUP_PLAN_BYTES) {
			throw new Error('historical batch proof is not a bounded regular file');
		}
		historicalReplay = JSON.parse(readFileSync(batchPath, 'utf8'));
		validateHistoricalReplayProof(historicalReplay, tagName);
	}
	const plan = {
		schemaVersion: 1,
		tagName,
		tagCommit: remoteCommit,
		release: {
			tagName: release.tagName,
			targetCommitish: release.targetCommitish ?? null,
			body: release.body ?? '',
		},
		entries,
		historicalReplay,
	};
	log(
		'prepared cleanup plan for ' +
			tagName +
			' with ' +
			entries.length +
			' fragment(s)' +
			(flags.apply ? '' : ' (dry run)'),
	);
	if (flags.apply) {
		if (!flags.out) throw new Error('--apply requires --out for prepare-cleanup');
		writeAtomicJson(resolveCleanupPlanPath(repoRoot, flags.out), plan);
		log('wrote cleanup plan to ' + flags.out);
	}
	return 0;
}

function modePrepareHistoricalBatch(log, args) {
	const flags = parseModeFlags(args);
	if (!flags.tagsFile) {
		throw new Error('prepare-historical-batch requires --tags-file');
	}
	const repoRoot = resolveRepoRoot();
	const tagsPath = resolveCleanupPlanPath(repoRoot, flags.tagsFile);
	const stat = statSync(tagsPath);
	if (!stat.isFile() || stat.size > MAX_CLEANUP_PLAN_BYTES) {
		throw new Error('historical tags file is not a bounded regular file');
	}
	const input = JSON.parse(readFileSync(tagsPath, 'utf8'));
	if (input?.schemaVersion !== 1 || !Array.isArray(input.tags)) {
		throw new Error('historical tags file must use schemaVersion 1 with tags');
	}
	const rawBatchSize = flags.batchSize ?? String(MAX_HISTORICAL_BATCH_SIZE);
	if (!/^[1-9]\d*$/.test(rawBatchSize)) {
		throw new Error('historical batch size must be a positive integer');
	}
	const result = createHistoricalReplayBatch(
		input.tags,
		flags.cursor ?? '0',
		Number(rawBatchSize),
	);
	process.stderr.write(
		'prepared historical batch at cursor ' +
			result.cursor +
			(result.nextCursor === null
				? ' (final batch)'
				: '; resume with --cursor ' + result.nextCursor) +
			'\n',
	);
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	return 0;
}

function readCleanupPlan(repoRoot, planPath) {
	const absolute = resolveCleanupPlanPath(repoRoot, planPath);
	const stat = statSync(absolute);
	if (!stat.isFile() || stat.size > MAX_CLEANUP_PLAN_BYTES) {
		throw new Error('cleanup plan is not a bounded regular file');
	}
	const plan = JSON.parse(readFileSync(absolute, 'utf8'));
	if (plan?.schemaVersion !== 1) throw new Error('unsupported cleanup plan schema');
	return plan;
}

function refreshCleanupPlanProvenance(repoRoot, plan) {
	const repoSlug = requireRepoSlug();
	const remoteCommit = peelRemoteTagObject(repoSlug, plan.tagName);
	const localCommit = gitText(['rev-parse', plan.tagName + '^{commit}'], repoRoot);
	const headCommit = gitText(['rev-parse', 'HEAD'], repoRoot);
	validateExactTagProof(remoteCommit, localCommit, headCommit);
	if (remoteCommit !== plan.tagCommit) {
		throw new Error('cleanup plan tag commit is stale: ' + plan.tagName);
	}
	const release = ghJson([
		'release',
		'view',
		plan.tagName,
		'--json',
		'body,tagName,targetCommitish',
	]);
	if (
		release.tagName !== plan.release.tagName ||
		sha256(release.body ?? '') !== sha256(plan.release.body ?? '')
	) {
		throw new Error('cleanup plan release body is stale: ' + plan.tagName);
	}
	return {
		tagCommit: remoteCommit,
		release: {
			tagName: release.tagName,
			targetCommitish: release.targetCommitish ?? null,
			body: release.body ?? '',
		},
	};
}

async function modeApplyCleanup(log, args) {
	const flags = parseModeFlags(args);
	if (!flags.plan) throw new Error('apply-cleanup requires --plan');
	const repoRoot = resolveRepoRoot();
	const plan = readCleanupPlan(repoRoot, flags.plan);
	const fresh = refreshCleanupPlanProvenance(repoRoot, plan);
	const result = await reconcileTaggedRelease({
		repoRoot,
		tagName: plan.tagName,
		release: fresh.release,
		tagCommit: fresh.tagCommit,
		entries: plan.entries,
		historicalReplay: plan.historicalReplay ?? null,
		dryRun: !flags.apply,
		log,
	});
	process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	return result.retention.violation && !result.retention.authorizedIntermediate
		? 1
		: 0;
}

function modeVerifyRetention(log, args) {
	if (args.length > 0) throw new Error('verify-retention does not accept options');
	const repoRoot = resolveRepoRoot();
	const result = auditFragmentRetention(repoRoot);
	for (const message of result.diagnostics) log(message);
	const amendmentHistory = auditAmendmentHistory(repoRoot);
	log(
		amendmentHistory.skipped
			? `release amendment history: ${amendmentHistory.skipped}`
			: `release amendment history: ${amendmentHistory.checked} amended manifest(s) compared with commit ${amendmentHistory.base}`,
	);
	const sinceMs = Date.now() - RETENTION_TREND_WINDOW_DAYS * 24 * 60 * 60 * 1000;
	const addedInWindow = countPendingAddsSince(
		repoRoot,
		new Date(sinceMs).toISOString(),
	);
	const trend = computeRetentionTrend({
		pending: result.pending,
		limit: result.limit,
		addedInWindow,
		windowDays: RETENTION_TREND_WINDOW_DAYS,
	});
	const daysToLimitText =
		trend.daysToLimit === null ? 'n/a (no adds in window)' : String(trend.daysToLimit);
	log(
		`retention trend: add rate ${trend.addRatePerDay}/day (${RETENTION_TREND_WINDOW_DAYS}-day window, ${addedInWindow} added); days-to-limit ${daysToLimitText}`,
	);
	const warning = retentionWallWarning(result.pending, result.limit, trend);
	if (warning !== null) {
		log(`::warning::${warning} (pending ${result.pending}, limit ${result.limit})`);
	}
	process.stdout.write(
		JSON.stringify({ ...result, trend, amendmentHistory }, null, 2) + '\n',
	);
	return result.violation ? 1 : 0;
}

// -----------------------------------------------------------------------------
// CLI dispatch.
// -----------------------------------------------------------------------------

/**
 * Reduce a mode failure to one clean GitHub Actions error annotation naming
 * the failing input where the error carries one (e.g. a decode failure names
 * its fragment file). The full stack is still printed separately by the CLI
 * handler; this is the operator-facing line (issue #2899). Leading blank
 * lines are skipped so the annotation is never empty, an already-annotated
 * message is not double-prefixed, and CR is stripped alongside LF.
 */
export function describeModeError(error) {
	const raw =
		error instanceof Error && typeof error.message === 'string'
			? error.message
			: '';
	const firstLine =
		raw
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? '';
	const message =
		firstLine.length > 0
			? firstLine.replace(/^::error::/, '')
			: 'release-notes-fragments failed with a non-error value';
	return `::error::${message}`;
}

// Issue #2898 contract: exactly the CLI modes whose execution path reaches the
// `gh` binary (ghJson / ghInput / tryGhJson). Workflow steps invoking one of
// these modes must carry GH_TOKEN (and GITHUB_REPOSITORY where slug resolution
// is needed) in their step env — enforced by
// tests/unit/scripts/ci/release-fragments-gh-auth-shape-2898.test.ts. When
// adding a mode that calls gh, add it here so the shape test covers it.
export const MODES_REQUIRING_GH = [
	'update-pr',
	'update-release',
	'prepare-cleanup',
	'apply-cleanup',
];

// Retention-trend diagnostics (issue #2898): how fast pending fragments are
// added and how many days remain before the retention limit reddens drift CI.
export const RETENTION_TREND_WINDOW_DAYS = 14;
export const RETENTION_WARN_DAYS = 30;
// Warn even when the add rate stalls if pending is already this close to the
// hard limit (PR #2911 review: a 740/750 state with a quiet window must not
// read as safe just because days-to-limit is undefined).
export const RETENTION_NEAR_WALL_RATIO = 0.9;

export function retentionWallWarning(pending, limit, trend) {
	if (!Number.isFinite(pending) || pending < 0) {
		throw new Error('retention warning pending count must be a non-negative finite number');
	}
	if (!Number.isFinite(limit) || limit <= 0) {
		throw new Error('retention warning limit must be a positive finite number');
	}
	if (
		!trend ||
		(trend.daysToLimit !== null && !Number.isFinite(trend.daysToLimit)) ||
		!Number.isFinite(trend.addRatePerDay)
	) {
		throw new Error('retention warning trend must carry finite daysToLimit/addRatePerDay');
	}
	if (trend.daysToLimit !== null && trend.daysToLimit < RETENTION_WARN_DAYS) {
		return `retention wall under ${RETENTION_WARN_DAYS} days: days-to-limit ${trend.daysToLimit} at add rate ${trend.addRatePerDay}/day`;
	}
	if (
		trend.daysToLimit === null &&
		pending / limit >= RETENTION_NEAR_WALL_RATIO
	) {
		return `pending fragments within ${Math.round((1 - RETENTION_NEAR_WALL_RATIO) * 100)}% of the limit with no adds recorded in the last ${RETENTION_TREND_WINDOW_DAYS}-day window`;
	}
	return null;
}

export function computeRetentionTrend({
	pending,
	limit,
	addedInWindow,
	windowDays,
}) {
	if (!Number.isFinite(pending) || pending < 0) {
		throw new Error('retention trend pending count must be a non-negative finite number');
	}
	if (!Number.isFinite(limit) || limit <= 0) {
		throw new Error('retention trend limit must be a positive finite number');
	}
	if (!Number.isFinite(addedInWindow) || addedInWindow < 0) {
		throw new Error('retention trend added count must be a non-negative finite number');
	}
	if (!Number.isInteger(windowDays) || windowDays <= 0) {
		throw new Error('retention trend window must be a positive integer number of days');
	}
	const addRatePerDay =
		Math.round((addedInWindow / windowDays) * 100) / 100;
	let daysToLimit = null;
	if (addRatePerDay > 0) {
		const headroom = Math.max(limit - pending, 0);
		daysToLimit = Math.round((headroom / addRatePerDay) * 10) / 10;
	}
	return {
		windowDays,
		addedInWindow,
		addRatePerDay,
		daysToLimit,
	};
}

export function countPendingAddsSince(repoRoot, sinceIso, runGitText = gitText) {
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(String(sinceIso))) {
		throw new Error('retention trend since must be an ISO-8601 timestamp');
	}
	const output = runGitText(
		[
			'log',
			'--diff-filter=A',
			'--name-only',
			'--pretty=format:',
			'--since',
			String(sinceIso),
			'--',
			'docs/releases/pending',
		],
		repoRoot,
	);
	let added = 0;
	for (const line of String(output).split('\n')) {
		if (line.trim().length > 0) added += 1;
	}
	return added;
}

/**
 * GitHub Actions reads a workflow command such as `::warning::` only at the
 * start of a line, so such a message gets no prefix.
 */
export function formatLogLine(message) {
	return message.startsWith('::')
		? message
		: `[release-notes-fragments] ${message}`;
}

async function main() {
	const mode = process.argv[2];
	const log = (msg) => {
		process.stdout.write(`${formatLogLine(msg)}\n`);
	};
	switch (mode) {
		case 'update-pr':
			return modeUpdatePr(log);
		case 'update-release':
			return modeUpdateRelease(log);
		case 'prepare-cleanup':
			return modePrepareCleanup(log, process.argv.slice(3));
		case 'prepare-historical-batch':
			return modePrepareHistoricalBatch(log, process.argv.slice(3));
		case 'apply-cleanup':
			return modeApplyCleanup(log, process.argv.slice(3));
		case 'verify-retention':
			return modeVerifyRetention(log, process.argv.slice(3));
		default:
			process.stderr.write(
				'Usage: release-notes-fragments.mjs <update-pr|update-release|prepare-cleanup|prepare-historical-batch|apply-cleanup|verify-retention>\n',
			);
			return 2;
	}
}

// Run when invoked directly (not when imported by tests).
const isDirectInvocation =
	import.meta.url === `file://${process.argv[1]}` ||
	process.argv[1]?.endsWith('release-notes-fragments.mjs');

if (isDirectInvocation) {
	main().then(
		(code) => process.exit(code ?? 0),
		(err) => {
			// One clean, file-naming line first (GitHub Actions renders the
			// ::error:: annotation; a decode failure names its fragment),
			// then the full stack for debugging (issue #2899).
			process.stderr.write(describeModeError(err) + '\n');
			process.stderr.write(`[release-notes-fragments] ERROR: ${err?.stack ?? err}\n`);
			process.exit(1);
		},
	);
}
