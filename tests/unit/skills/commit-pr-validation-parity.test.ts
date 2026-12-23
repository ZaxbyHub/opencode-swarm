/**
 * commit-pr validation parity (issue #2131 finding 4c).
 *
 * The list of validation commands the commit-pr skill teaches is DERIVED from
 * the blocking CI workflow rather than frozen here: this test parses the
 * `quality` job of `.github/workflows/ci.yml`, maps each blocking quality
 * command to the string the skill must contain, and fails when CI grows a
 * quality step the skill does not teach (or whose mapping is missing). The
 * mapping is explicit so a rename in CI produces a loud, actionable failure
 * instead of silent drift behind blocking CI.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const COMMIT_PR_SKILL_PATH = join(
	import.meta.dir,
	'../../../.claude/skills/commit-pr/SKILL.md',
);
const CI_WORKFLOW_PATH = join(
	import.meta.dir,
	'../../../.github/workflows/ci.yml',
);

/**
 * CI quality-job command → the string the commit-pr SKILL.md must contain.
 * When CI adds or renames a quality step, update BOTH the skill and this
 * mapping in the same PR — that is the reconciliation mechanism.
 */
const CI_COMMAND_TO_SKILL_STRING: Record<string, string> = {
	'if [[ "$DETECT_RELEASE_RESULT" != "success" || "$RELEASE_OWNER_RESULT" != "success" ]]; then && echo "::error::required dependency failed: detect-release=$DETECT_RELEASE_RESULT, release-owner-guard=$RELEASE_OWNER_RESULT" && exit 1 && fi':
		'if [[ "$DETECT_RELEASE_RESULT" != "success" || "$RELEASE_OWNER_RESULT" != "success" ]]; then',
	'bun run typecheck': 'bun run typecheck',
	'python3 --version && pwsh --version': 'python3 --version && pwsh --version',
	'python3 -B tests/unit/ci/check-bun-pair.py':
		'python3 -B tests/unit/ci/check-bun-pair.py',
	'pwsh -NoProfile -NonInteractive -File tests/unit/ci/check-unit-grant.ps1':
		'pwsh -NoProfile -NonInteractive -File tests/unit/ci/check-unit-grant.ps1',
	'python3 -B tests/unit/ci/check-pinned-download.py':
		'python3 -B tests/unit/ci/check-pinned-download.py',
	'bun run scripts/check-vendored-surface-probe.ts':
		'bun run scripts/check-vendored-surface-probe.ts',
	'bunx biome ci .': 'bun run lint:ci',
	'bun run scripts/check-tool-registration.ts':
		'bun run scripts/check-tool-registration.ts',
	'bun run check:runtime-src-refs': 'bun run check:runtime-src-refs',
	'bun run check:events': 'bun run check:events',
	'bun run check:retention': 'bun run check:retention',
	'bun run check:registry-citations': 'bun run check:registry-citations',
	'bun run check:core-events': 'bun run check:core-events',
	'bun run check:shell-audit': 'bun run check:shell-audit',
	'bun run check:trajectory-store': 'bun run check:trajectory-store',
	'bun run check:mock-cleanup': 'bun run check:mock-cleanup',
	'bun run check:invariants': 'bun run check:invariants',
	'bun run check:cross-contamination': 'bun run check:cross-contamination',
	'bun run check:test-clock': 'bun run check:test-clock',
	'bun run check:test-tmpdir': 'bun run check:test-tmpdir',
	'bun run check:bash-portability': 'bun run check:bash-portability',
	'bun run check:test-file-cap': 'bun run check:test-file-cap',
	'bun run scripts/check-vacuous-assertions.ts':
		'bun run scripts/check-vacuous-assertions.ts',
	'bun run check:pending-fragment': 'bun run check:pending-fragment',
	'bun run check:gate-portability': 'bun run check:gate-portability',
	'bun run check:bare-spawn': 'bun run check:bare-spawn',
	'bun run scripts/check-config-consumption.ts':
		'bun run scripts/check-config-consumption.ts',
	'bun run check:error-channel-discard': 'bun run check:error-channel-discard',
	'bun run check:path-identity': 'bun run check:path-identity',
	'bun run check:token-formula': 'bun run check:token-formula',
	'cd scripts/swarm-model && node --test':
		'(cd scripts/swarm-model && node --test)',
};

/**
 * Environment-setup commands in the quality job that are not quality gates.
 *
 * `bun install` prepares the toolchain. The TMPDIR echo and the preinstalled-bun
 * probe are runner plumbing added by the self-hosted routing work: they only
 * matter on persistent self-hosted hosts (the TMPDIR echo is gated on
 * `runner.environment == 'self-hosted'`; the bun probe just decides whether
 * setup-bun needs to download at all), so neither is taught by nor needed in
 * the contributor-facing commit-pr skill. Only runner-environment preparation
 * belongs here; a new BLOCKING check must still be taught by the skill.
 *
 * Entries are the POST-normalization forms `qualityJobCommands` produces. That
 * normalizer strips one leading and one trailing quote from every command, so
 * each echo command reads its final argument without the closing quote here —
 * a verbatim copy of the ci.yml line will silently miss and fail the test.
 */
