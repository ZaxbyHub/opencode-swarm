import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const CHECK = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const roots: string[] = [];
const unreadableArtifacts: string[] = [];

afterEach(() => {
	for (const file of unreadableArtifacts.splice(0)) {
		if (process.platform === 'win32') {
			Bun.spawnSync({
				cmd: ['icacls', file, '/remove:d', process.env.USERNAME ?? ''],
				cwd: path.dirname(file),
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 50_000,
			});
		} else if (fs.existsSync(file)) {
			fs.chmodSync(file, 0o644);
		}
	}
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 50_000,
	});
	if (result.exitCode !== 0) {
		throw new Error(
			result.exitedDueToTimeout
				? `git ${args[0]} was killed at the 50 s fixture limit (host load, not a Git error)`
				: `git ${args[0]} exited ${result.exitCode}: ${result.stderr.toString()}`,
		);
	}
	return result.stdout.toString().trim();
}

function makeTrace(
	protocol: '3.1.0' | '3.0.0' = '3.1.0',
	classification: 'VALID' | 'ALREADY_FIXED' = 'VALID',
) {
	const repo = canonicalMkdtemp('dispatch-later-gates-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const trace = path.join(repo, '.agents/issue-traces/issue-1');
	fs.mkdirSync(path.join(trace, 'repro'), { recursive: true });
	fs.appendFileSync(
		path.join(repo, '.git/info/exclude'),
		'\n.agents/issue-traces/\n',
	);
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	const state = [
		'# Trace State: issue-1',
		`protocol: ${protocol}`,
		'phase: 4.5',
		'tier: S',
		`classification: ${classification}`,
		'base-ref: main',
		`base-sha: ${head}`,
		'freshness: synced',
		`phase0-tree-id: ${tree}`,
		`checkpoint-tree-id: ${tree}`,
		'handshake: MATCH',
		'tools: none',
		'merge: AWAITING_USER_APPROVAL',
		'next-action: test',
		'',
		'## Gates',
		'| gate | verdict | reviewed-commit | tree-id | artifact |',
		'|---|---|---|---|---|',
		`| plan-critic | APPROVE | ${head} | ${tree} | 06-critic-review.md |`,
		`| implementation-review | APPROVE | ${head} | ${tree} | 08b-implementation-review.md |`,
		`| final-critic | APPROVE | ${head} | ${tree} | 09-final-critic.md |`,
		'',
	].join('\n');
	fs.writeFileSync(path.join(trace, 'state.md'), state);
	fs.writeFileSync(
		path.join(trace, '01-issue-summary.md'),
		'## Acceptance Criteria\n- [ ] AC1: works\n',
	);
	fs.writeFileSync(
		path.join(trace, '05-fix-plan.md'),
		'## Candidate Fixes\nx\n## Selected Fix\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n',
	);
	fs.writeFileSync(path.join(trace, '07-approved-plan.md'), 'approved\n');
	return { repo, trace, head, tree };
}

const record = (type: string, id: string) =>
	`dispatch: subagent_type=${type} invocation=${id}`;

function artifact(
	fixture: ReturnType<typeof makeTrace>,
	file: '08b-implementation-review.md' | '09-final-critic.md',
	type: string,
	id: string,
	disclosure?: string,
) {
	const body =
		file === '08b-implementation-review.md'
			? '## Independently re-run\nchecks\n## Check integrity\nchecks\n## Deferred / Scoped-Out / Unwired\nnone\n'
			: '## Review Freshness\ncurrent\n## Deferred / Scoped-Out / Unwired\nnone\n## Acceptance criteria evidence\nAC1 verified\n';
	const disclosed =
		disclosure === undefined
			? ''
			: `## Delegation failure\n\n\`\`\`text\n${disclosure}\n\`\`\`\n`;
	return `## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${record(type, id)}\n## Verdict\nAPPROVE\n${body}${disclosed}`;
}

function writePair(
	fixture: ReturnType<typeof makeTrace>,
	options: {
		reviewerType?: string;
		reviewerId?: string;
		reviewerDisclosure?: string;
		criticType?: string;
		criticId?: string;
		criticDisclosure?: string;
	} = {},
) {
	fs.writeFileSync(
		path.join(fixture.trace, '08b-implementation-review.md'),
		artifact(
			fixture,
			'08b-implementation-review.md',
			options.reviewerType ?? 'swarm-reviewer',
			options.reviewerId ?? 'review-invocation',
			options.reviewerDisclosure,
		),
	);
	fs.writeFileSync(
		path.join(fixture.trace, '09-final-critic.md'),
		artifact(
			fixture,
			'09-final-critic.md',
			options.criticType ?? 'swarm-critic',
			options.criticId ?? 'critic-invocation',
			options.criticDisclosure,
		),
	);
}

function run(repo: string, ...args: string[]) {
	const result = Bun.spawnSync({
		cmd: bashCommand(CHECK, ...args),
		cwd: repo,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	return {
		code: result.exitCode,
		out: result.stdout.toString(),
		err: result.stderr.toString(),
	};
}

function phase(fixture: ReturnType<typeof makeTrace>, id: '4.5' | '4.6') {
	return run(fixture.repo, 'phase', id, '--slug', 'issue-1');
}
function releaseReview(fixture: ReturnType<typeof makeTrace>) {
	return run(fixture.repo, 'release-review', '--slug', 'issue-1');
}
function expectDispatchRejected(result: ReturnType<typeof run>, gate: string) {
	expect(result.code).toBe(1);
	expect(result.out).toMatch(
		new RegExp(`(?:FAIL artifact-dispatch-${gate}|FAIL dispatch-distinct)`),
	);
}
function accepted(result: ReturnType<typeof run>, rule: string) {
	expect(result.code, result.out).toBe(0);
	expect(result.out).toContain(rule);
}
function mutateReviewer(
	fixture: ReturnType<typeof makeTrace>,
	change: (body: string) => string,
) {
	const file = path.join(fixture.trace, '08b-implementation-review.md');
	fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}
function discloseReviewer(fixture: ReturnType<typeof makeTrace>) {
	mutateReviewer(
		fixture,
		(body) =>
			`${body}## Delegation failure\n\n\`\`\`text\nFallback dispatch failed.\n\`\`\`\n`,
	);
}

// These tests intentionally start with a mapped 08b that passes phase 4.5,
// then mutate that same artifact before each later-gate assertion.
function mappedReviewPassed45() {
	const fixture = makeTrace();
	writePair(fixture);
	const initial = phase(fixture, '4.5');
	accepted(initial, 'OK artifact-dispatch-implementation-review');
	return fixture;
}

describe('release-review dispatch validation and compatibility', () => {
	test('valid non-empty disclosed fallback pair is accepted by release-review without PR body', () => {
		const fixture = makeTrace();
		writePair(fixture, {
			reviewerType: 'general-purpose',
			reviewerId: 'review-fallback',
			reviewerDisclosure: 'Reviewer dispatch failed.',
			criticType: 'general-purpose',
			criticId: 'critic-fallback',
			criticDisclosure: 'Critic dispatch failed.',
		});
		const result = releaseReview(fixture);
		accepted(result, 'OK dispatch-distinct');
		expect(result.out).toContain('WARN dispatch-same-type-fallback');
	}, 120_000);
});

describe('dispatch invocation distinctness and fallback warnings', () => {
	test('rejects reused invocation id in release-review without PR body', () => {
		const fixture = makeTrace();
		writePair(fixture, { criticId: 'review-invocation' });
		const result = releaseReview(fixture);
		expectDispatchRejected(result, 'final-critic');
		expect(result.out).toContain('dispatch-distinct');
	}, 120_000);

	test('post-4.5 removed 08b record with a valid disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(`${record('swarm-reviewer', 'review-invocation')}\n`, ''),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('refuses a junctioned 09 artifact outside the trace root', () => {
		const fixture = makeTrace();
		writePair(fixture);
		const outside = canonicalMkdtemp('dispatch-final-outside-');
		roots.push(outside);
		const junction = path.join(fixture.trace, '09-final-critic.md');
		fs.rmSync(junction);
		fs.symlinkSync(outside, junction, 'junction');
		const result = releaseReview(fixture);
		expect(result.code).toBe(2);
		expect(result.err).toContain('refusing symlinked trace component');
	}, 120_000);

	test('3.0.0 passes phases 0, 3, 4.5 and 4.6 with dispatch warnings', () => {
		const fixture = makeTrace('3.0.0');
		writePair(fixture, {
			reviewerType: 'general-purpose',
			criticType: 'general-purpose',
		});
		fs.writeFileSync(
			path.join(fixture.trace, '06-critic-review.md'),
			`## Candidate Fixes\nx\n## Selected Fix\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${record('swarm-plan-critic', 'plan-invocation')}\n## Round 1\nreview\n## Verdict\nAPPROVE\n## Check replay\nchecks replayed\n`,
		);
		for (const gate of ['0', '3', '4.5', '4.6'] as const) {
			const result = run(fixture.repo, 'phase', gate, '--slug', 'issue-1');
			expect(result.code, `${gate}: ${result.out}`).toBe(0);
			if (gate !== '0') {
				expect(result.out).toContain(
					'WARN dispatch-record: not enforced (protocol 3.0.0)',
				);
			}
		}
	}, 120_000);

	test('post-4.5 substituted 08b type without disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				'subagent_type=swarm-reviewer',
				'subagent_type=general-purpose',
			),
		);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('valid mapped pair is accepted by release-review without PR body', () => {
		const fixture = makeTrace();
		writePair(fixture);
		accepted(releaseReview(fixture), 'OK dispatch-distinct');
	}, 120_000);

	test('ALREADY_FIXED release-review keeps its no-body base subset', () => {
		const fixture = makeTrace('3.1.0', 'ALREADY_FIXED');
		const result = releaseReview(fixture);
		expect(result.code, result.out).toBe(0);
		expect(result.out).not.toContain('artifact-dispatch');
		expect(result.out).not.toContain('dispatch-distinct');
	}, 120_000);

	test('post-4.5 empty disclosed fallback alone fails release-review without PR body', () => {
		const fixture = makeTrace();
		writePair(fixture, {
			reviewerType: 'general-purpose',
			reviewerDisclosure: 'Fallback dispatch failed.',
		});
		const initial = phase(fixture, '4.5');
		accepted(initial, 'OK artifact-dispatch-implementation-review');
		mutateReviewer(fixture, (body) =>
			body.replace('Fallback dispatch failed.', '   '),
		);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('post-4.5 malformed 08b record with disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				record('swarm-reviewer', 'review-invocation'),
				`${record('swarm-reviewer', 'review-invocation')} trailing`,
			),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);
});
