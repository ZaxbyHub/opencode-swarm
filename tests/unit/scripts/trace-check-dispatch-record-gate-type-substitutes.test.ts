import { afterEach, describe, expect, test } from 'bun:test';
import {
	bashCommand,
	cleanupFixtures,
	expectDispatchFailure,
	FALLBACK_TYPE,
	fs,
	HOST_TYPES,
	INIT,
	makeTrace,
	path,
	run,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('trace-check gate-type disclosed substitutes', () => {
	test('a non-mapped type with a disclosure passes', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'disclosed', {
			disclosure: 'Dispatch failed.',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('a non-mapped type without a disclosure fails', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'undisclosed');
		const result = runPhase(fixture.repo, '3');
		expectDispatchFailure(result, 'plan-critic');
		expect(result.out).toContain('has no non-empty fenced Delegation failure');
	}, 120_000);
});

describe('trace-init gate-types template', () => {
	test('seeds a commented template that phase 0 treats as absent until filled in', () => {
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
		const template =
			'<!-- gate-types: plan-critic=<type> implementation-review=<type> final-critic=<type> -->';
		const state = fs.readFileSync(statePath, 'utf8');
		expect(state.split('\n')).toContain(template);
		const seeded = run(fixture.repo, 'phase', '0', '--slug', 'new-trace');
		expect(seeded.out).not.toContain('state-gate-types');
		fs.writeFileSync(statePath, state.replace(template, HOST_TYPES));
		const filled = run(fixture.repo, 'phase', '0', '--slug', 'new-trace');
		expect(filled.out).toContain('OK state-gate-types');
	}, 120_000);
});
