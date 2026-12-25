import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { YAML } from 'bun';

const root = resolve(import.meta.dir, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const scripts = 'scripts/ci/windows-container';
const helper = `./${scripts}/Wait-Docker.ps1`;
const gate = `./${scripts}/Assert-DockerReady.ps1`;
type Step = {
	name?: string;
	run?: string;
	if?: string;
	env?: Record<string, string>;
};
const workflow = YAML.parse(
	read('.github/workflows/windows-container-ci.yml'),
) as { jobs: Record<string, { steps: Step[] }> };
const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);

const commands = (source: string) =>
	source
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith('#'));
const isBuild = (line: string) =>
	/^docker(\.exe)?\s+(--context\s+\S+\s+)?((buildx|image|builder|compose)\s+)?build\b/i.test(
		line,
	);
const runsDocker = (line: string): boolean => {
	if (line === gate) return false;
	if (/(^|[;&|({=]\s*)docker(\.exe)?\s/i.test(line)) return true;
	const script = line.match(/\.\/(scripts\/[\w./-]+\.ps1)/)?.[1];
	return script !== undefined && commands(read(script)).some(runsDocker);
};

const startsService = (line: string): boolean => {
	if (
		/Wait-Docker|Assert-DockerReady|require-cold-base|(Start|Restart|Set)-Service|\b(net|sc)(\.exe)?\s+start\b/i.test(
			line,
		)
	) {
		return true;
	}
	const script = line.match(/\.\/(scripts\/[\w./-]+\.ps1)/)?.[1];
	return script !== undefined && commands(read(script)).some(startsService);
};
const cold = `./${scripts}/require-cold-base.ps1`;

/** Only a job's first Docker use may start the service. */
function gateViolations(job: Step[]): string[] {
	const lines = job.map((step) => commands(step.run ?? ''));
	const main = lines.findIndex((step) => step.some(isBuild));
	if (main < 0) return ['no image build'];
	const build = lines[main].findIndex(isBuild);
	const found: string[] = [];
	const hosted = (i: number) => {
		if (job[i].env?.RUNNER_ENVIRONMENT !== `\${{ runner.environment }}`) {
			found.push(`${i}: RUNNER_ENVIRONMENT`);
		}
	};
	if (lines[main][build - 1] !== gate) found.push(`${main}: build not gated`);
	if (lines[main].slice(0, build - 1).some(runsDocker)) {
		found.push(`${main}: Docker before the gate`);
	}
	hosted(main);
	for (let i = 0; i < main; i++) {
		if (!lines[i].some(runsDocker)) continue;
		if (lines[i].join('\n') === cold) hosted(i);
		else found.push(`${i}: Docker before the gate`);
	}
	const later = [
		...lines[main].slice(build + 1),
		...lines.slice(main + 1).flat(),
	];
	for (const line of later.filter(startsService)) found.push(`late: ${line}`);
	return found;
}

test('only the first Docker use of a Windows job checks readiness', () => {
	for (const job of Object.values(workflow.jobs)) {
		expect(gateViolations(job.steps)).toEqual([]);
	}
	expect(commands(read(`${scripts}/require-cold-base.ps1`))).toContain(
		`& (Join-Path $PSScriptRoot 'Assert-DockerReady.ps1')`,
	);
});

test('the gate rule rejects a missing first gate and a later service start', () => {
	const env = { RUNNER_ENVIRONMENT: `\${{ runner.environment }}` };
	const build = 'docker build -t image .';
	const main = { env, run: `${gate}\n${build}` };
	const run = { run: 'docker run --rm image' };
	expect(gateViolations([{ env, run: cold }, main, run])).toEqual([]);
	expect(gateViolations([{ env, run: build }, run])).toEqual([
		'0: build not gated',
	]);
	expect(gateViolations([{ run: main.run }])).toEqual([
		'0: RUNNER_ENVIRONMENT',
	]);
	expect(gateViolations([run, main])).toEqual(['0: Docker before the gate']);
	for (const late of [gate, helper, cold, 'Start-Service docker']) {
		expect(gateViolations([main, { env, run: late }])).toEqual([
			`late: ${late}`,
		]);
	}
});

test('the main build gate does not depend on cold-cache selection', () => {
	const builders = steps.filter((step) =>
		commands(step.run ?? '').some(isBuild),
	);
	expect(builders[0]?.if).toBeUndefined();
	expect(
		builders.flatMap((step) => commands(step.run ?? '').filter(isBuild)),
	).toHaveLength(3);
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

const shell = Bun.which('pwsh') ?? Bun.which('powershell');
const missingPipe =
	'open //./pipe/docker_engine: The system cannot find the file specified.';

/** Runs a readiness script in a child PowerShell where every host command is a stub. */
function runScript(
	name: 'Wait-Docker' | 'Assert-DockerReady' | 'require-cold-base',
	{
		engine = `'windows/windowsfilter'`,
		status = 'Running',
		start = `$global:status = 'Running'`,
		hostEnv = {} as Record<string, string>,
		events = `[pscustomobject]@{ TimeCreated = Get-Date; Id = 7; Message = "docker  stub\`nevent" }`,
		service = `[pscustomobject]@{ Status = $global:status; StartType = 'Automatic' }`,
	} = {},
) {
	const harness = `
$global:probes = 0
$global:status = '${status}'
function docker {
    $global:LASTEXITCODE = 0
    $line = $args -join ' '
    if ($line -eq 'context show') { return 'default' }
    if ($line -like 'context inspect*') { return 'npipe:////./pipe/docker_engine' }
    $global:probes++
    ${engine}
}
function Get-Service { [CmdletBinding()] param($Name) ${service} }
function Start-Service { [CmdletBinding()] param($Name) Write-Host 'STUB start'; ${start} }
function Start-Sleep { param($Seconds) }
function Get-WinEvent { [CmdletBinding()] param($FilterHashtable, $MaxEvents) ${events} }
try {
    & '${resolve(root, scripts, `${name}.ps1`).replaceAll("'", "''")}'
    Write-Host "READY probes=$global:probes"
} catch {
    Write-Host "CAUGHT probes=$global:probes"
    Write-Host "ERROR: $($_.Exception.Message)"
    exit 1
}
`;
	const env: Record<string, string | undefined> = {
		...process.env,
		RUNNER_ENVIRONMENT: 'github-hosted',
	};
	delete env.DOCKER_HOST;
	delete env.DOCKER_CONTEXT;
	Object.assign(env, hostEnv);
	const child = Bun.spawnSync(
		[
			shell as string,
			'-NoProfile',
			'-NonInteractive',
			'-ExecutionPolicy',
			'Bypass',
			'-Command',
			harness,
		],
		{
			cwd: root,
			env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 25_000,
		},
	);
	const out = child.stdout.toString().replaceAll('\r\n', '\n');
	return {
		exitCode: child.exitCode,
		out,
		error: out.match(/^ERROR: .*$/m)?.[0],
	};
}

describe.skipIf(!shell)('readiness scripts with stubbed host commands', () => {
	const broken = `$global:LASTEXITCODE = 1; 'engine exploded'`;

	test('a ready engine prints no diagnostics', () => {
		const result = runScript('Assert-DockerReady');
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain('READY probes=1');
		expect(result.out).not.toContain('Docker service');
		expect(result.out).not.toContain('events');
		expect(result.out).not.toContain('::warning::');
	}, 30_000);

	test('a stopped service is started once at the third probe', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($global:status -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain(
			'Docker service: Stopped, start type: Automatic',
		);
		expect(result.out.match(/STUB start/g)).toHaveLength(1);
		expect(result.out).toContain('READY probes=4');
	}, 30_000);

	test('a needed start is reported with events since boot although the job goes on', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($global:status -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
			events: `$boot = (Get-Date).AddMilliseconds(-([Environment]::TickCount -band [int]::MaxValue)); Write-Host "QUERY since-boot=$([math]::Abs(($FilterHashtable.StartTime - $boot).TotalSeconds) -lt 60) max=$MaxEvents"; [pscustomobject]@{ TimeCreated = Get-Date; Id = 7; Message = 'docker stopped' }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out.match(/^::warning::.*docker service/gm)).toHaveLength(1);
		expect(result.out).toContain('docker events since boot: 1');
		expect(result.out).toContain('QUERY since-boot=True max=20');
		expect(result.out).toContain('QUERY since-boot=True max=1000');
		expect(result.out).toContain('id=7 docker stopped');
	}, 30_000);

	test('a service that stays stopped is started only once', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			start: '',
			engine: `$global:LASTEXITCODE = 1; '${missingPipe}'`,
		});
		expect(result.exitCode).toBe(1);
		expect(result.out).toContain('CAUGHT probes=24');
		expect(result.out.match(/STUB start/g)).toHaveLength(1);
		expect(result.out).not.toContain('::warning::');
	}, 30_000);

	test.each<[Record<string, string>, string]>([
		[{ RUNNER_ENVIRONMENT: 'self-hosted' }, 'outside a GitHub-hosted VM'],
		[{ DOCKER_HOST: 'tcp://example.invalid:2375' }, 'environment override'],
		[{ DOCKER_CONTEXT: 'remote' }, 'environment override'],
	])(
		'refuses %j before any probe or start',
		(hostEnv, message) => {
			const result = runScript('Wait-Docker', { status: 'Stopped', hostEnv });
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(message);
			expect(result.out).toContain('CAUGHT probes=0');
			expect(result.out).not.toContain('STUB start');
		},
		30_000,
	);

	test('failure prints bounded diagnostics and rethrows the original error', () => {
		const original = runScript('Wait-Docker', { engine: broken });
		const result = runScript('Assert-DockerReady', {
			engine: broken,
			events: `1..30 | ForEach-Object { [pscustomobject]@{ TimeCreated = Get-Date; Id = $_; Message = 'docker ' + ('x' * 900) } }`,
		});
		expect(original.error).toContain('probe 1, exit 1): engine exploded');
		expect(result.error).toBe(original.error as string);
		expect(result.exitCode).toBe(1);
		expect(result.out).toContain(
			'Docker service: Running, start type: Automatic',
		);
		expect(result.out).toContain('docker events since boot: 20');
		expect(result.out).toContain(
			'Service Control Manager events since boot: 20',
		);
		const rows = result.out.split('\n').filter((row) => / id=\d+ /.test(row));
		expect(rows).toHaveLength(40);
		for (const row of rows) expect(row.split(/ id=\d+ /)[1]).toHaveLength(500);
	}, 60_000);

	test('the cold-proof step prints diagnostics and stops on the original error', () => {
		const original = runScript('Wait-Docker', { engine: broken });
		const result = runScript('require-cold-base', { engine: broken });
		expect(result.exitCode).toBe(1);
		expect(result.error).toBe(original.error as string);
		expect(result.out).toContain('CAUGHT probes=1');
		expect(result.out).toContain(
			'Docker service: Running, start type: Automatic',
		);
		expect(result.out).toContain('docker events since boot: 1');
	}, 60_000);

	test('failing diagnostic queries keep the original error', () => {
		const result = runScript('Assert-DockerReady', {
			engine: broken,
			service: `throw 'service query broke'`,
			events: `throw 'event query broke'`,
		});
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain('engine exploded');
		expect(result.out).toContain(
			'Docker service query failed: service query broke',
		);
		expect(
			result.out.match(/event query failed: event query broke/g),
		).toHaveLength(2);
	}, 30_000);

	test('empty event queries keep the original error after all probes', () => {
		const result = runScript('Assert-DockerReady', {
			engine: `$global:LASTEXITCODE = 1; '${missingPipe}'`,
			events: '',
		});
		expect(result.exitCode).toBe(1);
		expect(result.out).toContain('CAUGHT probes=24');
		expect(result.error).toContain('probe 24, exit 1)');
		expect(result.out).toContain('docker events since boot: none found');
	}, 30_000);

	const nothingFound = async (events: string) => {
		const result = runScript('Assert-DockerReady', { engine: broken, events });
		expect(result.error).toContain('engine exploded');
		expect(result.out).toContain('docker events since boot: none found');
		expect(result.out).toContain(
			'Service Control Manager events since boot: none found',
		);
		expect(result.out).not.toContain('event query failed');
	};

	test('the Get-WinEvent no-match error prints as no events', async () => {
		await nothingFound(
			`Write-Error -Message 'No events were found' -ErrorId NoMatchingEventsFound -ErrorAction Stop`,
		);
	}, 30_000);

	// A future StartTime makes the real cmdlet find nothing.
	test.skipIf(process.platform !== 'win32')(
		'a real empty Get-WinEvent query prints as no events',
		async () => {
			await nothingFound(
				`Microsoft.PowerShell.Diagnostics\\Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddYears(1) } -ErrorAction Stop`,
			);
		},
		30_000,
	);
});