const NON_QUALITY_SETUP_COMMANDS = new Set([
	'bun install --frozen-lockfile',
	'echo "TMPDIR=$RUNNER_TEMP" >> "$GITHUB_ENV" && echo "BUN_CACHE=$RUNNER_TEMP/bun-cache" >> "$GITHUB_ENV" && echo "BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/bun-cache" >> "$GITHUB_ENV',
	'bun --version 2>/dev/null | grep -qx "1.3.13" && echo "need=false" >> "$GITHUB_OUTPUT" || echo "need=true" >> "$GITHUB_OUTPUT',
	// Self-hosted keep-node_modules plumbing: the workspace clean (wipes
	// node_modules unless built from this exact bun.lock) and the marker the
	// next run checks. Runner preparation only, never a contributor gate.
	'git clean -ffdx -e /node_modules && # bun install --frozen-lockfile neither restores edited files nor prunes && # extraneous packages, so a kept node_modules is only trustworthy when it && # was built from this exact bun.lock. Wipe it otherwise. && if [ ! -f node_modules/.bun-lock-hash ] || ! git hash-object bun.lock | cmp -s - node_modules/.bun-lock-hash; then && rm -rf node_modules && fi',
	'git hash-object bun.lock > node_modules/.bun-lock-hash',
]);

/** YAML block-scalar indicators are syntax, not shell commands. */
const YAML_BLOCK_SCALAR_MARKER = /^[|>][+-]?$/;

/** Extract the `run:` commands of the CI `quality` job. */
function qualityJobCommands(
	workflow = readFileSync(CI_WORKFLOW_PATH, 'utf-8'),
): string[] {
	const qualityStart = workflow.indexOf('  quality:');
	if (qualityStart === -1) {
		throw new Error('CI workflow no longer defines a quality job');
	}
	// The next TOP-LEVEL job key (exactly two spaces of indent).
	const nextJobMatch = /\n {2}[a-z][a-z0-9-]*:/.exec(
		workflow.slice(qualityStart + 10),
	);
	const jobBlock = workflow.slice(
		qualityStart,
		nextJobMatch ? qualityStart + 10 + nextJobMatch.index : undefined,
	);
	const commands: string[] = [];
	const lines = jobBlock.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const match = lines[index].match(/^(\s+)run:\s*(.+)$/);
		if (!match) continue;
		let command = match[2].trim();
		if (YAML_BLOCK_SCALAR_MARKER.test(command)) {
			const runIndent = match[1].length;
			const body: string[] = [];
			while (index + 1 < lines.length) {
				const next = lines[index + 1];
				if (next.trim() !== '' && next.match(/^\s*/)?.[0].length <= runIndent) {
					break;
				}
				index += 1;
				if (next.trim() !== '') body.push(next.trim());
			}
			command = body.join(' && ');
		}
		command = command.replace(/^["']|["']$/g, '');
		// Normalize the `chmod +x X && bash X` wrapper to the bare script call.
		command = command.replace(/^chmod \+x \S+ && /, '');
		if (NON_QUALITY_SETUP_COMMANDS.has(command)) continue;
		if (YAML_BLOCK_SCALAR_MARKER.test(command)) continue;
		commands.push(command);
	}
	return commands;
}

describe('commit-pr validation suite parity (issue #2131 4c)', () => {
	test('every blocking CI quality command is taught by the commit-pr skill', () => {
		const skill = readFileSync(COMMIT_PR_SKILL_PATH, 'utf-8');
		const commands = qualityJobCommands();
		expect(commands.length).toBeGreaterThanOrEqual(
			Object.keys(CI_COMMAND_TO_SKILL_STRING).length,
		);
		for (const command of commands) {
			const skillString = CI_COMMAND_TO_SKILL_STRING[command];
			if (skillString === undefined) {
				throw new Error(
					`CI quality job gained the command "${command}" with no skill parity mapping. Add it to .claude/skills/commit-pr/SKILL.md Tier 1 AND to CI_COMMAND_TO_SKILL_STRING in this test (issue #2131 finding 4c).`,
				);
			}
			expect(skill).toContain(skillString);
		}
	});

	test('the skill also teaches the package smoke check (package-check CI job)', () => {
		const skill = readFileSync(COMMIT_PR_SKILL_PATH, 'utf-8');
		expect(skill).toContain('bun run package:smoke');
	});

	test('the temp-isolation exemption stays justified by its own guard', () => {
		// The exemption is legitimate only while the step is gated to
		// self-hosted runners, where it is runner plumbing rather than a
		// contributor-facing validation command. Matching on the command text
		// alone would keep the exemption alive after the guard is deleted and
		// the echo starts running on the pull_request leg.
		const source = readFileSync(CI_WORKFLOW_PATH, 'utf-8');
		const qualityStart = source.indexOf('  quality:');
		const step =
			/- name: Isolate temp dir on self-hosted runners\n([\s\S]*?)\n {6}- /.exec(
				source.slice(qualityStart),
			);
		expect(step, 'quality job has the temp-isolation step').not.toBeNull();
		expect(step?.[1]).toContain("if: runner.environment == 'self-hosted'");
	});

	test('indented YAML block-scalar run bodies remain in the parity surface', () => {
		const source = readFileSync(CI_WORKFLOW_PATH, 'utf-8');
		const blockScalar = source.replace(
			'run: cd scripts/swarm-model && node --test',
			'run: |\n          cd scripts/swarm-model\n          node --test',
		);
		expect(blockScalar).not.toBe(source);
		expect(qualityJobCommands(blockScalar)).toContain(
			'cd scripts/swarm-model && node --test',
		);
	});

	test('the skill never broad-deletes evidence JSON (issue #2131 4a)', () => {
		const skill = readFileSync(COMMIT_PR_SKILL_PATH, 'utf-8');
		expect(skill).not.toContain('rm -f .swarm/evidence/*.json');
		expect(skill).toContain('publication-evidence.json');
	});
});
