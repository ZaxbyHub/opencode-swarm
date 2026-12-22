import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { YAML } from 'bun';

const read = (path: string) =>
	readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const helper = './scripts/ci/windows-container/Wait-Docker.ps1';
type Step = { run?: string; if?: string; env?: Record<string, string> };
const workflow = YAML.parse(
	read('.github/workflows/windows-container-ci.yml'),
) as {
	jobs: Record<string, { steps: Step[] }>;
};

test('all Windows builds check readiness independently of cold-cache selection', () => {
	let builds = 0;
	for (const { steps } of Object.values(workflow.jobs)) {
		for (const [index, step] of steps.entries()) {
			const lines = step.run?.trim().split(/\r?\n/) ?? [];
			for (const [i, line] of lines.entries()) {
				if (!line.trim().startsWith('docker build ')) continue;
				const gate = builds === 0 ? steps[index - 1] : step;
				if (!builds) expect(gate.if).toBeUndefined();
				expect(gate.env?.RUNNER_ENVIRONMENT).toBe(`\${{ runner.environment }}`);
				expect(builds ? lines[i - 1]?.trim() : gate.run).toBe(helper);
				builds++;
			}
		}
	}
	expect(builds).toBe(3);
});

test('validate the active Docker context and restrict service startup', () => {
	const script = read(helper);
	expect(script).toMatch(
		/docker context show[\s\S]*\$active -cne 'default'[\s\S]*docker --context default info/,
	);
	expect(script).toContain(
		"$service.Status -eq 'Stopped' -and $service.StartType -in 'Automatic', 'Manual'",
	);
	expect(script.match(/Start-Service -Name docker/g)).toHaveLength(1);
	expect(script).not.toMatch(/docker .*\b(prune|pull)\b/);
});
