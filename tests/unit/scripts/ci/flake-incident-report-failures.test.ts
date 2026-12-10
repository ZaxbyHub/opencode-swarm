/** Inert runtime regressions for issue #3852 using a local persisted gh stub. */
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { bashCommand } from '../../../helpers/bash';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..', '..', '..');
const DETECTOR = path.join(
	REPO_ROOT,
	'scripts/ci/detect-and-quarantine-flakes.sh',
);
const WORKFLOW = path.join(REPO_ROOT, '.github/workflows/flake-detection.yml');
const REPO = 'fixture/opencode-swarm';
const ISSUE_NUMBER = '3852';
const CANDIDATE = 'tests/unit/tools/example-flaky.test.ts';
const FIRST_AT = '2026-12-07T10:00:00Z';
const LAST_AT = '2026-12-07T10:30:00Z';
const FIRST_URL = 'https://github.com/fixture/opencode-swarm/actions/runs/123';
const LAST_URL = 'https://github.com/fixture/opencode-swarm/actions/runs/124';
const DISTINCT_URL =
	'https://github.com/fixture/opencode-swarm/actions/runs/125';

setDefaultTimeout(30_000);

type Trial = { runId: string; attempt: string; at: string };

interface MockComment {
	id: number;
	body: string;
	user: { login: string; type: string };
	created_at: string;
	updated_at: string;
}

interface MockState {
	comments: MockComment[];
	calls: Array<{ method: string; route: string }>;
	pages?: Record<string, MockComment[]>;
}

interface Fixture {
	root: string;
	statePath: string;
	stubDir: string;
}

interface Delivery {
	runId: string;
	attempt?: string;
	at: string;
	url: string;
}

interface RunResult {
	stdout: string;
	cwd: string;
	state: MockState;
}

type WorkflowDocument = {
	concurrency?: unknown;
	jobs?: Record<
		string,
		{
			concurrency?: Record<string, unknown>;
			'timeout-minutes'?: number;
			steps?: { name?: string; env?: Record<string, string> }[];
		}
	>;
};

// This executable handles only the issue lookup, comment-page reads, POST, and
// PATCH routes. State is JSON on disk, so separate detector processes observe
// the same mock comments. Any unexpected request fails closed.
const GH_STUB = String.raw`#!/usr/bin/env bun
import * as fs from 'node:fs';

const args = process.argv.slice(2);
const statePath = process.env.STUB_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const methodIndex = args.indexOf('--method');
const inputIndex = args.indexOf('--input');
const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET';
const route = args[methodIndex >= 0 ? methodIndex + 2 : 1];
const inputPath = inputIndex >= 0 ? args[inputIndex + 1] : undefined;
const request = inputPath ? JSON.parse(fs.readFileSync(inputPath, 'utf8')) : undefined;
state.calls.push({ method, route });
const issueRoute = 'repos/fixture/opencode-swarm/issues/3852';
const commentsRoute = issueRoute + '/comments';

if (route === issueRoute) {
	fs.writeFileSync(statePath, JSON.stringify(state));
	if (process.env.STUB_FAIL_ISSUE === '1') process.exit(1);
	process.stdout.write('3852\thttps://api.github.com/repos/fixture/opencode-swarm');
} else if (route.startsWith(commentsRoute + '?per_page=100&page=')) {
	fs.writeFileSync(statePath, JSON.stringify(state));
	if (process.env.STUB_FAIL_LIST === '1') process.exit(1);
	const page = route.match(/[?&]page=(\d+)/)?.[1] ?? '1';
	const rows = state.pages?.[page] ?? state.comments.slice((Number(page) - 1) * 100, Number(page) * 100);
	process.stdout.write(JSON.stringify(rows));
} else if (route === commentsRoute && method === 'POST' && request) {
	if (process.env.STUB_FAIL_POST === '1') {
		fs.writeFileSync(statePath, JSON.stringify(state));
		process.exit(1);
	}
	const id = state.comments.reduce((max, comment) => Math.max(max, comment.id), 0) + 1;
	state.comments.push({
		id,
		body: request.body,
		user: { login: 'github-actions[bot]', type: 'Bot' },
		created_at: process.env.DETECTION_RUN_AT,
		updated_at: process.env.DETECTION_RUN_AT,
	});
	fs.writeFileSync(statePath, JSON.stringify(state));
} else if (route.startsWith('repos/fixture/opencode-swarm/issues/comments/') && method === 'PATCH' && request) {
	if (process.env.STUB_FAIL_PATCH === '1') {
		fs.writeFileSync(statePath, JSON.stringify(state));
		process.exit(1);
	}
	const id = Number(route.split('/').at(-1));
	const comment = state.comments.find((entry) => entry.id === id);
	if (!comment) process.exit(1);
	comment.body = request.body;
	comment.updated_at = process.env.DETECTION_RUN_AT;
	fs.writeFileSync(statePath, JSON.stringify(state));
} else {
	fs.writeFileSync(statePath, JSON.stringify(state));
	process.exit(1);
}
`;

