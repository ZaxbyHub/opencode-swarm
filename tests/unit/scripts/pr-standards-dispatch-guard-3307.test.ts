import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { load as parse } from 'js-yaml';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Issue #3307 AC1: the workflow_dispatch `pr_number` input is an unvalidated
 * string that both dispatched run blocks interpolate into `gh api` REST
 * paths. Each surface must refuse a non-decimal value BEFORE any gh call —
 * proven here by executing the REAL extracted run blocks with a call-recording
 * gh stub (a numeric seed must still reach gh, so the guard is not
 * over-broad). The changed_files non-integer guard (AC2/#3297) is pinned in
 * fragment-gate-workflow-contract.test.ts; the concurrency and posture pins
 * live in workflow-hardening.test.ts.
 */

const root = path.resolve(import.meta.dir, '../../..');
const workflow = parse(
	readFileSync(
		path.join(root, '.github', 'workflows', 'pr-standards.yml'),
		'utf8',
	),
);

const createdTempDirs: string[] = [];

afterAll(() => {
	for (const dir of createdTempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function stepRun(jobName: string, stepName: string): string {
	const steps: Array<{ name?: string; run?: string }> =
		workflow.jobs[jobName].steps;
	const step = steps.find((s) => s.name === stepName);
	if (typeof step?.run !== 'string')
		throw new Error(`step not found: ${stepName}`);
	return step.run;
}

const fixtureBodyStart = [
	'Closes #4031',
	'## Summary',
	'Validation fixture',
	'## Invariant audit',
	'- 1: not touched - fixture',
	'## Test plan',
	'',
].join('\n');

/** Runs an extracted workflow block with a fixture PR and stubbed gh. */
function runDispatchBlock(
	block: string,
	prNumber: string,
	rawChangedFiles?: string,
	body = fixtureBodyStart + '- [x] Ran the fixture',
): { exitCode: number; stdout: string; stderr: string; ghCalls: string } {
	const dir = canonicalMkdtemp('dispatch-guard-3307-');
	createdTempDirs.push(dir);
	const ghLog = path.join(dir, 'gh-calls.log');
	const prJson =
		'{"title":"fix: seeded title","state":"open","base":{"ref":"main"},' +
		`"changed_files":${rawChangedFiles ?? 2},` +
		`"head":{"sha":"deadbeefcafe"},"body":${JSON.stringify(body)}}`;
	const script = [
		'set -uo pipefail',
		`PR_NUMBER='${prNumber.replace(/'/g, "'\\''")}'`,
		'GITHUB_REPOSITORY=example/example',
		'GITHUB_SHA=deadbeefcafe',
		'GH_TOKEN=dummy',
		`PR_JSON='${prJson}'`,
		`GH_LOG='${ghLog.replace(/'/g, "'\\''")}'`,
		': > "$GH_LOG"',
		'gh() {',
		'  printf \'%s\\n\' "$*" >> "$GH_LOG"',
		'  case "$*" in',
		"    *'repos/'*'/pulls/'*) printf '%s\\n' \"$PR_JSON\"; return 0;;",
		'    *) return 0;;',
		'  esac',
		'}',
		'set +e',
		block,
	].join('\n');
	const scriptPath = path.join(dir, 'workflow-step.sh');
	writeFileSync(scriptPath, script);
	const proc = Bun.spawnSync({
		cmd: bashCommand(scriptPath),
		cwd: root,
		env: { ...process.env, PR_BODY: body, PR_AUTHOR: 'contributor' },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	return {
		exitCode: proc.exitCode ?? 1,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
		ghCalls: readFileSync(ghLog, 'utf8'),
	};
}

describe('dispatched pr_number guard (#3307, both surfaces)', () => {
	const surfaces: Array<[string, string]> = [
		['check-title', 'Validate dispatched PR title'],
		['pr-standards', 'Validate dispatched PR contract'],
	];

	for (const [jobName, stepName] of surfaces) {
		const block = stepRun(jobName, stepName);

		test(`${jobName}: the guard precedes the first gh api call`, () => {
			const lines = block.split('\n');
			const guardIndex = lines.findIndex((l) => l.includes('*[!0-9]*'));
			// Match the invocation form, not the word: the guard's own comment
			// mentions "gh api" before the case statement.
			const ghIndex = lines.findIndex((l) => l.includes('$(gh api'));
			expect(guardIndex).toBeGreaterThan(-1);
			expect(ghIndex).toBeGreaterThan(guardIndex);
		});

		test(`${jobName}: non-numeric pr_number fails before any gh call`, () => {
			for (const bad of ['12x7', '']) {
				const result = runDispatchBlock(block, bad);
				expect(result.exitCode).not.toBe(0);
				expect(result.ghCalls).toBe('');
			}
		});

		test(`${jobName}: numeric pr_number reaches gh (guard not over-broad)`, () => {
			const result = runDispatchBlock(block, '4321');
			expect(result.ghCalls).toContain('repos/example/example/pulls/4321');
		});
	}

	// PRR-011: the non-integer changed_files guard pin in
	// fragment-gate-workflow-contract.test.ts covers only the null shape;
	// these siblings (fractional, signed) are exercised here so the guard's
	// full rejection surface is pinned without growing the 499-line contract
	// file past the FR-006 cap.
	test('dispatched arm: fractional and signed changed_files fail closed', () => {
		const prStandardsBlock = stepRun(
			'pr-standards',
			'Validate dispatched PR contract',
		);
		for (const raw of ['3.5', '-1']) {
			const result = runDispatchBlock(prStandardsBlock, '4321', raw);
			expect(result.exitCode).not.toBe(0);
			expect(result.stderr).toBe('');
			expect(result.stdout).toContain('non-integer changed_files');
		}
	});
});

test('body checks count visible validation items around HTML comments', () => {
	const automatic = stepRun('pr-standards', 'Validate PR body contract');
	const dispatch = stepRun('pr-standards', 'Validate dispatched PR contract');
	const dispatchBodyEnd = dispatch.indexOf('# Path classification is owned');
	expect(dispatchBodyEnd).toBeGreaterThan(0);
	const bodyChecks = [automatic, dispatch.slice(0, dispatchBodyEnd)];

	for (const block of bodyChecks) {
		for (const plan of [
			'<!--\nDescribe validation here\n-->',
			'- <validation item> <!-- replace this -->',
			'1. [ ]',
			'1. TODO',
			'- [ ] <test name>',
			'&nbsp;',
			'<img alt="Review" src="button.svg">',
			'---',
			'- [ ]\n<!-- This is an auto-generated description by cubic. -->\n<a\n href="https://example.com">\n<img alt="Review" src="button.svg">\n</a>\n<!-- End of auto-generated description by cubic. -->',
		]) {
			const result = runDispatchBlock(
				block,
				'4031',
				undefined,
				fixtureBodyStart + plan.replaceAll('\n', '\r\n'),
			);
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toContain(
				'Test plan must include at least one non-empty validation item',
			);
		}
		const result = runDispatchBlock(
			block,
			'4031',
			undefined,
			fixtureBodyStart + '<!--\nNote\n-->\n- [x] Ran tests',
		);
		expect(result.exitCode).toBe(0);
	}
}, 60_000);

function runBodyOnBothPaths(body: string) {
	const automatic = stepRun('pr-standards', 'Validate PR body contract');
	const dispatch = stepRun('pr-standards', 'Validate dispatched PR contract');
	const dispatchBodyEnd = dispatch.indexOf('# Path classification is owned');
	expect(dispatchBodyEnd).toBeGreaterThan(0);
	return [automatic, dispatch.slice(0, dispatchBodyEnd)].map((block) =>
		runDispatchBlock(block, '4031', undefined, body),
	);
}

test('audit placeholders are rejected in visible audit content', () => {
	for (const auditLine of [
		'- 1 (plugin init): touched / not touched',
		'- 1 (plugin init): not touched - <evidence> with explanation',
		'- 1 (plugin init): Touched/Not Touched',
	]) {
		const body = [
			'Closes #4031',
			'## Summary',
			'Validate the body.',
			'## Invariant audit',
			auditLine,
			'## Test plan',
			'- [x] Run the focused checks.',
		].join('\r\n');
		for (const result of runBodyOnBothPaths(body)) {
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toContain(
				'Invariant audit contains an unfilled placeholder',
			);
		}
	}
}, 30_000);

test('hidden headings and audit placeholders do not affect visible sections', () => {
	const body = [
		'Closes #4031',
		'## Summary',
		'Validate the body.',
		'<!--',
		'## Invariant audit',
		'- 1 (plugin init): touched / not touched',
		'## Test plan',
		'- [ ] hidden placeholder',
		'-->',
		'## Invariant audit',
		'- 1 (plugin init): not touched - this checks the touched / not touched placeholder text.',
		'## Test plan',
		'```sh',
		'bun test tests/unit/scripts/pr-standards-dispatch-guard-3307.test.ts',
		'```',
	].join('\n');
	for (const result of runBodyOnBothPaths(body)) {
		expect(result.exitCode).toBe(0);
	}
}, 30_000);

test('headings inside comments cannot satisfy required visible sections', () => {
	const body = [
		'Closes #4031',
		'## Summary',
		'Validate the body.',
		'<!--',
		'## Invariant audit',
		'- 1 (plugin init): not touched - hidden fixture.',
		'## Test plan',
		'- [x] Hidden fixture.',
		'-->',
	].join('\n');
	for (const result of runBodyOnBothPaths(body)) {
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain(
			'PR body must contain Summary, Invariant audit, and Test plan in order.',
		);
	}
}, 30_000);

test('body validators share the same AWK content scanner', () => {
	const automatic = stepRun('pr-standards', 'Validate PR body contract');
	const dispatch = stepRun('pr-standards', 'Validate dispatched PR contract');
	const dispatchBodyEnd = dispatch.indexOf('# Path classification is owned');
	expect(dispatchBodyEnd).toBeGreaterThan(0);
	const bodyChecks = [automatic, dispatch.slice(0, dispatchBodyEnd)];
	const scanner = (block: string) => {
		const match = block.match(/awk '\n([\s\S]*?)\n[ ]*' <<< "\$body"/);
		if (!match) throw new Error('AWK body scanner was not found');
		return match[1]
			.split('\n')
			.map((line) => line.replace(/^[ ]{2,}/, ''))
			.join('\n');
	};
	expect(scanner(bodyChecks[0]!)).toBe(scanner(bodyChecks[1]!));
});

test('empty fenced plans do not count as validation items', () => {
	for (const line of [
		'- [ ]',
		'TODO',
		'# Record test results.',
		'<!-- test placeholder -->',
		'/*\nRecord test results.\n*/',
	]) {
		const body = fixtureBodyStart + ['```sh', line, '```'].join('\n');
		for (const result of runBodyOnBothPaths(body)) {
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toContain(
				'Test plan must include at least one non-empty validation item',
			);
		}
	}

	const body =
		fixtureBodyStart +
		['```c', '/*', 'Validation command:', '*/ bun test', '```'].join('\n');
	for (const result of runBodyOnBothPaths(body)) {
		expect(result.exitCode).toBe(0);
	}
}, 60_000);
