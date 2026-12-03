import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const CHECK = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const INIT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-init.sh',
);
const REBIND_IDENTITIES = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/rebind-identities.sh',
);
const roots: string[] = [];

afterEach(() => {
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
	protocol: '3.1.0' | '3.0.0' | 'unsupported' | 'missing' = '3.1.0',
) {
	const repo = canonicalMkdtemp('dispatch-record-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	fs.mkdirSync(path.join(repo, '.agents/issue-traces/issue-1/repro'), {
		recursive: true,
	});
	fs.appendFileSync(
		path.join(repo, '.git/info/exclude'),
		'\n.agents/issue-traces/\n',
	);
	const trace = path.join(repo, '.agents/issue-traces/issue-1');
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	const lines = [
		'# Trace State: issue-1',
		...(protocol === 'missing'
			? []
			: [`protocol: ${protocol === 'unsupported' ? '9.9.9' : protocol}`]),
		'phase: 2.5',
		'tier: S',
		'classification: VALID',
		'base-ref: main',
		`base-sha: ${head}`,
		'freshness: synced',
		...(protocol === 'missing'
			? []
			: [
					`phase0-tree-id: ${tree}`,
					`checkpoint-tree-id: ${tree}`,
					'handshake: MATCH',
				]),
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
	];
	fs.writeFileSync(path.join(trace, 'state.md'), lines.join('\n'));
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

const dispatch = (type: string, invocation: string) =>
	`dispatch: subagent_type=${type} invocation=${invocation}`;

function bindIdentities(fixture: ReturnType<typeof makeTrace>, body: string) {
	return body
		.replaceAll('a'.repeat(40), fixture.head)
		.replaceAll('b'.repeat(40), fixture.tree);
}

function planArtifact(
	fixture: ReturnType<typeof makeTrace>,
	type: string,
	invocation: string,
	options: {
		disclosure?: string;
		record?: 'normal' | 'missing' | 'outside' | 'fenced';
		crlf?: boolean;
		noFinalNewline?: boolean;
	} = {},
) {
	let body = `## Reviewed SHA / diff hash\nreviewed-commit: ${'a'.repeat(40)}\ntree-id: ${'b'.repeat(40)}\n`;
	if (
		options.record !== 'missing' &&
		options.record !== 'outside' &&
		options.record !== 'fenced'
	) {
		body += `${dispatch(type, invocation)}\n`;
	}
	if (options.record === 'fenced') {
		body += `\n\`\`\`text\n${dispatch(type, invocation)}\n\`\`\`\n`;
	}
	body +=
		'## Round 1\nFirst review\n## Verdict\nAPPROVE\n## Check replay\nchecks replayed\n';
	if (options.disclosure !== undefined) {
		body += `## Delegation failure\n\n\`\`\`text\n${options.disclosure}\n\`\`\`\n`;
	}
	if (options.record === 'outside') body += `${dispatch(type, invocation)}\n`;
	if (options.crlf) body = body.replace(/\n/g, '\r\n');
	if (options.noFinalNewline) body = body.replace(/\n$/, '');
	return bindIdentities(fixture, body);
}

function writePlan(
	fixture: ReturnType<typeof makeTrace>,
	type: string,
	invocation: string,
	options: Parameters<typeof planArtifact>[3] = {},
) {
	fs.writeFileSync(
		path.join(fixture.trace, '06-critic-review.md'),
		planArtifact(fixture, type, invocation, options),
	);
}
function mutatePlan(
	fixture: ReturnType<typeof makeTrace>,
	before: string,
	after: string,
) {
	const file = path.join(fixture.trace, '06-critic-review.md');
	fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(before, after));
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

function runPhase(repo: string, phase: string) {
	return run(repo, 'phase', phase, '--slug', 'issue-1');
}

function expectDispatchFailure(result: ReturnType<typeof run>, gate: string) {
	expect(result.code).toBe(1);
	expect(result.out).toContain(`FAIL artifact-dispatch-${gate}`);
}

describe('trace-check dispatch record parser and phase 3', () => {
	test('accepts the mapped plan-critic type and a valid invocation id', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'agent_3-uuid');
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('rejects a substituted type without a delegation disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'agent_1');
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('accepts a substituted type with non-empty fenced disclosure content', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'agent_2', {
			disclosure: 'The requested agent was unavailable.',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('rejects a missing record even when disclosure is present', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'unused', {
			record: 'missing',
			disclosure: 'The requested agent was unavailable.',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a record misplaced outside Reviewed even when disclosure is present', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'misplaced', {
			record: 'outside',
			disclosure: 'The requested agent was unavailable.',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects an empty type with no disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'empty-type');
		const file = path.join(fixture.trace, '06-critic-review.md');
		mutatePlan(
			fixture,
			dispatch('swarm-plan-critic', 'empty-type'),
			'dispatch: subagent_type= invocation=empty-type',
		);

		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects an empty invocation id even with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'empty-id', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace('invocation=empty-id', 'invocation='),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects malformed trailing record fields with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'malformed', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		mutatePlan(
			fixture,
			dispatch('general-purpose', 'malformed'),
			`${dispatch('general-purpose', 'malformed')} extra`,
		);

		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a duplicate record with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'duplicate', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					`${dispatch('swarm-plan-critic', 'duplicate')}\n## Check replay`,
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a dispatch line elsewhere in the artifact alongside a valid record', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'valid');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					`${dispatch('example', 'second')}\n## Check replay`,
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('does not parse a real record placed inside a fenced block', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'fenced', { record: 'fenced' });
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('ignores a fenced example record rather than counting it as a duplicate', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'actual');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					'```text\ndispatch: subagent_type=example invocation=not-a-record\n```\n## Check replay',
				),
		);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('does not treat a fenced fake disclosure heading as disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'fake-heading');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					'```markdown\n## Delegation failure\n```\n## Check replay',
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('an empty fenced disclosure is not evidence for a fallback type', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'empty-disclosure', {
			disclosure: ' \t ',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('accepts CRLF on a dispatch record', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'crlf-record', { crlf: true });
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('accepts a dispatch record on the final line without a newline', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'no-final-newline', {
			noFinalNewline: true,
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		const content = fs.readFileSync(file, 'utf8').replace(/\n$/, '');
		fs.writeFileSync(file, content);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);
});

describe('trace-check protocol lifecycle', () => {
	test('real trace-init seeds 3.1.0 and phase 0 accepts the initialized trace', () => {
		const fixture = makeTrace();
		fs.rmSync(fixture.trace, { recursive: true, force: true });
		const init = Bun.spawnSync({
			cmd: bashCommand(INIT, 'new-trace'),
			cwd: fixture.repo,
			env: process.env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30_000,
		});
		expect(init.exitCode, init.stderr.toString()).toBe(0);
		const statePath = path.join(
			fixture.repo,
			'.agents/issue-traces/new-trace/state.md',
		);
		const state = fs
			.readFileSync(statePath, 'utf8')
			.replace('tier: unset', 'tier: S')
			.replace('classification: unset', 'classification: VALID')
			.replace('freshness: unset', 'freshness: synced')
			.replace('handshake: unset', 'handshake: MATCH');
		fs.writeFileSync(statePath, state);
		const result = run(fixture.repo, 'phase', '0', '--slug', 'new-trace');
		expect(state).toContain('protocol: 3.1.0');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK protocol');
	}, 120_000);

	test('unsupported protocol versions are rejected', () => {
		const fixture = makeTrace('unsupported');
		const result = runPhase(fixture.repo, '3');
		expect(result.code).toBe(1);
		expect(result.out).toContain('FAIL state-protocol: unsupported 9.9.9');
	}, 120_000);

	test('no-protocol legacy phase 3 continues to downgrade its missing-artifact diagnostics', () => {
		const fixture = makeTrace('missing');
		const result = runPhase(fixture.repo, '0');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain(
			'WARN protocol: legacy trace (protocol missing)',
		);
		expect(result.out).toContain('WARN protocol');
	}, 120_000);

	test('rebind-identities.sh changes only identities and preserves dispatch before phase 3', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'rebind_agent-uuid');
		const artifactPath = path.join(fixture.trace, '06-critic-review.md');

		const before = fs.readFileSync(artifactPath, 'utf8');
		const recordLine = dispatch('swarm-plan-critic', 'rebind_agent-uuid');
		expect(
			before.split(/\r?\n/).filter((line) => line === recordLine),
		).toHaveLength(1);

		fs.writeFileSync(
			path.join(fixture.trace, '10-pr-body.md'),
			`PR head: ${fixture.head}\n`,
		);

		fs.writeFileSync(
			path.join(fixture.trace, '08b-implementation-review.md'),
			`## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${dispatch('swarm-reviewer', 'review_invocation')}\n## Verdict\nAPPROVE\n## Independently re-run\nchecks\n## Check integrity\nchecks\n## Deferred / Scoped-Out / Unwired\nnone\n`,
		);
		fs.writeFileSync(
			path.join(fixture.trace, '09-final-critic.md'),
			`## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${dispatch('swarm-critic', 'critic_invocation')}\n## Verdict\nAPPROVE\n## Review Freshness\ncurrent\n## Deferred / Scoped-Out / Unwired\nnone\n## Acceptance criteria evidence\nAC1 verified\n`,
		);

		git(fixture.repo, 'commit', '--allow-empty', '-q', '-m', 'implementation');
		const nextHead = git(fixture.repo, 'rev-parse', 'HEAD');
		const nextTree = git(fixture.repo, 'rev-parse', 'HEAD^{tree}');
		expect(nextTree).toBe(fixture.tree);
		const rebound = Bun.spawnSync({
			cmd: bashCommand(
				REBIND_IDENTITIES,
				'--slug',
				'issue-1',
				'--reason',
				'post-implementation drift',
			),
			cwd: fixture.repo,
			env: process.env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 30_000,
		});
		expect(rebound.exitCode, rebound.stderr.toString()).toBe(0);

		const after = fs.readFileSync(artifactPath, 'utf8');
		const reviewed = (text: string) => text.split('## Round 1')[0];

		const beforeLines = reviewed(before).split(/\r?\n/);
		const afterLines = reviewed(after).split(/\r?\n/);
		expect(afterLines.filter((line) => line === recordLine)).toEqual([
			recordLine,
		]);
		expect(afterLines.find((line) => line.startsWith('dispatch:'))).toBe(
			recordLine,
		);

		expect(
			beforeLines.filter((line, index) => line !== afterLines[index]),
		).toEqual([`reviewed-commit: ${fixture.head}`]);

		expect(after).toContain(`reviewed-commit: ${nextHead}`);
		expect(after).toContain(`tree-id: ${nextTree}`);
		const phase3 = runPhase(fixture.repo, '3');
		expect(phase3.code, phase3.out).toBe(0);
		expect(phase3.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);
});
