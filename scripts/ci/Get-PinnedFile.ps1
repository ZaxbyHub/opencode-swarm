# Dot-source this file. The caller sets $downloads to an existing directory.
function Get-PinnedFile([string]$Uri, [string]$Name, [string]$Sha256) {
    $file = Join-Path $downloads $Name
    $partial = "$file.partial"
    $maxAttempts = 3
    try {
        for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
            try {
                Invoke-WebRequest -Uri $Uri -OutFile $partial -ErrorAction Stop
                break
            } catch {
                # OutFile can wrap the HTTP stream failure in AggregateException.
                $cause = $_.Exception.GetBaseException()
                $status = $_.Exception.Response.StatusCode
                $transient = if ($null -ne $status) {
                    [int]$status -in 408, 429, 500, 502, 503, 504
                } else {
                    $cause.HttpRequestError -eq 'ResponseEnded' -or
                    $cause -is [TimeoutException] -or
                    ($cause -is [Net.Sockets.SocketException] -and
                        $cause.SocketErrorCode -in 'ConnectionReset', 'ConnectionAborted', 'TimedOut')
                }
                if (!$transient -or $attempt -eq $maxAttempts) { throw }
                [IO.File]::Delete($partial)
                Write-Warning "Transient download failure for $Name (attempt $attempt/$maxAttempts); retrying"
                Start-Sleep -Seconds $attempt
            }
        }
        $actual = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -cne $Sha256) { throw "Unexpected SHA256 for $Name (observed $actual)" }
        Move-Item -LiteralPath $partial -Destination $file
    } finally {
        [IO.File]::Delete($partial)
    }
    Write-Host "$Name sha256=$actual"
    return $file
}
