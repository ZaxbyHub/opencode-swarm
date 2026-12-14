# Diagnostic only. Read a single smoke-test process tree; never print argv or response bodies.
param([Parameter(Mandatory)][ValidateRange(1, 2147483647)][int]$RootProcessId)
$ErrorActionPreference = 'Stop'
$names = [ordered]@{}
$treeSource = 'cim'
try {
    $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name -OperationTimeoutSec 3)
    $ids = [System.Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($RootProcessId)
    for ($i = 0; $i -lt 8; $i++) {
        $before = $ids.Count
        foreach ($row in $all) {
            if ($ids.Contains([int]$row.ParentProcessId)) { [void]$ids.Add([int]$row.ProcessId) }
        }
        if ($ids.Count -eq $before) { break }
    }
    foreach ($row in $all | Where-Object { $ids.Contains([int]$_.ProcessId) } | Select-Object -First 32) {
        $names[[string]$row.ProcessId] = $row.Name
    }
} catch {
    $treeSource = 'direct-only'
    $direct = Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue
    if ($direct) { $names[[string]$RootProcessId] = $direct.ProcessName }
}
$network = @(netstat.exe -ano -p tcp)
$networkExit = $LASTEXITCODE
$owned = @(foreach ($line in $network) {
    if ($line -match '^\s*TCP\s+(\S+)\s+(\S+)\s+(LISTENING|ESTABLISHED|SYN_SENT|SYN_RECEIVED|CLOSE_WAIT)\s+(\d+)\s*$') {
        if ($names.Contains($Matches[4])) {
            [pscustomobject]@{ local = $Matches[1]; state = $Matches[3]; owner = [int]$Matches[4]; peerLoopback = ($Matches[2] -match '^127\.') }
        }
    }
})
$ports = @($owned | Where-Object { $_.state -eq 'LISTENING' -and $_.local -match '^(?:127\.0\.0\.1|0\.0\.0\.0):\d+$' } | ForEach-Object { [int]($_.local.Split(':')[-1]) } | Sort-Object -Unique)
$http = 'not-sampled'
if ($ports.Count -eq 1 -and $ports[0] -gt 0 -and $ports[0] -le 65535) {
    # Verified in v2.0.29 packages/protocol/src/groups/server.ts: GET /api/info.
    try {
        $resp = Invoke-WebRequest -Uri ('http://127.0.0.1:{0}/api/info' -f $ports[0]) -Method Get -NoProxy -SkipHttpErrorCheck -MaximumRedirection 0 -TimeoutSec 2
        $http = [int]$resp.StatusCode
    } catch {
        $http = 'request-failed'
    }
}
[pscustomobject]@{ treeSource = $treeSource; processes = $names; networkExit = $networkExit; tcp = @($owned | Select-Object -First 40); infoStatus = $http } | ConvertTo-Json -Depth 5 -Compress
