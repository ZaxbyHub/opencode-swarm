import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { YAML } from 'bun';

const read = (path: string) =>
	readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const helper = './scripts/ci/windows-container/Wait-Docker.ps1';
const reporting = './scripts/ci/windows-container/Assert-DockerReady.ps1';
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
				expect(builds ? lines[i - 1]?.trim() : gate.run).toBe(
					builds ? helper : reporting,
				);
				builds++;
			}
		}
	}
	expect(builds).toBe(3);
});

test('the cold-proof and pre-build checks report service starts and failures', () => {
	expect(read('scripts/ci/windows-container/require-cold-base.ps1')).toContain(
		"& (Join-Path $PSScriptRoot 'Assert-DockerReady.ps1')",
	);
	expect(read(reporting)).toContain(
		"& (Join-Path $PSScriptRoot 'Wait-Docker.ps1')",
	);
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

test('unit bind rechecks a single active default context and local pipe before allocation', () => {
	const script = read('./scripts/ci/windows-container/Invoke-UnitBind.ps1');
	const guard = script.slice(0, script.indexOf('New-Item'));
	expect(guard).toContain('$env:DOCKER_HOST -or $env:DOCKER_CONTEXT');
	expect(guard).toContain('$active = docker context show');
	expect(guard).toContain(
		"$LASTEXITCODE -ne 0 -or $active -isnot [string] -or $active -cne 'default'",
	);
	expect(guard).toContain(
		'$endpoint = docker context inspect default --format',
	);
	expect(guard).toContain(
		"$LASTEXITCODE -ne 0 -or $endpoint -isnot [string] -or $endpoint -cne 'npipe:////./pipe/docker_engine'",
	);
});

test('unit bind adds and reads back a SID-only grant on the fresh leaf before launch', () => {
	const script = read('./scripts/ci/windows-container/Invoke-UnitBind.ps1');
	expect(script).not.toMatch(
		/icacls|NTAccount|\.Translate\(|\.SetAccessRule|FullControl/i,
	);
	expect(script.match(/S-1-[\d-]+/g)).toEqual(['S-1-5-93-2-2']);
	expect(script.match(/::SetAccessControl\(/g)).toHaveLength(1);
	let cursor = 0;
	for (const token of [
		'New-Item -ItemType Directory -Path $source -ErrorAction Stop',
		'try {',
		'GetAttributes($source)',
		'GetFileSystemEntries($source)',
		"[Security.Principal.SecurityIdentifier]::new('S-1-5-93-2-2')",
		'[Security.AccessControl.FileSystemAccessRule]::new(',
		'$sid, [Security.AccessControl.FileSystemRights]::Modify',
		'[Security.AccessControl.InheritanceFlags]::ObjectInherit',
		'[Security.AccessControl.InheritanceFlags]::ContainerInherit',
		'[Security.AccessControl.PropagationFlags]::None',
		'[Security.AccessControl.AccessControlType]::Allow',
		'$leaf = [IO.DirectoryInfo]::new($source)',
		'$acl = [IO.FileSystemAclExtensions]::GetAccessControl($leaf',
		'$acl.AddAccessRule($rule)',
		'[IO.FileSystemAclExtensions]::SetAccessControl($leaf, $acl)',
		'$saved = [IO.FileSystemAclExtensions]::GetAccessControl($leaf',
		'$saved.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])',
		'Assert-UnitGrant $rules',
		'GetAttributes($source)',
		'GetFileSystemEntries($source)',
		'$started = $true',
		'& $RunUnit $source $name',
		'finally {',
		'docker ps -aq',
		'Unit container removal not confirmed',
		'Remove-UnitScratch $source',
		'Test-Path -LiteralPath $source',
	]) {
		const index = script.indexOf(token, cursor);
		expect(index, token).toBeGreaterThanOrEqual(cursor);
		cursor = index + token.length;
	}
});

for (const [file, job, condition] of [
	[
		'ci',
		'quality',
		"needs.detect-release.outputs.is-release != 'true' && !cancelled() && steps.install.outcome == 'success'",
	],
	['drift-check', 'drift', undefined],
] as const) {
	test(`${job} enforces offline Windows evidence and download tests`, () => {
		const config = YAML.parse(read(`.github/workflows/${file}.yml`)) as {
			on: { push?: { branches: string[] }; pull_request: unknown };
			jobs: Record<string, { steps: Step[]; 'runs-on': string }>;
		};
		expect(config.on.pull_request).toBeDefined();
		if (job === 'drift') expect(config.on.push?.branches).toContain('main');
		const lane = config.jobs[job];
		expect(lane['runs-on']).toBe('ubuntu-latest');
		expect(lane).not.toHaveProperty('continue-on-error');
		const grants = lane.steps.filter(
			(s) =>
				s.run ===
				'pwsh -NoProfile -NonInteractive -File tests/unit/ci/check-unit-grant.ps1',
		);
		expect(grants).toHaveLength(1);
		expect(grants[0].if).toBe(condition);
		expect(grants[0]).not.toHaveProperty('continue-on-error');
		for (const script of ['check-bun-pair', 'check-pinned-download']) {
			const step = lane.steps.find(
				(s) => s.run === `python3 -B tests/unit/ci/${script}.py`,
			);
			expect(step).toBeDefined();
			expect(step?.if).toBe(condition);
			expect(step).not.toHaveProperty('continue-on-error');
		}
	});
}
