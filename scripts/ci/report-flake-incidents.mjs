import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_COMMENT_BYTES = 60_000;
const MAX_TRIALS = 1_000;
const MAX_UPDATES = 20;
const MAX_PAGES = 12;
const MARKER_PREFIX = '<!-- swarm-flake-signature-v';
const MARKER = /^<!-- swarm-flake-signature-v1 ([A-Za-z0-9_-]+) -->$/;
const CORE_PREFIX = '# CORE-TREE (requires human review): ';
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const ATTEMPT = /^[1-9][0-9]{0,5}$/;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function readBounded(path, maxBytes) {
	if (statSync(path).size > maxBytes) {
		throw new Error('Flake report input exceeds its size limit');
	}
	return readFileSync(path, 'utf8');
}

function readCommentPage(path) {
	try {
		const comments = JSON.parse(readBounded(path, MAX_PAGE_BYTES));
		if (Array.isArray(comments) && comments.length <= 100) return comments;
	} catch {
		// Avoid printing raw GitHub data in Actions logs.
	}
	throw new Error('Could not read a complete flake report comment page');
}

function validTrial(trial) {
	if (!Array.isArray(trial) || trial.length !== 3) return false;
	const [id, attempt, at] = trial;
	return (
		typeof id === 'string' &&
		RUN_ID.test(id) &&
		typeof attempt === 'string' &&
		ATTEMPT.test(attempt) &&
		typeof at === 'string' &&
		UTC_TIMESTAMP.test(at) &&
		Number.isFinite(Date.parse(at)) &&
		new Date(at).toISOString().replace('.000Z', 'Z') === at
	);
}

function trialKey([id, attempt]) {
	return id + '/' + attempt;
}

function validCandidatePath(path) {
	return (
		typeof path === 'string' &&
		path.length > 0 &&
		path.length <= 1024 &&
		// A signature is a display value, never a file path used by this script.
		Array.from(path).every((character) => {
			const code = character.codePointAt(0);
			return code >= 32 && code !== 127;
		})
	);
}

function readBotRecord(comment) {
	if (
		comment?.user?.type !== 'Bot' ||
		comment.user.login !== 'github-actions[bot]' ||
		typeof comment.body !== 'string' ||
		!comment.body.startsWith(MARKER_PREFIX)
	) {
		return null;
	}
	if (!Number.isSafeInteger(comment.id) || comment.id <= 0) {
		throw new Error('Flake report comment has an invalid numeric ID');
	}
	const match = MARKER.exec(comment.body.split('\n', 1)[0]);
	if (match && Buffer.byteLength(comment.body, 'utf8') <= MAX_COMMENT_BYTES) {
		try {
			const { path, signature, trials } = JSON.parse(
				Buffer.from(match[1], 'base64url').toString('utf8'),
			);
			if (
				validCandidatePath(path) &&
				typeof signature === 'string' &&
				/^[0-9a-f]{64}$/.test(signature) &&
				Array.isArray(trials) &&
				trials.length > 0 &&
				trials.length <= MAX_TRIALS &&
				trials.every(validTrial) &&
				new Set(trials.map(trialKey)).size === trials.length
			) {
				return { id: comment.id, path, signature, trials };
			}
		} catch {
			// Preserve the existing comment and report its ID without its contents.
		}
	}
	throw new Error('Malformed or unsupported flake report comment #' + comment.id);
}

function compareTrials(left, right) {
	return left[2].localeCompare(right[2]) || trialKey(left).localeCompare(trialKey(right));
}

function runLink(repository, [id]) {
	return 'https://github.com/' + repository + '/actions/runs/' + id;
}

