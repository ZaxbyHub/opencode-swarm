import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const root = resolve(import.meta.dir, '../../..');
const scripts = 'scripts/ci/windows-container';

const shell = Bun.which('pwsh') ?? Bun.which('powershell');
const missingPipe =
	'open //./pipe/docker_engine: The system cannot find the file specified.';

/** Runs a readiness script in a child PowerShell where every host command is a stub. */
function runScript(
	name: 'Wait-Docker' | 'Assert-DockerReady' | 'require-cold-base',
	{
		engine = `'windows/windowsfilter'`,
		status = 'Running',
		start = `$env:STUB_STATUS = 'Running'`,
		hostEnv = {} as Record<string, string>,
		stubs = '',
		after = '',
		timeoutSeconds = 30,
		spawnTimeoutMs = 50_000,
		events = `[pscustomobject]@{ TimeCreated = Get-Date; Id = 7; Level = 4; ProviderName = 'docker'; Message = 'docker stub event' }`,
		service = `[pscustomobject]@{ Status = $env:STUB_STATUS; StartType = 'Automatic' }`,
	} = {},
) {
	const harness = `
$global:probes = 0
$global:DockerDiagnosticTimeoutSeconds = ${timeoutSeconds}
$env:STUB_STATUS = '${status}'
$global:DockerDiagnosticSetup = {
function Get-Service { [CmdletBinding()] param($Name) ${service} }
function Get-WinEvent { [CmdletBinding()] param($FilterHashtable, $MaxEvents) ${events} }
${stubs}
}
. $global:DockerDiagnosticSetup
function docker {
    $global:LASTEXITCODE = 0
    $line = $args -join ' '
    if ($line -eq 'context show') { return 'default' }
    if ($line -like 'context inspect*') { return 'npipe:////./pipe/docker_engine' }
    $global:probes++
    ${engine}
}
function Start-Service { [CmdletBinding()] param($Name) Write-Host 'STUB start'; ${start} }
function Start-Sleep { param($Seconds) }
try {
    & '${resolve(root, scripts, `${name}.ps1`).replaceAll("'", "''")}'
    Write-Host "READY probes=$global:probes"
} catch {
    Write-Host "CAUGHT probes=$global:probes"
    Write-Host "ERROR: $($_.Exception.Message)"
    exit 1
} finally {
    ${after}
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
			timeout: spawnTimeoutMs,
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
		const result = runScript('Assert-DockerReady', {
			stubs: `$global:DockerServiceStartedAt = [DateTime]::Now`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain('READY probes=1');
		expect(result.out).not.toContain('Docker service');
		expect(result.out).not.toContain('events');
		expect(result.out).not.toContain('::warning::');
	}, 60_000);

	test('a stopped service is started once at the third probe', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain(
			'Docker service: Stopped, start type: Automatic',
		);
		expect(result.out.match(/STUB start/g)).toHaveLength(1);
		expect(result.out).toContain('READY probes=4');
	}, 60_000);

	test('a service that stops after the check began is still reported', () => {
		const result = runScript('Assert-DockerReady', {
			engine: `if ($global:probes -eq 1) { $env:STUB_STATUS = 'Stopped' }; if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out.match(/STUB start/g)).toHaveLength(1);
		expect(result.out.match(/^::warning::.*docker service/gm)).toHaveLength(1);
		expect(result.out).toContain('docker events since boot: 1');
	}, 60_000);

	test('a service that recovers before the third probe is not warned about', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($global:probes -eq 2) { $env:STUB_STATUS = 'Running' }; if ($global:probes -ge 4) { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain('READY probes=4');
		expect(result.out).toContain(
			'Docker service: Running, start type: Automatic',
		);
		expect(result.out).not.toContain('STUB start');
		expect(result.out).not.toContain('::warning::');
	}, 60_000);

	// The stub returns the newest rows first and applies EndTime, like the cmdlet.
	test('rows from the restarted service do not replace the earlier ones', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
			events: `@(1..25 | ForEach-Object { [pscustomobject]@{ TimeCreated = (Get-Date).AddMinutes(5); Id = 100; Level = 4; ProviderName = 'docker'; Message = 'docker started' } }) + [pscustomobject]@{ TimeCreated = (Get-Date).AddMinutes(-5); Id = 42; Level = 2; ProviderName = 'docker'; Message = 'docker stopped' } | Where-Object { !$FilterHashtable.EndTime -or $_.TimeCreated -le $FilterHashtable.EndTime } | Select-Object -First $MaxEvents`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out).toContain('docker events since boot: 1');
		expect(result.out).toContain('id=42 level=2 provider=docker');
		expect(result.out).not.toContain('id=100');
	}, 60_000);

	test('rows logged while the service starts are not listed', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			start: `$env:STUB_STATUS = 'Running'; [Threading.Thread]::Sleep(50); $env:STUB_ROW = [DateTime]::Now.Ticks`,
			engine: `if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
			events: `[pscustomobject]@{ TimeCreated = [DateTime]::new([long]$env:STUB_ROW); Id = 100; Level = 4; ProviderName = 'docker'; Message = 'docker started' } | Where-Object { !$FilterHashtable.EndTime -or $_.TimeCreated -le $FilterHashtable.EndTime }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out.match(/STUB start/g)).toHaveLength(1);
		expect(result.out).toContain('docker events since boot: none found');
		expect(result.out).not.toContain('id=100');
	}, 60_000);

	test.each<[string, { start?: string; service?: string }]>([
		['Start-Service', { start: `Write-Error 'access denied'` }],
		['Get-Service', { service: `Write-Error 'access denied'` }],
	])(
		'a %s error ends the wait at the third probe and stays the error',
		(_, options) => {
			const result = runScript('Assert-DockerReady', {
				status: 'Stopped',
				engine: `$global:LASTEXITCODE = 1; '${missingPipe}'`,
				...options,
			});
			expect(result.exitCode).toBe(1);
			expect(result.out).toContain('CAUGHT probes=3');
			expect(result.error).toContain('access denied');
			expect(result.out).toContain('docker events since boot: 1');
			expect(result.out).not.toContain('::warning::');
		},
		60_000,
	);

	test('a needed start is reported with events since boot although the job goes on', () => {
		const result = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
			events: `$boot = (Get-Date).AddMilliseconds(-([Environment]::TickCount -band [int]::MaxValue)); Write-Host "QUERY since-boot=$([math]::Abs(($FilterHashtable.StartTime - $boot).TotalSeconds) -lt 60) max=$MaxEvents"; Write-Host "QUERY log=$($FilterHashtable.LogName) provider=$($FilterHashtable.ProviderName)"; [pscustomobject]@{ TimeCreated = Get-Date; Id = 7; Level = 2; ProviderName = 'docker'; Message = 'docker stopped' }; if ($FilterHashtable.ProviderName -eq 'Service Control Manager') { [pscustomobject]@{ TimeCreated = Get-Date; Id = 99; Level = 4; ProviderName = 'other'; Message = 'spooler stopped' } }`,
		});
		expect(result.exitCode).toBe(0);
		expect(result.out.match(/^::warning::.*docker service/gm)).toHaveLength(1);
		expect(result.out).toContain('docker events since boot: 1');
		expect(result.out).toContain(
			'Service Control Manager events since boot: 1',
		);
		expect(result.out).not.toContain('id=99');
		expect(result.out).toContain('QUERY log=Application provider=docker');
		expect(result.out).toContain(
			'QUERY log=System provider=Service Control Manager',
		);
		expect(result.out).toContain('QUERY since-boot=True max=20');
		expect(result.out).toContain('QUERY since-boot=True max=1000');
		expect(result.out).toContain('id=7 level=2 provider=docker');
		expect(result.out).not.toContain('docker stopped');
	}, 60_000);

	test('a crash in the event report changes neither outcome', () => {
		const stubs = `function Get-Date { throw 'clock broke' }`;
		const failed = runScript('Assert-DockerReady', { engine: broken, stubs });
		expect(failed.exitCode).toBe(1);
		expect(failed.error).toContain('engine exploded');
		expect(failed.out).toContain('Docker diagnostics failed: ');
		const started = runScript('Assert-DockerReady', {
			status: 'Stopped',
			engine: `if ($env:STUB_STATUS -eq 'Running') { 'windows/windowsfilter' } else { $global:LASTEXITCODE = 1; '${missingPipe}' }`,
			stubs,
		});
		expect(started.exitCode).toBe(0);
		expect(started.out).toContain('Docker diagnostics failed: ');
	}, 60_000);

	test('a refused runner gets the same error and no diagnostics', () => {
		const hostEnv = { RUNNER_ENVIRONMENT: 'self-hosted' };
		const original = runScript('Wait-Docker', { hostEnv });
		const result = runScript('Assert-DockerReady', {
			hostEnv,
			service: `Write-Error -Message 'queried' -ErrorId Queried -ErrorAction Stop`,
		});
		expect(result.exitCode).toBe(1);
		expect(result.error).toBe(original.error as string);
		expect(result.out).not.toContain('Docker service');
		expect(result.out).not.toContain('events since boot');
	}, 60_000);

	test('a hung query is abandoned with no job or process left behind', () => {
		const directory = canonicalMkdtemp('docker-diagnostics-');
		const pidFile = resolve(directory, 'pid').replaceAll("'", "''");
		try {
			const result = runScript('Assert-DockerReady', {
				engine: broken,
				// Thread.Sleep ignores a pipeline stop, like a blocked native call.
				events: `Set-Content -LiteralPath '${pidFile}' -Value $PID; [Threading.Thread]::Sleep(120000)`,
				// Logs and forwards the kill, so it is pinned without a time limit.
				stubs: `function Stop-Process { Write-Host "KILL $($args -join ' ')"; Microsoft.PowerShell.Management\\Stop-Process @args }
function Get-Process { $p = Microsoft.PowerShell.Management\\Get-Process @args; if ($p) { $p | Add-Member -Force -PassThru -MemberType ScriptMethod -Name WaitForExit -Value { Write-Host "WAIT $($this.Id) $($args[0])"; $this.psbase.WaitForExit([int]$args[0]) } } }`,
				timeoutSeconds: 10,
				// A job that hangs before it reports its ID can take about 60 s more to
				// remove, so allow 2 x (10 s + 60 s) and the shell starts.
				spawnTimeoutMs: 170_000,
				after: `Write-Host "JOBS=$(@(Get-Job).Count)"; $p = Get-Process -Id (Get-Content -LiteralPath '${pidFile}') -ErrorAction SilentlyContinue; Write-Host "GONE=$(!$p -or $p.WaitForExit(5000))"`,
			});
			// On a stall the output so far names the phase.
			const pidWritten = existsSync(resolve(directory, 'pid'));
			if (result.exitCode === null || !pidWritten) {
				throw new Error(
					`stalled: exit code ${result.exitCode}, pid file written: ${pidWritten}\n${result.out}`,
				);
			}
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain('engine exploded');
			expect(result.out).toContain('Docker diagnostics timed out: events');
			expect(result.out).toContain('JOBS=0');
			expect(result.out).toContain('GONE=True');
			const pid = readFileSync(resolve(directory, 'pid'), 'utf8').trim();
			expect(pid).toMatch(/^\d+$/);
			expect(result.out).toContain(`KILL -Id ${pid} `);
			expect(result.out).toMatch(
				new RegExp(
					`KILL -Id ${pid} [^\\n]*\\nWAIT ${pid} 5000\\n[\\s\\S]*JOBS=0`,
				),
			);
		} finally {
			removeTreeWithRetry(directory);
		}
	}, 180_000);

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
	}, 60_000);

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
		60_000,
	);

	test('failure prints bounded diagnostics and rethrows the original error', () => {
		const original = runScript('Wait-Docker', { engine: broken });
		const result = runScript('Assert-DockerReady', {
			engine: broken,
			events: `1..30 | ForEach-Object { [pscustomobject]@{ TimeCreated = Get-Date; Id = $_; Level = 2; ProviderName = 'stub'; Message = 'docker SECRET-TEXT' } }`,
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
		for (const row of rows) {
			expect(row).toMatch(/^.+ id=\d+ level=2 provider=stub$/);
		}
		expect(result.out).not.toContain('SECRET-TEXT');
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
			service: `Write-Error -Message 'SECRET-TEXT' -ErrorId ServiceBroke -ErrorAction Stop`,
			events: `Write-Error -Message 'SECRET-TEXT' -ErrorId EventBroke -ErrorAction Stop`,
		});
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain('engine exploded');
		expect(result.out).toMatch(/^Docker service query failed: ServiceBroke\b/m);
		expect(result.out.match(/event query failed: EventBroke\b/g)).toHaveLength(
			2,
		);
		expect(result.out).not.toContain('SECRET-TEXT');
	}, 60_000);

	test('empty event queries keep the original error after all probes', () => {
		const result = runScript('Assert-DockerReady', {
			engine: `$global:LASTEXITCODE = 1; '${missingPipe}'`,
			events: '',
		});
		expect(result.exitCode).toBe(1);
		expect(result.out).toContain('CAUGHT probes=24');
		expect(result.error).toContain('probe 24, exit 1)');
		expect(result.out).toContain('docker events since boot: none found');
	}, 60_000);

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
	}, 60_000);

	// A future StartTime makes the real cmdlet find nothing.
	test.skipIf(process.platform !== 'win32')(
		'a real empty Get-WinEvent query prints as no events',
		async () => {
			await nothingFound(
				`Microsoft.PowerShell.Diagnostics\\Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = (Get-Date).AddYears(1) } -ErrorAction Stop`,
			);
		},
		60_000,
	);
});
