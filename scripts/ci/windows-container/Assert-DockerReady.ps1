# Wait-Docker.ps1 with reporting. A needed service start is reported,
# and a failure stays Wait-Docker's own error. Diagnostics are best effort.
$ErrorActionPreference = 'Stop'

function Get-DockerService {
    try {
        Get-Service -Name docker -ErrorAction Stop
    } catch {
        Write-Host "Docker service query failed: $($_.Exception.Message)"
    }
}

function Write-DockerEvents {
    $boot = (Get-Date).AddMilliseconds(-([Environment]::TickCount -band [int]::MaxValue))
    # The Service Control Manager logs every service, so read more and keep the docker rows.
    foreach ($query in @(
            @{ LogName = 'Application'; ProviderName = 'docker'; Read = 20; Match = '' },
            @{ LogName = 'System'; ProviderName = 'Service Control Manager'; Read = 1000; Match = 'docker' })) {
        $title = "$($query.ProviderName) events since boot"
        try {
            $filter = @{ LogName = $query.LogName; ProviderName = $query.ProviderName; StartTime = $boot }
            try {
                $records = @(Get-WinEvent -FilterHashtable $filter -MaxEvents $query.Read -ErrorAction Stop |
                        Where-Object { $_.Message -match $query.Match } | Select-Object -First 20)
            } catch {
                # Get-WinEvent reports an empty result as an error.
                if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
                $records = @()
            }
            Write-Host "${title}: $(if ($records.Count) { $records.Count } else { 'none found' })"
            foreach ($record in $records) {
                $message = "$($record.Message)" -replace '\s+', ' '
                if ($message.Length -gt 500) { $message = $message.Substring(0, 500) }
                Write-Host "$($record.TimeCreated) id=$($record.Id) $message"
            }
        } catch {
            Write-Host "$($query.ProviderName) event query failed: $($_.Exception.Message)"
        }
    }
}

# Status is read at once: the service object caches it.
$before = "$((Get-DockerService).Status)"
try {
    & (Join-Path $PSScriptRoot 'Wait-Docker.ps1')
} catch {
    $failure = $_
    $service = Get-DockerService
    if ($service) { Write-Host "Docker service: $($service.Status), start type: $($service.StartType)" }
    try { Write-DockerEvents } catch { Write-Host "Docker diagnostics failed: $($_.Exception.Message)" }
    throw $failure
}
if ($before -eq 'Stopped' -and "$((Get-DockerService).Status)" -eq 'Running') {
    Write-Host '::warning::The docker service was stopped before the readiness check and is running after it.'
    try { Write-DockerEvents } catch { Write-Host "Docker diagnostics failed: $($_.Exception.Message)" }
}