let scratchRoot: string;

beforeAll(() => {
	scratchRoot = canonicalMkdtemp('flake-incident-report-3852-');
});

afterAll(() => {
	safeRmRecursive(scratchRoot);
});

function makeFixture(
	comments: MockComment[] = [],
	pages?: MockState['pages'],
): Fixture {
	const root = fs.mkdtempSync(path.join(scratchRoot, 'case-'));
	const stubDir = path.join(root, 'bin');
	fs.mkdirSync(stubDir);
	fs.writeFileSync(path.join(stubDir, 'gh'), GH_STUB, { mode: 0o755 });
	const statePath = path.join(root, 'state.json');
	fs.writeFileSync(
		statePath,
		JSON.stringify({ comments, calls: [], ...(pages ? { pages } : {}) }),
	);
	return { root, stubDir, statePath };
}

function readState(fixture: Fixture): MockState {
	return JSON.parse(fs.readFileSync(fixture.statePath, 'utf8')) as MockState;
}

function deliver(
	fixture: Fixture,
	delivery: Delivery,
	stubEnv: Record<string, string> = {},
	detail = 'assertion failed',
): RunResult {
	const cwd = fs.mkdtempSync(path.join(fixture.root, 'run-'));
	fs.writeFileSync(
		path.join(cwd, 'flake-annotations.txt'),
		'::error file=' + CANDIDATE + '::' + detail + '\n',
	);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	for (const key of [
		'FLAKE_TRACKING_ISSUE',
		'DETECTION_RUN_ID',
		'DETECTION_RUN_ATTEMPT',
		'DETECTION_RUN_AT',
		'DETECTION_RUN_URL',
		'GH_REPO',
		'GH_TOKEN',
		'FLAKE_ANNOTATIONS',
		'SUGGESTIONS_FILE',
		'STUB_STATE',
		'STUB_FAIL_ISSUE',
		'STUB_FAIL_LIST',
		'STUB_FAIL_POST',
		'STUB_FAIL_PATCH',
	]) {
		delete env[key];
	}
	const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
	const basePath = pathKey ? env[pathKey] : '';
	if (pathKey) delete env[pathKey];
	const result = Bun.spawnSync(bashCommand(DETECTOR), {
		cwd,
		stdin: 'ignore',
		timeout: 20_000,
		env: {
			...env,
			PATH: fixture.stubDir + path.delimiter + basePath,
			GH_REPO: REPO,
			FLAKE_TRACKING_ISSUE: ISSUE_NUMBER,
			DETECTION_RUN_ID: delivery.runId,
			DETECTION_RUN_ATTEMPT: delivery.attempt ?? '1',
			DETECTION_RUN_AT: delivery.at,
			DETECTION_RUN_URL: delivery.url,
			STUB_STATE: fixture.statePath,
			...stubEnv,
		},
	});
	expect(result.exitCode).toBe(0);
	return {
		stdout: result.stdout.toString(),
		cwd,
		state: readState(fixture),
	};
}

function signature(pathValue: string, detail = 'assertion failed'): string {
	return createHash('sha256')
		.update(pathValue + '\0' + 'error' + '\0' + detail)
		.digest('hex');
}

function marker(
	pathValue: string,
	signatureValue: string,
	trials: Trial[],
): string {
	const encoded = Buffer.from(
		JSON.stringify({
			path: pathValue,
			signature: signatureValue,
			trials: trials.map((trial) => [trial.runId, trial.attempt, trial.at]),
		}),
	).toString('base64url');
	return '<!-- swarm-flake-signature-v1 ' + encoded + ' -->';
}

function decodeMarker(body: string): {
	path: string;
	signature: string;
	trials: string[][];
} {
	const encoded = body.split('\n')[0].match(/v1 ([A-Za-z0-9_-]+)/)?.[1] ?? '';
	return JSON.parse(Buffer.from(encoded, 'base64url').toString()) as {
		path: string;
		signature: string;
		trials: string[][];
	};
}

