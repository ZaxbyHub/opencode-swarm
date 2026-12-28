$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted') { throw 'Refusing cache operations outside a GitHub-hosted VM' }
if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT) { throw 'Unexpected Docker environment override' }
$active = docker context show
if ($LASTEXITCODE -ne 0 -or $active -cne 'default') { throw 'Expected active default Docker context' }
$endpoint = docker context inspect default --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -cne 'npipe:////./pipe/docker_engine') { throw 'Expected local Docker named pipe' }
# A job can find no engine pipe at its first Docker use. Waiting alone has not
# recovered such a job. One was seen with the service stopped, and a start
# recovered it; why the service stops is unknown. Probe for up to two minutes,
# start a stopped service once, and never retry a prune, pull, or test.
$maxReadinessProbes = 24
$PSNativeCommandUseErrorActionPreference = $false
for ($probe = 1; $probe -le $maxReadinessProbes; $probe++) {
    $savedErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = @(docker --context default info --format '{{.OSType}}/{{.Driver}}' 2>&1)
    $probeExit = $LASTEXITCODE
    $ErrorActionPreference = $savedErrorActionPreference
    $engine = $output -join "`n"
    if ($probeExit -eq 0 -and $engine -ceq 'windows/windowsfilter') { break }
    if ($probeExit -eq 0 -or $engine -notmatch 'open //\./pipe/docker_engine: The system cannot find the file specified\.' -or $probe -eq $maxReadinessProbes) {
        throw "Expected Windows local layer store (probe $probe, exit $probeExit): $engine"
    }
    if ($probe -eq 3) {
        $service = Get-Service -Name docker -ErrorAction Stop
        Write-Host "Docker service: $($service.Status), start type: $($service.StartType)"
        if ($service.Status -eq 'Stopped' -and $service.StartType -in 'Automatic', 'Manual') {
            # Assert-DockerReady.ps1 reports the start and lists the events before it.
            $global:DockerServiceStartedAt = [DateTime]::Now
            Start-Service -Name docker -ErrorAction Stop
        }
    }
    Write-Host "Waiting for the local Docker named pipe (probe $probe/$maxReadinessProbes)"
    Start-Sleep -Seconds 5
}
