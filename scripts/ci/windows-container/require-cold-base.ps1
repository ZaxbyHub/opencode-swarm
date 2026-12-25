# This deliberately drops only preloaded caches on a disposable GitHub VM.
$ErrorActionPreference = 'Stop'
$baseImage = 'mcr.microsoft.com/windows/servercore@sha256:0b20e2a69f6596cccca3921b52c6d7c3590fe462885b33c9b2e65f5205357764'
& (Join-Path $PSScriptRoot 'Assert-DockerReady.ps1')
$PSNativeCommandUseErrorActionPreference = $false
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