function renderReport(repository, path, signature, needsHumanReview, trials) {
	const marker = Buffer.from(JSON.stringify({ path, signature, trials }), 'utf8').toString('base64url');
	const escapedPath = path.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	const visibleTrials = trials.length > 12 ? [trials[0], ...trials.slice(-11)] : trials;
	return [
		MARKER_PREFIX + '1 ' + marker + ' -->',
		'### Merge-queue flake <code>' + escapedPath + '</code>',
		'',
		'Owner: CI maintainers',
		'',
		'Signature: <code>' + signature.slice(0, 12) + '</code>',
		'',
		'First seen: ' + trials[0][2],
		'',
		'Last seen: ' + trials.at(-1)[2],
		'',
		'Independent trials: ' + trials.length,
		'',
		needsHumanReview
			? 'Core-tree candidate. Human review required before quarantine.'
			: 'Review this candidate before adding it to the appropriate quarantine list.',
		'',
		'CI evidence (the triggering runs retain raw annotations, and Flake Detection retains its suggestions):',
		...visibleTrials.map(
			(trial) => '- ' + trial[2] + ' · [Run ' + trial[0] + ', attempt ' + trial[1] + '](' + runLink(repository, trial) + ')',
		),
		'',
	].join('\n');
}

function collectCandidates(suggestionsFile, annotationsFile, infraSignatures) {
	const paths = new Map();
	for (const line of readBounded(suggestionsFile, 64 * 1024).split(/\r?\n/)) {
		if (!line) continue;
		const needsHumanReview = line.startsWith(CORE_PREFIX);
		const path = needsHumanReview ? line.slice(CORE_PREFIX.length) : line;
		if (!validCandidatePath(path)) throw new Error('Invalid flake candidate path');
		paths.set(path, needsHumanReview || paths.get(path) === true);
	}

	const candidates = new Map();
	const annotations = readBounded(annotationsFile, 512 * 1024);
	for (const line of annotations.split(/\r?\n/)) {
		const match = /^::(notice|error) file=([^:]+)::(.*)$/.exec(line);
		if (!match) continue;
		const [, level, path, rawDetail] = match;
		if (!paths.has(path)) continue;
		const lowered = line.toLowerCase();
		if (infraSignatures.some((signature) => lowered.includes(signature))) continue;
		// The retry ordinal is delivery detail. Preserve the actual annotation
		// kind and reason so unrelated failures in one test file stay distinct.
		const detail = rawDetail.trim().replace(/^Passed on retry \d+ \(flaky\):/, 'Passed on retry (flaky):');
		const signature = createHash('sha256')
			.update(path + '\0' + level + '\0' + detail)
			.digest('hex');
		candidates.set(signature, { path, level, needsHumanReview: paths.get(path) });
	}
	if (candidates.size === 0) {
		throw new Error('Flake report delivery has no usable signatures');
	}
	return candidates;
}

// MAX_UPDATES bounds the posts of one delivery. Never or least recently
// reported signatures come first, so later runs reach the ones left out. A
// retry-pass (notice) then outranks a hard failure; path and signature make the
// choice independent of the annotation order.
function selectUpdates(pending) {
	const key = ({ signature, level, path, previous }) => [
		previous.at(-1)?.[2] ?? '',
		level === 'notice' ? '0' : '1',
		path,
		signature,
	];
	const ordered = pending
		.map((item) => [key(item), item])
		.sort(([a], [b]) => {
			const at = a.findIndex((part, index) => part !== b[index]);
			return a[at] < b[at] ? -1 : 1;
		})
		.map(([, item]) => item);
	const leftOut = ordered.length - MAX_UPDATES;
	if (leftOut > 0) {
		console.log(
			'::warning::Flake report limit: reporting ' + MAX_UPDATES + ' of ' + ordered.length +
				' signatures, ' + leftOut + ' left out. The flake-suggestions artifact lists every file.',
		);
	}
	return ordered.slice(0, MAX_UPDATES);
}

