param([Parameter(Mandatory)][scriptblock]$RunUnit)
$ErrorActionPreference = 'Stop'
function Assert-UnitGrant($rules, [string]$sidValue) {
    $entries = @($rules | Where-Object { $_.IdentityReference.Value -ceq $sidValue })
    # FileSystemAccessRule automatically includes Synchronize for Allow rules.
    $rights = [Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::Synchronize
    $flags = [Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [Security.AccessControl.InheritanceFlags]::ContainerInherit
    if ($entries.Count -ne 1 -or $entries[0].IsInherited -ne $false -or
        $entries[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $entries[0].FileSystemRights -ne $rights -or $entries[0].InheritanceFlags -ne $flags -or
        $entries[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) {
        throw 'Unexpected unit scratch grant'
    }
}

function Remove-UnitScratch([string]$source) {
    if ([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Unit bind root changed; refusing cleanup'
    }
    # Keep NTFS names literal (including trailing dots/spaces) at every depth.
    $literal = if ($IsWindows) { '\\?\' + $source } else { $source }
    function Remove-Tree([IO.DirectoryInfo]$directory) {
        foreach ($entry in $directory.GetFileSystemInfos()) {
            $attrs = $entry.Attributes
            if ($attrs -band [IO.FileAttributes]::ReparsePoint) {
                # Nonrecursive delete unlinks junctions without mount-point cleanup.
                $entry.Delete()
            } elseif ($attrs -band [IO.FileAttributes]::Directory) {
                Remove-Tree $entry
            } else {
                # Git loose objects may be read-only. Never change link attributes.
                if ($attrs -band [IO.FileAttributes]::ReadOnly) {
                    $entry.Attributes = $attrs -band (-bnot [IO.FileAttributes]::ReadOnly)
                }
                $entry.Delete()
            }
        }
        $directory.Delete()
    }
    Remove-Tree ([IO.DirectoryInfo]::new($literal))
}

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
    if (([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.Directory]::GetFileSystemEntries($source).Length) { throw 'Expected an empty unit bind' }
    # ContainerUser exists inside the image, not in the host account database.
    $sid = [Security.Principal.SecurityIdentifier]::new('S-1-5-93-2-2')
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $sid, [Security.AccessControl.FileSystemRights]::Modify,
        ([Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [Security.AccessControl.InheritanceFlags]::ContainerInherit),
        [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    $leaf = [IO.DirectoryInfo]::new($source)
    $section = [Security.AccessControl.AccessControlSections]::Access
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($leaf, $section)
    $acl.AddAccessRule($rule)
    [IO.FileSystemAclExtensions]::SetAccessControl($leaf, $acl)
    $saved = [IO.FileSystemAclExtensions]::GetAccessControl($leaf, $section)
    $rules = $saved.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])
    Assert-UnitGrant $rules $sid.Value
    if (([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.Directory]::GetFileSystemEntries($source).Length) { throw 'Expected an empty unit bind' }
    $started = $true
    & $RunUnit $source $name
    # The cleanup probe runs another native command and replaces LASTEXITCODE.
    if ($LASTEXITCODE -ne 0) { throw "Windows unit container failed (exit $LASTEXITCODE)" }
} finally {
    if ($started) {
        # A detached client is not proof the container exited. Fail closed on ambiguity.
        $remaining = @(docker ps -aq --filter "name=^/$name`$")
        if ($LASTEXITCODE -ne 0 -or $remaining.Count) { throw 'Unit container removal not confirmed' }
    }
    Remove-UnitScratch $source
    if (Test-Path -LiteralPath $source) { throw 'Unit bind cleanup failed' }
}
