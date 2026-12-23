# Offline: never execute the hosted runner or ACL APIs.
$ErrorActionPreference = 'Stop'
$path = Resolve-Path "$PSScriptRoot/../../../scripts/ci/windows-container/Invoke-UnitBind.ps1"
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path.Path, [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0] }
$assertion = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Assert-UnitGrant'
}, $true)
if (!$assertion) { throw 'Unit grant readback assertion missing' }
. ([scriptblock]::Create($assertion.Extent.Text))

$sid = 'S-1-5-93-2-2'
$good = @{
    IdentityReference = @{ Value = $sid }
    AccessControlType = [Security.AccessControl.AccessControlType]::Allow
    IsInherited = $false
    FileSystemRights = [Security.AccessControl.FileSystemRights]'Modify, Synchronize'
    InheritanceFlags = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    PropagationFlags = [Security.AccessControl.PropagationFlags]::None
}
$other = $good.Clone()
$other.IdentityReference = @{ Value = 'S-1-5-18' }
Assert-UnitGrant @($other, $good) $sid
function Expect-Rejection($rules, $case) {
    try { Assert-UnitGrant $rules $sid }
    catch { if ($_.Exception.Message -ceq 'Unexpected unit scratch grant') { return }; throw }
    throw "Accepted incorrect readback: $case"
}
Expect-Rejection @() 'missing'
Expect-Rejection @($other) 'wrong SID'
Expect-Rejection @($good, $good) 'duplicate'
foreach ($change in @(
    @{ AccessControlType = 'Deny' }, @{ IsInherited = $true },
    @{ FileSystemRights = 'Read' }, @{ FileSystemRights = 'FullControl' },
    @{ FileSystemRights = 'Modify, Synchronize, ChangePermissions' },
    @{ InheritanceFlags = 'ObjectInherit' }, @{ InheritanceFlags = 'ContainerInherit' },
    @{ PropagationFlags = 'InheritOnly' }, @{ PropagationFlags = 'NoPropagateInherit' }
)) {
    $bad = $good.Clone()
    foreach ($key in $change.Keys) { $bad[$key] = $change[$key] -as ($good[$key].GetType()) }
    Expect-Rejection @($other, $bad) "$key=$($bad[$key])"
}
'Unit grant offline readback controls passed'

# Run only the cleanup helper, with an isolated target outside the bind.
$cleanup = $ast.Find({ param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Remove-UnitScratch'
}, $true)
if (!$cleanup) { throw 'Unit scratch cleanup helper missing' }
. ([scriptblock]::Create($cleanup.Extent.Text))
$fixture = [IO.Directory]::CreateTempSubdirectory('unit-bind-').FullName
$bind = [IO.Path]::Combine($fixture, 'bind')
$outer = [IO.Path]::Combine($fixture, 'outer')
$marker = [IO.Path]::Combine($outer, 'keep')
$link = [IO.Path]::Combine($bind, 'link_to_outer')
try {
    $null = [IO.Directory]::CreateDirectory($outer)
    [IO.File]::WriteAllText($marker, 'outside')
    [IO.File]::SetAttributes($marker, [IO.FileAttributes]::ReadOnly)
    $nested = [IO.Directory]::CreateDirectory([IO.Path]::Combine($bind, '.git', 'objects', '[aa]'))
    $object = [IO.Path]::Combine($nested.FullName, '825dc642cb6eb9a060e54bf8d69288fbee4904')
    [IO.File]::WriteAllText($object, 'object')
    [IO.File]::SetAttributes($object, [IO.FileAttributes]::ReadOnly)
    $literal = if ($IsWindows) { '\\?\' + $bind } else { $bind }
    [IO.File]::WriteAllText([IO.Path]::Combine($literal, 'odd. '), 'literal')
    $type = if ($IsWindows) { 'Junction' } else { 'SymbolicLink' }
    $null = New-Item -ItemType $type -Path $link -Target $outer
    try { Remove-UnitScratch $link; throw 'Accepted reparse root' }
    catch { if ($_.Exception.Message -cne 'Unit bind root changed; refusing cleanup') { throw } }
    # Exercise the real launch/finally tail with a local docker ps stand-in.
    $tail = $ast.Extent.Text.Substring($ast.Extent.Text.IndexOf('$started = $true'))
    $invoke = [scriptblock]::Create("try {`n" + $tail)
    $source = $bind
    $name = 'offline'
    function docker {
        if ($args[0] -cne 'ps') { throw 'Unexpected docker command' }
        $global:LASTEXITCODE = 0
    }
    $RunUnit = { $global:LASTEXITCODE = 17 }
    try { & $invoke; throw 'Lost failing unit exit' }
    catch { if ($_.Exception.Message -cne 'Windows unit container failed (exit 17)') { throw } }
    if ([IO.Directory]::Exists($bind)) { throw 'Scratch remains' }
    if ([IO.File]::ReadAllText($marker) -cne 'outside' -or
        !([IO.File]::GetAttributes($marker) -band [IO.FileAttributes]::ReadOnly)) { throw 'Changed link target' }
    [IO.File]::SetAttributes($marker, [IO.FileAttributes]::Normal)
} finally {
    [IO.Directory]::Delete($fixture, $true)
}
'Unit scratch offline cleanup controls passed'
