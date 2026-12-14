# This deliberately drops only preloaded caches on a disposable GitHub VM.
$ErrorActionPreference = 'Stop'
$baseImage = 'mcr.microsoft.com/windows/servercore@sha256:0b20e2a69f6596cccca3921b52c6d7c3590fe462885b33c9b2e65f5205357764'
if ($env:RUNNER_ENVIRONMENT -cne 'github-hosted') { throw 'Refusing cache operations outside a GitHub-hosted VM' }
$endpoint = docker context inspect default --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -cne 'npipe:////./pipe/docker_engine') { throw 'Expected local Docker named pipe' }
if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT) { throw 'Unexpected Docker environment override' }
# The hosted VM can start executing the job before dockerd publishes its pipe.
# Nine cold lanes can contend for that first engine start; allow two minutes for
# the read-only readiness probe, never a prune, pull, or test.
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
    Write-Host "Waiting for the local Docker named pipe (probe $probe/$maxReadinessProbes)"
    Start-Sleep -Seconds 5
}
$containerIds = @(docker --context default ps -aq)
if ($LASTEXITCODE -ne 0 -or $containerIds.Count) { throw 'Refusing to clear a Docker graph with existing containers' }
docker --context default builder prune --all --force
if ($LASTEXITCODE -ne 0) { throw 'Build cache cleanup failed' }
docker --context default image prune --all --force
if ($LASTEXITCODE -ne 0) { throw 'Preloaded images cleanup failed' }
$imageIds = @(docker --context default image ls -aq)
if ($LASTEXITCODE -ne 0 -or $imageIds.Count) { throw 'Docker image graph is not empty' }
$diskUsage = @(docker --context default system df)
if ($LASTEXITCODE -ne 0) { throw 'Docker disk usage query failed' }
$buildCacheRows = @($diskUsage | Where-Object { $_ -match '^Build Cache\s+' })
if ($buildCacheRows.Count -ne 1 -or $buildCacheRows[0] -notmatch '^Build Cache\s+0\s+0\s+0B\s+0B\s*$') {
    throw "Cannot prove build cache is empty: $($diskUsage -join ' | ')"
}
Write-Host 'cold_before_pull: containers=0 images=0 build_cache=0'
$savedErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$output = @(docker --context default pull $baseImage 2>&1)
$pullExit = $LASTEXITCODE
$ErrorActionPreference = $savedErrorActionPreference
$output | ForEach-Object { Write-Host $_ }
if ($pullExit -ne 0) { throw 'Pinned base pull did not complete' }
if ($output -match 'Already exists|Already present|up to date' -or @($output -match '^\w+: Pull complete\s*$').Count -ne 2) { throw 'Expected a fresh pull of both pinned base layers' }
