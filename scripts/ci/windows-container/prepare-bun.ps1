# Stages only a checked-out source tree and hash-pinned portable Windows tools.
param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Context
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (Test-Path -LiteralPath $Context) { throw 'Build context must not exist' }
$tools = Join-Path $Context 'tools'
$downloads = Join-Path $env:RUNNER_TEMP 'swarm-tools-download'
New-Item -ItemType Directory -ErrorAction Stop -Path $tools, $downloads | Out-Null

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

$bun = Get-PinnedFile 'https://registry.npmjs.org/@oven/bun-windows-x64-baseline/-/bun-windows-x64-baseline-1.3.13.tgz' 'bun.tgz' 'c0697bc227cc36fda73fa9d24095152e4dfe7c241b06b8e9fa445d8aa89d6755'
$node = Get-PinnedFile 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip' 'node.zip' '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'
$git = Get-PinnedFile 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe' 'git.7z.exe' '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391'
$gh = Get-PinnedFile 'https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_windows_amd64.zip' 'gh.zip' 'c3614688f33174151507c695fecdcf6cb66455106a6c6bcd765d6b1ef71c2135'
$jq = Get-PinnedFile 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-windows-amd64.exe' 'jq.exe' 'a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627'
$python = Get-PinnedFile 'https://www.python.org/ftp/python/3.13.11/python-3.13.11-embed-amd64.zip' 'python.zip' '1ec066fb61ba5e8c73e29e048cd07c26850f74585e3a116005135b31b8004890'
$pwsh = Get-PinnedFile 'https://github.com/PowerShell/PowerShell/releases/download/v7.6.1/PowerShell-7.6.1-win-x64.zip' 'pwsh.zip' 'b5c9e8457ca7df4998abe3cc2c58e6dd4005ad1b4c5320bbac86244a747db91d'
$pester = Get-PinnedFile 'https://cdn.powershellgallery.com/packages/pester.5.7.1.nupkg' 'pester.zip' '4a27904c6814a5fbe4758f8e49861f6a1994aee77b71165a5c43c0371ba6c580'
$php = Get-PinnedFile 'https://windows.php.net/downloads/releases/archives/php-8.2.36-nts-Win32-vs16-x64.zip' 'php.zip' '0b541b7e9db3c55b9324f3f1f30f084a340657d1b57ca4f7a3acaca6b2e8a799'
$composer = Get-PinnedFile 'https://getcomposer.org/download/2.11.4/composer.phar' 'composer.phar' '564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de'
$vcRedist = Get-PinnedFile 'https://download.visualstudio.microsoft.com/download/pr/3d45ef10-4d79-4d96-ba6f-3b0615ee9602/CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe' 'vc-redist.exe' 'cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b'
& (Join-Path $PSScriptRoot '../install-ripgrep.ps1') -Destination (Join-Path $tools 'rg')
$bunDir = Join-Path $tools 'bun'
New-Item -ItemType Directory -Path $bunDir | Out-Null
& (Join-Path $env:SystemRoot 'System32/tar.exe') -xzf $bun -C $bunDir --strip-components 2 package/bin/bun.exe
if ($LASTEXITCODE -ne 0) { throw 'Bun archive extraction failed' }
Expand-Archive -LiteralPath $node -DestinationPath $tools
Rename-Item -LiteralPath (Join-Path $tools 'node-v22.24.0-win-x64') -NewName 'node'
Expand-Archive -LiteralPath $gh -DestinationPath (Join-Path $tools 'gh')
Copy-Item -LiteralPath $jq -Destination (Join-Path $tools 'gh/bin/jq.exe')
Expand-Archive -LiteralPath $python -DestinationPath (Join-Path $tools 'python')
# The embeddable interpreter does not add the launched script directory to
# sys.path. Expose only the checked-out sibling modules needed by the CLI.
Add-Content -LiteralPath (Join-Path $tools 'python/python313._pth') -Encoding ascii -Value 'C:\swarm\scripts'
Expand-Archive -LiteralPath $pwsh -DestinationPath (Join-Path $tools 'pwsh')
Expand-Archive -LiteralPath $pester -DestinationPath (Join-Path $tools 'pwsh/Modules/Pester/5.7.1')
Expand-Archive -LiteralPath $php -DestinationPath (Join-Path $tools 'php')
Copy-Item -LiteralPath $vcRedist -Destination (Join-Path $tools 'vc-redist.exe')
Copy-Item -LiteralPath $composer -Destination (Join-Path $tools 'php/composer.phar')
Set-Content -LiteralPath (Join-Path $tools 'php/php.ini') -Encoding ascii -Value @(
    'extension_dir=C:\swarm-tools\php\ext', 'extension=openssl',
    'extension=mbstring', 'extension=curl', 'extension=zip'
)
Set-Content -LiteralPath (Join-Path $tools 'php/composer.cmd') -Encoding ascii -Value @(
    '@echo off', '"%~dp0php.exe" "%~dp0composer.phar" %*'
)
$sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
& $sevenZip x $git ('-o' + (Join-Path $tools 'git')) -y -bd -bb0
if ($LASTEXITCODE -ne 0) { throw 'Portable Git archive extraction failed' }
foreach ($path in @('bun/bun.exe','node/node.exe','git/cmd/git.exe','git/bin/bash.exe','gh/bin/gh.exe','php/php.exe')) {
    if (!(Test-Path -LiteralPath (Join-Path $tools $path) -PathType Leaf)) { throw "Tool missing after extraction: $path" }
}
Copy-Item -LiteralPath (Join-Path $Source 'scripts/ci/windows-container/Dockerfile.bun') -Destination (Join-Path $Context 'Dockerfile')
& robocopy.exe $Source (Join-Path $Context 'repo') /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /SL /NJH /NJS /NFL /NDL /NP
if ($LASTEXITCODE -ge 8) { throw "Source staging failed (robocopy $LASTEXITCODE)" }
exit 0
