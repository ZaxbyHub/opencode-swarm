/**
 * Inert integration regression for issue #3852 AC2.
 * Runs the real flake detector against a local fake gh executable that keeps
 * fixture comments on disk. It never calls GitHub or the real gh CLI.
 */
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../helpers/bash';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..');
const DETECTOR = path.join(
	REPO_ROOT,
	'scripts',
	'ci',
	'detect-and-quarantine-flakes.sh',
);
const REPO = 'fixture/opencode-swarm';
const ISSUE_NUMBER = '3852';
const CANDIDATE = 'tests/unit/tools/example-flaky.test.ts';
const FIRST_RUN_AT = '2026-12-07T10:00:00Z';
const LAST_RUN_AT = '2026-12-07T10:30:00Z';
const FIRST_RUN_URL =
	'https://github.com/fixture/opencode-swarm/actions/runs/123';
const LAST_RUN_URL =
	'https://github.com/fixture/opencode-swarm/actions/runs/124';

setDefaultTimeout(30_000);

// The fake gh implements only the API surface needed by this contract. Its
// JSON state survives separate detector processes so the second delivery
// observes the first bot comment and can update it.
const GH_STUB = String.raw`#!/usr/bin/env bun
import * as fs from 'node:fs';

const args = process.argv.slice(2);
const statePath = process.env.STUB_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const methodIndex = args.indexOf('--method');
const inputIndex = args.indexOf('--input');
const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET';
const route = args[methodIndex >= 0 ? methodIndex + 2 : 1];
const bodyFileIndex = args.indexOf('--body-file');
const inputPath = inputIndex >= 0 ? args[inputIndex + 1] : undefined;
const requestBody = inputPath ? JSON.parse(fs.readFileSync(inputPath, 'utf8')) : undefined;
state.calls.push({ method, route });
const commentRoute = 'repos/fixture/opencode-swarm/issues/3852/comments';

if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '3852' && bodyFileIndex >= 0) {
	state.comments.push({ id: state.comments.length + 1, body: fs.readFileSync(args[bodyFileIndex + 1], 'utf8') });
	fs.writeFileSync(statePath, JSON.stringify(state));
} else if (route === 'repos/fixture/opencode-swarm/issues/3852') {
	fs.writeFileSync(statePath, JSON.stringify(state));
	process.stdout.write('3852\thttps://api.github.com/repos/fixture/opencode-swarm');
} else if (route === commentRoute + '?per_page=100&page=1') {
	fs.writeFileSync(statePath, JSON.stringify(state));
	process.stdout.write(JSON.stringify(state.comments));
} else if (route === commentRoute && method === 'POST' && requestBody) {
	const id = state.comments.reduce((max, comment) => Math.max(max, comment.id), 0) + 1;
	state.comments.push({
		id,
		body: requestBody.body,
		user: { login: 'github-actions[bot]', type: 'Bot' },
		created_at: process.env.DETECTION_RUN_AT,
		updated_at: process.env.DETECTION_RUN_AT,
	});
	fs.writeFileSync(statePath, JSON.stringify(state));
} else if (route.startsWith('repos/fixture/opencode-swarm/issues/comments/') && method === 'PATCH' && requestBody) {
	const id = Number(route.split('/').at(-1));
	const comment = state.comments.find((entry) => entry.id === id);
	if (!comment) process.exit(1);
	comment.body = requestBody.body;
	comment.updated_at = process.env.DETECTION_RUN_AT;
	fs.writeFileSync(statePath, JSON.stringify(state));
} else {
	fs.writeFileSync(statePath, JSON.stringify(state));
	process.exit(1);
}
`;

let tmpRoot: string;
let stubDir: string;
let statePath: string;

beforeAll(() => {
	tmpRoot = canonicalMkdtemp('flake-report-3852-');
	stubDir = path.join(tmpRoot, 'bin');
	fs.mkdirSync(stubDir);
	fs.writeFileSync(path.join(stubDir, 'gh'), GH_STUB, { mode: 0o755 });
	statePath = path.join(tmpRoot, 'issue-state.json');
	fs.writeFileSync(statePath, JSON.stringify({ comments: [], calls: [] }));
});

afterAll(() => {
	safeRmRecursive(tmpRoot);
});

function deliver(runId: string, runAt: string, runUrl: string) {
	const cwd = fs.mkdtempSync(path.join(tmpRoot, `run-${runId}-`));
	fs.writeFileSync(
		path.join(cwd, 'flake-annotations.txt'),
		`::error file=${CANDIDATE}::assertion failed\n`,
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
			PATH: `${stubDir}${path.delimiter}${basePath}`,
			GH_REPO: REPO,
			FLAKE_TRACKING_ISSUE: ISSUE_NUMBER,
			DETECTION_RUN_ID: runId,
			DETECTION_RUN_ATTEMPT: '1',
			DETECTION_RUN_AT: runAt,
			DETECTION_RUN_URL: runUrl,
			STUB_STATE: statePath,
		},
	});
	const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
		comments: Array<{
			id: number;
			body: string;
			user: { login: string; type: string };
		}>;
		calls: Array<{ method: string; route: string }>;
	};
	return {
		status: result.exitCode,
		stdout: result.stdout.toString(),
		cwd,
		state,
	};
}

describe('flake-detection issue #3852 report deduplication', () => {
	test('reuses one bot comment per signature and preserves independent-run evidence', () => {
		const first = deliver('123', FIRST_RUN_AT, FIRST_RUN_URL);
		expect(first.status).toBe(0);
		expect(first.state.comments).toHaveLength(1);

		const replay = deliver('123', FIRST_RUN_AT, FIRST_RUN_URL);
		expect(replay.status).toBe(0);
		expect(replay.state.comments).toHaveLength(1);

		const second = deliver('124', LAST_RUN_AT, LAST_RUN_URL);
		expect(second.status).toBe(0);
		expect(second.state.comments).toHaveLength(1);

		const [comment] = second.state.comments;
		expect(comment.user.type).toBe('Bot');
		expect(comment.user.login).toBe('github-actions[bot]');
		expect(comment.body).toContain(CANDIDATE);
		expect(comment.body).toContain('CI maintainers');
		expect(comment.body).toContain(FIRST_RUN_AT);
		expect(comment.body).toContain(LAST_RUN_AT);
		expect(comment.body).toContain('Independent trials: 2');
		expect(comment.body).toContain(FIRST_RUN_URL);
		expect(comment.body).toContain(LAST_RUN_URL);
		expect(
			second.state.calls.filter(
				(call) =>
					call.method === 'POST' &&
					call.route === 'repos/fixture/opencode-swarm/issues/3852/comments',
			),
		).toHaveLength(1);
		expect(
			second.state.calls.filter(
				(call) =>
					call.method === 'PATCH' &&
					call.route ===
						`repos/fixture/opencode-swarm/issues/comments/${comment.id}`,
			),
		).toHaveLength(1);
		expect(
			fs.readFileSync(path.join(second.cwd, 'flake-suggestions.txt'), 'utf8'),
		).toContain(CANDIDATE);
	});
});
