import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

type Job = {
	'runs-on'?: string;
	steps?: Array<{ name?: string; if?: string; run?: string }>;
};

test('the self-hosted Mac unit job requires the auto_home acceptance mount', () => {
	const workflow = yaml.load(
		readFileSync(
			join(import.meta.dir, '../../../../.github/workflows/ci.yml'),
			'utf8',
		),
	) as { jobs: Record<string, Job> };
	const unit = workflow.jobs.unit;
	expect(unit['runs-on']).toContain("github.event_name == 'merge_group'");
	expect(unit['runs-on']).toContain("vars.UNIT_MAC_POOL == 'on'");
	const setup = unit.steps?.[0];
	expect(setup?.name).toBe('Isolate temp dir on self-hosted runners');
	expect(setup?.if).toBe("runner.environment == 'self-hosted'");
	expect(setup?.run).toContain('if [ "$RUNNER_OS" = "macOS" ]; then');
	expect(setup?.run).toContain(
		'echo "SWARM_REQUIRE_AUTO_HOME=1" >> "$GITHUB_ENV"',
	);
	const acceptance = unit.steps?.find(
		(step) => step.name === 'Verify automount path checks on the Mac pool',
	);
	expect(acceptance?.if).toBe(
		"runner.environment == 'self-hosted' && matrix.os == 'macos-latest' && matrix.shard == 1 && needs.detect-release.outputs.is-release != 'true'",
	);
	const installIndex =
		unit.steps?.findIndex((step) => step.name === 'Install dependencies') ?? -1;
	const acceptanceIndex =
		unit.steps?.findIndex((step) => step.name === acceptance?.name) ?? -1;
	expect(installIndex).toBeGreaterThan(-1);
	expect(acceptanceIndex).toBeGreaterThan(installIndex);
	expect(acceptance?.run).toContain(
		'tests/unit/utils/path-security-autofs-mount-root-bounds.test.ts',
	);
	expect(acceptance?.run).toContain(
		'tests/unit/cli/cleanup-guard-autofs-mount-root-bounds.test.ts',
	);
	for (const [name, job] of Object.entries(workflow.jobs)) {
		if (name === 'unit') continue;
		expect(
			job.steps?.some((step) =>
				step.run?.includes('SWARM_REQUIRE_AUTO_HOME=1'),
			),
		).toBe(false);
	}
});
