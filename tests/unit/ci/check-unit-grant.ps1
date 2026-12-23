# Offline: execute only the readback assertion, never the hosted runner or ACL APIs.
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