function mockComment(id: number, body: string, bot = true): MockComment {
	return {
		id,
		body,
		user: bot
			? { login: 'github-actions[bot]', type: 'Bot' }
			: { login: 'github-actions[bot]', type: 'User' },
		created_at: FIRST_AT,
		updated_at: FIRST_AT,
	};
}

function suggestions(result: RunResult): string {
	return fs.readFileSync(
		path.join(result.cwd, 'flake-suggestions.txt'),
		'utf8',
	);
}

function mutations(state: MockState): Array<{ method: string; route: string }> {
	return state.calls.filter(
		(call) => call.method === 'POST' || call.method === 'PATCH',
	);
}

describe('flake incident report failures and bounded aggregation', () => {
	test('pins issue writes and run metadata to the triggering workflow run', () => {
		const workflow = load(
			fs.readFileSync(WORKFLOW, 'utf8'),
		) as WorkflowDocument;
		const detect = workflow.jobs?.detect;
		const runStep = detect?.steps?.find(
			(step) => step.name === 'Run flake detection',
		);

		expect(workflow.concurrency).toBeUndefined();
		expect(detect?.concurrency?.group).toBe('flake-detection-incident-writes');
		expect(detect?.concurrency?.queue).toBe('max');
		expect(detect?.concurrency?.['cancel-in-progress']).toBeUndefined();
		expect(detect?.['timeout-minutes']).toBe(10);
		expect(runStep?.env).toMatchObject({
			FLAKE_TRACKING_ISSUE:
				'$' +
				"{{ github.repository == 'ZaxbyHub/opencode-swarm' && '3852' || '' }}",
			DETECTION_RUN_ID: '$' + '{{ github.event.workflow_run.id }}',
			DETECTION_RUN_ATTEMPT:
				'$' + '{{ github.event.workflow_run.run_attempt }}',
			DETECTION_RUN_AT: '$' + '{{ github.event.workflow_run.run_started_at }}',
			DETECTION_RUN_URL: '$' + '{{ github.event.workflow_run.html_url }}',
		});
	});

	test('ignores a valid signature marker on a non-bot lookalike comment', () => {
		const fixture = makeFixture([
			mockComment(
				7,
				marker(CANDIDATE, signature(CANDIDATE), [
					{ runId: '7', attempt: '1', at: FIRST_AT },
				]),
				false,
			),
		]);
		const result = deliver(fixture, {
			runId: '123',
			at: LAST_AT,
			url: FIRST_URL,
		});
		expect(result.state.comments).toHaveLength(2);
		expect(result.state.comments[0].user.type).toBe('User');
		expect(result.state.comments[1].user.login).toBe('github-actions[bot]');
		expect(mutations(result.state).map((call) => call.method)).toEqual([
			'POST',
		]);
		expect(suggestions(result)).toContain(CANDIDATE);
	});

	test('fails closed on a malformed v1 marker from the authentic bot', () => {
		const fixture = makeFixture([
			mockComment(7, '<!-- swarm-flake-signature-v1 !!! -->'),
		]);
		const result = deliver(fixture, {
			runId: '123',
			at: LAST_AT,
			url: FIRST_URL,
		});
		expect(mutations(result.state)).toHaveLength(0);
		expect(result.stdout).toContain('::warning::');
		expect(suggestions(result)).toContain(CANDIDATE);
	});

	test.each([
		['issue lookup', { STUB_FAIL_ISSUE: '1' }],
		['comment-page lookup', { STUB_FAIL_LIST: '1' }],
		['POST', { STUB_FAIL_POST: '1' }],
	])('%s failure leaves the artifact and exits advisory-success', (name, failure) => {
		const fixture = makeFixture();
		const result = deliver(
			fixture,
			{ runId: '123', at: LAST_AT, url: FIRST_URL },
			failure,
		);
		expect(result.stdout).toContain('::warning::');
		expect(suggestions(result)).toContain(CANDIDATE);
		expect(result.state.comments).toHaveLength(0);
		expect(mutations(result.state).map((call) => call.method)).toEqual(
			name === 'POST' ? ['POST'] : [],
		);
	});

	test('PATCH failure keeps the previous comment unchanged and retains suggestions', () => {
		const fixture = makeFixture([
			mockComment(
				4,
				marker(CANDIDATE, signature(CANDIDATE), [
					{ runId: '122', attempt: '1', at: FIRST_AT },
				]),
			),
		]);
		const oldBody = readState(fixture).comments[0].body;
		const result = deliver(
			fixture,
			{ runId: '123', at: LAST_AT, url: FIRST_URL },
			{ STUB_FAIL_PATCH: '1' },
		);
		expect(result.stdout).toContain('::warning::');
		expect(suggestions(result)).toContain(CANDIDATE);
		expect(result.state.comments).toHaveLength(1);
		expect(result.state.comments[0].body).toBe(oldBody);
		expect(mutations(result.state).map((call) => call.method)).toEqual([
			'PATCH',
		]);
	});

	test('orders timestamps independently of delivery order and counts exact trials', () => {
		const fixture = makeFixture();
		deliver(fixture, { runId: '124', at: LAST_AT, url: LAST_URL });
		deliver(fixture, { runId: '123', at: FIRST_AT, url: FIRST_URL });
		const secondAttempt: Delivery = {
			runId: '123',
			attempt: '2',
			at: '2026-12-07T10:35:00Z',
			url: FIRST_URL,
		};
		deliver(fixture, secondAttempt);
		const replay = deliver(fixture, secondAttempt);
		const distinct = deliver(
			fixture,
			{ runId: '125', at: '2026-12-07T10:45:00Z', url: DISTINCT_URL },
			{},
			'assertion failed differently',
		);
		expect(replay.state.comments).toHaveLength(1);
		expect(distinct.state.comments).toHaveLength(2);
		const [comment] = replay.state.comments;
		expect(comment.body).toContain('First seen: ' + FIRST_AT);
		expect(comment.body).toContain('Last seen: 2026-12-07T10:35:00Z');
		expect(comment.body).toContain('Independent trials: 3');
		expect(comment.body).toContain('CI maintainers');
		expect(comment.body).toContain(FIRST_URL);
		expect(comment.body).toContain(LAST_URL);
		expect(comment.body).toContain('Run 123, attempt 2');
		const record = decodeMarker(comment.body);
		expect(record.path).toBe(CANDIDATE);
		expect(record.signature).toBe(signature(CANDIDATE));
		expect(record.trials).toHaveLength(3);
		expect(record.trials).toContainEqual(['123', '1', FIRST_AT]);
		expect(record.trials).toContainEqual(['124', '1', LAST_AT]);
		expect(record.trials).toContainEqual(['123', '2', '2026-12-07T10:35:00Z']);
		const distinctRecord = decodeMarker(distinct.state.comments[1].body);
		expect(distinctRecord.path).toBe(CANDIDATE);
		expect(distinctRecord.signature).toBe(
			signature(CANDIDATE, 'assertion failed differently'),
		);
		expect(distinct.state.comments[1].body).toContain(DISTINCT_URL);
	});

	test('refuses mutation after the twelfth full comment page', () => {
		const pages: Record<string, MockComment[]> = {};
		for (let page = 1; page <= 12; page += 1) {
			pages[String(page)] = Array.from({ length: 100 }, (_, index) =>
				mockComment((page - 1) * 100 + index + 1, 'unmanaged comment'),
			);
		}
		const fixture = makeFixture([], pages);
		const result = deliver(fixture, {
			runId: '123',
			at: LAST_AT,
			url: FIRST_URL,
		});
		expect(result.stdout).toContain('::warning::');
		expect(suggestions(result)).toContain(CANDIDATE);
		expect(
			result.state.calls.filter((call) => call.route.includes('/comments?')),
		).toHaveLength(12);
		expect(mutations(result.state)).toHaveLength(0);
	});

	test('refuses the 1001st independent trial without patching the report', () => {
		const trials: Trial[] = Array.from({ length: 1000 }, (_, index) => ({
			runId: String(index + 1),
			attempt: '1',
			at: '2026-12-07T10:00:00Z',
		}));
		const fixture = makeFixture([
			mockComment(9, marker(CANDIDATE, signature(CANDIDATE), trials)),
		]);
		const result = deliver(fixture, {
			runId: '1001',
			at: LAST_AT,
			url: 'https://github.com/fixture/opencode-swarm/actions/runs/1001',
		});
		expect(result.stdout).toContain('::warning::');
		expect(suggestions(result)).toContain(CANDIDATE);
		expect(mutations(result.state)).toHaveLength(0);
		expect(result.state.comments[0].body).toBe(
			marker(CANDIDATE, signature(CANDIDATE), trials),
		);
	});
});
