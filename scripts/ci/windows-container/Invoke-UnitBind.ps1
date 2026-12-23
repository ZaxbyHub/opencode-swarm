param([Parameter(Mandatory)][scriptblock]$RunUnit)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:CI_LANE -cnotmatch '^unit-[1-6]$' -or
    $env:SystemDrive -ine 'C:' -or [IO.DriveInfo]::new('C:\').DriveFormat -ine 'NTFS') {
    throw 'Expected hosted Windows unit runner with NTFS system drive'
}
if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT) { throw 'Unexpected Docker environment override' }
# Recheck the active context used by run and ps. Reject multiline output:
# PowerShell's -cne on a collection filters it rather than returning a Boolean.
$active = docker context show
if ($LASTEXITCODE -ne 0 -or $active -isnot [string] -or $active -cne 'default') { throw 'Expected active default Docker context' }
$endpoint = docker context inspect default --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -isnot [string] -or $endpoint -cne 'npipe:////./pipe/docker_engine') { throw 'Expected local Windows Docker' }
# Use the system volume, not the runner workspace/data drive. Never reuse a directory.
$name = 'swarm-unit-' + [guid]::NewGuid().ToString('N')
$source = Join-Path 'C:\' $name
$null = New-Item -ItemType Directory -Path $source -ErrorAction Stop
$started = $false
try {
    # Same ContainerUser SID as Dockerfile.bun. Only grant on the disposable leaf.
    icacls.exe $source /grant '*S-1-5-93-2-2:(OI)(CI)M' /Q
    if ($LASTEXITCODE -ne 0) { throw 'Cannot grant unit scratch access' }
    if (([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.Directory]::GetFileSystemEntries($source).Length) { throw 'Expected an empty unit bind' }
    $started = $true
    & $RunUnit $source $name
} finally {
    if ($started) {
        # A detached client is not proof the container exited. Fail closed on ambiguity.
        $remaining = @(docker ps -aq --filter "name=^/$name`$")
        if ($LASTEXITCODE -ne 0 -or $remaining.Count) { throw 'Unit container removal not confirmed' }
    }
    if ([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Unit bind root changed; refusing cleanup'
    }
    # .NET on Windows removes child junctions as links without following them.
    [IO.Directory]::Delete($source, $true)
    if (Test-Path -LiteralPath $source) { throw 'Unit bind cleanup failed' }
}
