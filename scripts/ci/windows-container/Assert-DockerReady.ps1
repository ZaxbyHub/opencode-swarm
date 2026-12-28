# Wait-Docker.ps1 with reporting. A service start that ends in a ready engine is warned
# about, and a failure stays Wait-Docker's own error. Diagnostics are best effort and log no message text.
$ErrorActionPreference = 'Stop'
# Tests set these two variables to replace the queried commands and shorten the bound.
$timeout = if ($DockerDiagnosticTimeoutSeconds) { $DockerDiagnosticTimeoutSeconds } else { 30 }
$jobOptions = @{}
if ($DockerDiagnosticSetup) { $jobOptions.InitializationScript = $DockerDiagnosticSetup }

# A query runs in a job so that a hung one cannot hold the step. Its first output is
# the job's process ID: a blocked call can ignore Stop-Job, so the process is killed.
function Invoke-Bounded([string]$Name, [scriptblock]$Query, [object[]]$Arguments = @()) {
    $job = $null
    try {
        $job = Start-Job @jobOptions -ScriptBlock $Query -ArgumentList $Arguments
        if (Wait-Job -Job $job -Timeout $timeout) {
            Receive-Job -Job $job -ErrorAction Stop | Select-Object -Skip 1
        } else {
            Write-Host "Docker diagnostics timed out: $Name"
            $child = Receive-Job -Job $job -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($child) {
                $process = Get-Process -Id $child -ErrorAction SilentlyContinue
                Stop-Process -Id $child -Force -ErrorAction SilentlyContinue
                # Remove-Job straight after the kill can stall, so wait for the exit first.
                if ($process) { [void]$process.WaitForExit(5000) }
            }
        }
    } catch {
        Write-Host "Docker diagnostics failed: $($_.FullyQualifiedErrorId)"
    } finally {
        if ($job) {
            try { Remove-Job -Job $job -Force } catch { Write-Host "Docker diagnostics failed: $($_.FullyQualifiedErrorId)" }
        }
    }
}

function Get-DockerService {
    $output = Invoke-Bounded 'service state' {
        $PID
        try {
            $service = Get-Service -Name docker -ErrorAction Stop
            [pscustomobject]@{ Status = "$($service.Status)"; StartType = "$($service.StartType)" }
        } catch {
            "Docker service query failed: $($_.FullyQualifiedErrorId)"
        }
    }
    foreach ($item in $output) {
        if ($item -is [string]) { Write-Host $item } else { $item }
    }
}

# $Before keeps the restarted service's own rows from replacing the earlier ones.
function Write-DockerEvents($Before) {
    Invoke-Bounded 'events' -Arguments @($Before) -Query {
        param($end)
        $PID
        $boot = (Get-Date).AddMilliseconds(-([Environment]::TickCount -band [int]::MaxValue))
        # The Service Control Manager logs every service, so read more and keep the docker rows.
        foreach ($query in @(
                @{ LogName = 'Application'; ProviderName = 'docker'; Read = 20; Match = '' },
                @{ LogName = 'System'; ProviderName = 'Service Control Manager'; Read = 1000; Match = 'docker' })) {
            $title = "$($query.ProviderName) events since boot"
            try {
                $filter = @{ LogName = $query.LogName; ProviderName = $query.ProviderName; StartTime = $boot }
                if ($end) { $filter.EndTime = $end }
                try {
                    $records = @(Get-WinEvent -FilterHashtable $filter -MaxEvents $query.Read -ErrorAction Stop |
                            Where-Object { $_.Message -match $query.Match } | Select-Object -First 20)
                } catch {
                    # Get-WinEvent reports an empty result as an error.
                    if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
                    $records = @()
                }
                "${title}: $(if ($records.Count) { $records.Count } else { 'none found' })"
                foreach ($record in $records) {
                    "$($record.TimeCreated) id=$($record.Id) level=$($record.Level) provider=$($record.ProviderName)"
                }
            } catch {
                "$($query.ProviderName) event query failed: $($_.FullyQualifiedErrorId)"
            }
        }
    } | ForEach-Object { Write-Host $_ }
}

$global:DockerServiceStartedAt = $null
try {
    & (Join-Path $PSScriptRoot 'Wait-Docker.ps1')
} catch {
    # A refusal of this runner is not a Docker failure: report nothing about the host.
    if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted') { throw }
    $failure = $_
    $service = Get-DockerService
    if ($service) { Write-Host "Docker service: $($service.Status), start type: $($service.StartType)" }
    Write-DockerEvents
    throw $failure
}
if ($global:DockerServiceStartedAt) {
    Write-Host '::warning::The readiness check found the docker service stopped and started it.'
    Write-DockerEvents $global:DockerServiceStartedAt
}
