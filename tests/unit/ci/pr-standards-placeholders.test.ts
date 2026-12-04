import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load as parse } from 'js-yaml';
import { bashCommand } from '../../helpers/bash';

const root = resolve(import.meta.dir, '../../..');
const workflow = parse(
	readFileSync(resolve(root, '.github/workflows/pr-standards.yml'), 'utf8'),
) as {
	jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
};
const pullRequest = 'Validate PR body contract';
const dispatch = 'Validate dispatched PR contract';
const completeAudit = '- 1 (plugin init): not touched - CI validation only.';
const completePlan = '- [x] Ran the focused workflow tests.';

function bodyWith(audit = completeAudit, testPlan = completePlan): string {
	return [
		'Closes #4031',
		'',
		'## Summary',
		'Validate the PR body.',
		'',
		'## Invariant audit',
		audit,
		'',
		'## Test plan',
		testPlan,
	].join('\n');
}

function runStep(name: string, body: string, author = 'contributor') {
	const run = workflow.jobs['pr-standards']?.steps.find(
		(step) => step.name === name,
	)?.run;
	if (typeof run !== 'string') throw new Error(`Missing step: ${name}`);
	let script = run;
	if (name === dispatch) {
		const end = run.indexOf('# Path classification is owned');
		if (end < 0) throw new Error('Dispatched body validation boundary moved');
		script = 'gh() { printf "%s\\n" "$PR_JSON"; }\n' + run.slice(0, end);
	}
	const head = 'deadbeefcafe';
	const proc = Bun.spawnSync({
		cmd: bashCommand('-c', script),
		cwd: root,
		env: {
			...process.env,
			PR_BODY: body,
			PR_AUTHOR: author,
			GITHUB_REPOSITORY: 'example/example',
			GITHUB_SHA: head,
			PR_NUMBER: '4031',
			PR_JSON: JSON.stringify({
				state: 'open',
				title: 'ci: check PR body',
				body,
				base: { ref: 'main' },
				head: { sha: head },
			}),
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	return {
		exit: proc.exitCode,
		output: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

for (const step of [pullRequest, dispatch]) {
	describe(step, () => {
		test('rejects an audit placeholder', () => {
			for (const audit of [
				'- 1: touched / not touched - <evidence>',
				'- 1: not touched - <evidence>',
			]) {
				const result = runStep(step, bodyWith(audit).replaceAll('\n', '\r\n'));
				expect(result.stderr).toBe('');
				expect(result.exit).toBe(1);
				expect(result.output).toContain(
					'Invariant audit contains an unfilled placeholder',
				);
			}
		});

		test('rejects an empty test plan', () => {
			const result = runStep(
				step,
				bodyWith(completeAudit, '- [ ]\n\n## Notes\n- Different section'),
			);
			expect(result.stderr).toBe('');
			expect(result.exit).toBe(1);
			expect(result.output).toContain(
				'Test plan must include at least one non-empty validation item',
			);
		});

		test('filled body passes', () => {
			const result = runStep(step, bodyWith());
			expect(result.stderr).toBe('');
			expect(result.exit).toBe(0);
		});
	});
}

test('automatic bot author bypasses the body contract', () => {
	const result = runStep(pullRequest, '', 'release-please[bot]');
	expect(result.exit).toBe(0);
	expect(result.output).toContain('skipping PR body contract');
});

test('automatic validation keeps explicit not-run explanations advisory', () => {
	const result = runStep(
		pullRequest,
		bodyWith(completeAudit, '- Not run: docs-only.'),
	);
	expect(result.exit).toBe(0);
	expect(result.output).toContain('::warning::Test plan appears incomplete');
});