function planReports(directory, repository, suggestionsFile, annotationsFile, pageCount, infraPatterns) {
	if (
		!/^[-A-Za-z0-9]+\/[-A-Za-z0-9_.]+$/.test(repository) ||
		!Number.isInteger(pageCount) ||
		pageCount < 1 ||
		pageCount > MAX_PAGES
	) {
		throw new Error('Invalid flake report context');
	}
	const trial = [
		process.env.DETECTION_RUN_ID,
		process.env.DETECTION_RUN_ATTEMPT,
		process.env.DETECTION_RUN_AT,
	];
	if (
		!validTrial(trial) ||
		process.env.DETECTION_RUN_URL?.toLowerCase() !==
			('https://github.com/' + repository + '/actions/runs/' + trial[0]).toLowerCase()
	) {
		throw new Error('Invalid triggering CI execution metadata');
	}

	const candidates = collectCandidates(suggestionsFile, annotationsFile, infraPatterns.map((pattern) => pattern.toLowerCase()));

	const records = new Map();
	for (let page = 1; page <= pageCount; page += 1) {
		const comments = readCommentPage(join(directory, 'comments-' + page + '.json'));
		if ((comments.length < 100) !== (page === pageCount)) {
			throw new Error('Flake report comment pagination did not reach a short final page');
		}
		for (const comment of comments) {
			const record = readBotRecord(comment);
			if (!record || !candidates.has(record.signature)) continue;
			const prior = records.get(record.signature);
			if (candidates.get(record.signature).path !== record.path) {
				throw new Error('Mismatched signature path in flake report comment #' + record.id);
			}
			if (prior) {
				throw new Error('Duplicate flake report comments #' + prior.id + ' and #' + record.id);
			}
			records.set(record.signature, record);
		}
	}

	// A replay skips what already holds this trial before the limit applies.
	const pending = [];
	for (const [signature, candidate] of candidates) {
		const record = records.get(signature);
		const previous = record?.trials ?? [];
		if (previous.some((observation) => trialKey(observation) === trialKey(trial))) continue;
		pending.push({ ...candidate, signature, record, previous });
	}

	const changes = [];
	for (const { signature, path, needsHumanReview, record, previous } of selectUpdates(pending)) {
		if (previous.length === MAX_TRIALS) {
			throw new Error('Trial history limit reached for flake report comment #' + record.id);
		}
		const trials = [...previous, trial].sort(compareTrials);
		const body = renderReport(repository, path, signature, needsHumanReview, trials);
		if (Buffer.byteLength(body, 'utf8') > MAX_COMMENT_BYTES) {
			throw new Error('Flake report would exceed the comment size limit');
		}
		changes.push({ id: record?.id ?? 'new', body });
	}

	const updates = changes.map(({ id, body }, index) => {
		writeFileSync(join(directory, index + '.json'), JSON.stringify({ body }));
		return id + '\t' + index + '\n';
	});
	writeFileSync(join(directory, 'updates.tsv'), updates.join(''));
}

function runBounded([seconds, command, ...args]) {
	if (!/^(6|10)$/.test(seconds) || (command !== 'gh' && command !== 'node')) {
		throw new Error('Invalid bounded flake report process');
	}
	const executable = command === 'node' ? process.execPath : command;
	const result = spawnSync(executable, args, {
		cwd: process.cwd(),
		stdio: ['ignore', 'inherit', 'inherit'],
		timeout: Number(seconds) * 1000,
		killSignal: 'SIGKILL',
	});
	process.exitCode = result.status ?? 1;
}

try {
	const [mode, ...args] = process.argv.slice(2);
	const [path, repository, suggestionsFile, annotationsFile, pageCount, ...infraPatterns] = args;
	if (mode === 'page-size') {
		console.log(readCommentPage(path).length);
	} else if (mode === 'plan') {
		planReports(path, repository, suggestionsFile, annotationsFile, Number(pageCount), infraPatterns);
	} else if (mode === 'run-bounded') {
		runBounded(args);
	} else {
		throw new Error('Unknown flake report command');
	}
} catch (error) {
	// Native errors may include paths or input excerpts. Only print our diagnostics.
	console.error(error.code ? 'Could not prepare flake report files' : error.message);
	process.exitCode = 1;
}
