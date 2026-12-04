import { afterEach, describe, expect, test } from 'bun:test';
import {
	bashCommand,
	cleanupFixtures,
	dispatch,
	fs,
	git,
	INIT,
	makeTrace,
	path,
	REBIND_IDENTITIES,
	run,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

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
